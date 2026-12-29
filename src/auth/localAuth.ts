/**
 * 自建认证客户端（NAS 版）。
 *
 * 形状对齐 `AuthContext` 里的 `AuthSdk`，所以接线时只换对象、不改调用点。
 * 会话存在 localStorage，与云 SDK 的行为差异都在这一层吸收掉。
 *
 * 三条设计要点：
 *
 * 1. **访问令牌 12 小时、刷新令牌 90 天**，过期前 60 秒自动静默续期。
 *    续期由 `ensureFreshToken()` 统一负责，数据层不需要知道令牌这回事。
 * 2. **刷新令牌用一次即轮换**（服务端的策略），所以并发请求必须共享同一次续期，
 *    否则第二个请求拿着已经被作废的旧令牌去换，会把自己踢下线 —— 见 `refreshing`。
 * 3. **`ensureFreshToken()` 永不抛错**，拿不到令牌就返回 null，
 *    让请求降级成 anon 发出去。这样登录页读 `app_settings`（未登录）和
 *    「登录已过期」都不会变成未捕获异常。
 */

import { API_BASE } from '../backend'
import type { Role } from '../types'

const AUTH_BASE = `${API_BASE}/auth`

/**
 * 带版本号：将来会话结构变了，老数据直接当作没有，不用写迁移。
 *
 * ⚠️ 2026-10-13 从 v1 升到 v2。用户体系改造后 session.user 里多了
 *    role 与 must_change_password；v1 的旧会话没有这两个字段，
 *    拿它当身份会让管理员看到「非管理员」界面（角色退化成兜底的 editor）。
 *    升版后所有人重新登录一次，比写一段兼容分支干净。
 */
const STORAGE_KEY = 'fleet.session.v2'

/** 提前这么久就续期，避免请求在飞行途中令牌刚好过期 */
const REFRESH_MARGIN_MS = 60_000

export interface StoredUser {
  id: string
  name: string | null
  email: string | null
  phone: string | null
  /** 角色。标可选：真源在服务端，这里缺了由 identity.ts 的 parseUser 兜底 */
  role?: Role
  must_change_password?: boolean
}

export interface AuthSession {
  access_token: string
  refresh_token: string
  expires_at: string
  user: StoredUser
}

type Err = { message: string; code?: string }
type Result = { data: unknown; error: Err | null }

// ---------------------------------------------------------------------------
// 会话存取
// ---------------------------------------------------------------------------

function readStorage(): AuthSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as AuthSession
    if (!parsed?.access_token || !parsed?.refresh_token || !parsed?.user) return null
    return parsed
  } catch {
    // 手工改坏 / 隐私模式禁用 localStorage —— 都按「没有会话」处理
    return null
  }
}

let current: AuthSession | null = readStorage()

function writeStorage(session: AuthSession | null): void {
  current = session
  try {
    if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 存不进去只影响「关掉页面再打开还要重新登录」，不阻断本次会话
  }
}

// ---------------------------------------------------------------------------
// 状态订阅（AuthContext 的 onAuthStateChange）
//
// 自建后端是单标签页的 localStorage 会话，没有服务端的会话推送，
// 所以这里只需要在登录/登出/续期时通知一次，让 AuthContext 重算身份。
// ---------------------------------------------------------------------------

type Listener = (event: string, session: { user: StoredUser } | null) => void
const listeners = new Set<Listener>()

function emit(event: string, session: AuthSession | null): void {
  for (const listener of [...listeners]) {
    try {
      listener(event, session ? { user: session.user } : null)
    } catch {
      // 单个订阅者出错不能影响其它订阅者，更不能影响登录本身
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function request(path: string, init: RequestInit = {}): Promise<Result> {
  let response: Response
  try {
    response = await fetch(`${AUTH_BASE}${path}`, init)
  } catch {
    return { data: null, error: { message: '无法连接到认证服务，请检查服务是否已启动' } }
  }

  const text = await response.text()
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }

  if (response.ok) return { data: payload, error: null }

  const detail = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  return {
    data: null,
    error: {
      message: typeof detail.message === 'string' ? detail.message : `请求失败（HTTP ${response.status}）`,
      code: typeof detail.code === 'string' ? detail.code : String(response.status),
    },
  }
}

function json(path: string, body: unknown, token?: string): Promise<Result> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  return request(path, { method: 'POST', headers, body: JSON.stringify(body) })
}

// ---------------------------------------------------------------------------
// 续期
// ---------------------------------------------------------------------------

let refreshing: Promise<AuthSession | null> | null = null

function refreshSession(): Promise<AuthSession | null> {
  // 并发共享：数据层一次页面加载会并发好几个请求，各自去续期的话
  // 第二个必然拿着已作废的旧令牌，等于自己把自己登出
  if (refreshing) return refreshing

  refreshing = (async () => {
    const session = current
    if (!session) return null

    const { data, error } = await json('/session', { refresh_token: session.refresh_token })
    if (error || !data) {
      // 续期失败只有一种合理解释：这把刷新令牌已经作废（过期/被轮换/被登出）。
      // 清干净并通知出去，让 UI 回到登录页 —— 比反复重试友好。
      writeStorage(null)
      emit('SIGNED_OUT', null)
      return null
    }

    const next = data as AuthSession
    writeStorage(next)
    emit('TOKEN_REFRESHED', next)
    return next
  })().finally(() => {
    refreshing = null
  })

  return refreshing
}

/**
 * 数据层每次请求前都调这里拿令牌。
 * 没有会话返回 null（请求降级成 anon）；快过期就先续期；续不上也返回 null。
 */
export async function ensureFreshToken(): Promise<string | null> {
  const session = current
  if (!session) return null
  if (Date.parse(session.expires_at) - Date.now() > REFRESH_MARGIN_MS) return session.access_token
  const next = await refreshSession()
  return next?.access_token ?? null
}

// ---------------------------------------------------------------------------
// AuthSdk 形状
// ---------------------------------------------------------------------------

export interface SignUpInput {
  email: string
  password: string
  /**
   * 姓名。自建线登录靠姓名，所以注册时最好让用户自己填；
   * 不填服务端退化成取邮箱 @ 前那段（与云版行为一致）。
   */
  name?: string
}

export const localAuth = {
  /**
   * 启动时恢复会话。令牌还在有效期就直接用，过期就静默续期。
   * 拿不到会话一律返回 {data:null, error:null} —— 「没登录」是正常状态，不是错误。
   */
  async getSession() {
    const session = current
    if (!session) return { data: null, error: null as Err | null }
    const token = await ensureFreshToken()
    if (!token || !current) return { data: null, error: null as Err | null }
    return { data: { user: current.user }, error: null as Err | null }
  },

  /** 对应云的 GET /v1/user/me —— 拿邮箱靠它，session 里的 user 也是全的，这里做一次校准 */
  async getUser() {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: null as Err | null }
    const { data, error } = await request('/me', { headers: { authorization: `Bearer ${token}` } })
    if (error) return { data: null, error }
    return { data, error: null as Err | null }
  },

  async signInWithPassword(input: { email: string; password: string }) {
    const { data, error } = await json('/signin', input)
    if (error) return { data: null, error }
    const session = data as AuthSession
    writeStorage(session)
    emit('SIGNED_IN', session)
    return { data: { user: session.user }, error: null as Err | null }
  },

  /** 自建后端才有的入口：邮箱 + 密码直接注册，不需要邮件服务 */
  async signUp(input: SignUpInput) {
    const { data, error } = await json('/signup', input)
    if (error) return { data: null, error }
    const session = data as AuthSession
    writeStorage(session)
    emit('SIGNED_IN', session)
    return { data: { user: session.user }, error: null as Err | null }
  },

  async signOut() {
    const session = current
    // 先清本地再通知服务端：即使服务端不可达，用户也必须能登出
    writeStorage(null)
    emit('SIGNED_OUT', null)
    if (session) await json('/signout', { refresh_token: session.refresh_token }, session.access_token)
    return { data: null, error: null as Err | null }
  },

  /**
   * 修改密码。方法名沿用 `resetPasswordForOld`，这样 AuthContext 的 changePassword 不用改。
   * 服务端改完会作废该账号的全部旧会话并下发一对新令牌，这里顺手换上，
   * 当前设备就不用重新登录（其他设备会被踢下线，这是期望行为）。
   */
  async resetPasswordForOld(input: { oldPassword: string; newPassword: string }) {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: { message: '登录已失效，请重新登录' } as Err }
    const { data, error } = await json('/password', input, token)
    if (error) return { data: null, error }
    const session = data as AuthSession
    if (session?.access_token) {
      writeStorage(session)
      emit('TOKEN_REFRESHED', session)
    }
    return { data: session, error: null as Err | null }
  },

  onAuthStateChange(callback: Listener) {
    listeners.add(callback)
    // 与 SDK 一致：返回取消订阅的函数
    return () => {
      listeners.delete(callback)
    }
  },

  /**
   * 管理员替他人重置密码。
   *
   * 这是自建部署「忘记密码」的唯一兜底：本系统刻意不引入 SMTP，
   * 邮箱验证码那条路走不通，只能由管理员在前台代为重置一次。
   * 服务端会再校验一次管理员身份（app_members.role='admin'），
   * 重置后作废该账号的全部刷新令牌并置 must_change_password —— 对方所有设备都要重新登录，
   * 且首次登录必须改掉这个临时密码。
   *
   * 目标账号用 **user_id** 定位（2026-10-13 改）：姓名可以重名、邮箱用户根本看不到，
   * 只有 id 是稳的。服务端为兼容旧前端仍接受 email。
   */
  async adminResetPassword(input: { userId: string; newPassword?: string }) {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: { message: '登录已失效，请重新登录' } as Err }
    // ⚠️ 后端读的是 snake_case 的 user_id（createUser/updateUser 同理）。
    // 之前这里直接把 input 原样发出去，字段名 userId 后端不认 ⇒ 报「缺少 user_id」。
    return json(
      '/password/admin',
      {
        user_id: input.userId,
        ...(input.newPassword ? { newPassword: input.newPassword } : {}),
      },
      token,
    )
  },

  /* ------------------------------------------------------------------ 账号管理
   *
   * 全部仅管理员可用。这几件事**不能**让前端直接改库：
   *   · app_users 对 authenticated 是 REVOKE ALL 的（密码哈希在里面）；
   *   · app_members 上的 role 被一个 guard 触发器锁着 —— 带 JWT 的连接改它会被直接拒。
   * 所以统一走 fleet-auth 的 service_role 通道，判定与写库都在服务端完成。
   */

  /** 账号列表（含角色、是否停用、关联的驾驶员） */
  async listUsers() {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: { message: '登录已失效，请重新登录' } as Err }
    return request('/users', { headers: { authorization: `Bearer ${token}` } })
  },

  /** 建号。email 由数据库自动生成（u00001@fleet.local），调用方不传也传不了 */
  async createUser(input: {
    displayName: string
    role: Role
    driverId?: string | null
    /** 不传就用服务端环境变量 INITIAL_PASSWORD 配置的初始密码，并按「首登强制改密」处理 */
    password?: string
  }) {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: { message: '登录已失效，请重新登录' } as Err }
    return json(
      '/users/create',
      {
        display_name: input.displayName,
        role: input.role,
        driver_id: input.driverId ?? null,
        ...(input.password ? { password: input.password } : {}),
      },
      token,
    )
  },

  /** 改角色 / 启用停用 / 改名 / 关联驾驶员。只传要改的字段 */
  async updateUser(input: {
    userId: string
    role?: Role
    active?: boolean
    displayName?: string
    driverId?: string | null
  }) {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: { message: '登录已失效，请重新登录' } as Err }
    const body: Record<string, unknown> = { user_id: input.userId }
    if (input.role !== undefined) body.role = input.role
    if (input.active !== undefined) body.active = input.active
    if (input.displayName !== undefined) body.display_name = input.displayName
    if (input.driverId !== undefined) body.driver_id = input.driverId
    return json('/users/update', body, token)
  },

  /** 驾驶员名单 + 每个人是否已经建过号（用户管理页的「待建号」列表用它） */
  async listPendingDrivers() {
    const token = await ensureFreshToken()
    if (!token) return { data: null, error: { message: '登录已失效，请重新登录' } as Err }
    return request('/pending-drivers', { headers: { authorization: `Bearer ${token}` } })
  },
}

/** 账号列表项（服务端 /auth/users 的返回形状） */
export interface ManagedUser {
  id: string
  display_name: string
  email: string | null
  role: Role
  active: boolean
  must_change_password: boolean
  driver_id: string | null
  last_seen_at: string | null
  created_at: string
  note: string | null
}

/** 驾驶员 + 他的账号情况（服务端 /auth/pending-drivers 的返回形状） */
export interface PendingDriver {
  id: string
  name: string
  license_type: string
  hire_date: string | null
  account_user_id: string | null
  account_name: string | null
  account_active: boolean | null
}
