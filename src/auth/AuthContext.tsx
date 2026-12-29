import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { fetchIsAdmin, fetchIsViewer, fetchRegistrationOpen, touchMember } from '../api/admin'
import { isLocalBackend } from '../backend'
import { cloud } from '../cloud'
import type { Role } from '../types'
import { mergeUser, parseUser, toUser, type AuthUser, type SessionLike, type UserLike } from './identity'
import { localAuth, type ManagedUser, type PendingDriver } from './localAuth'
import { handleWechatCallback, startWechatLogin } from './wechat'

export type { AuthUser }

type Err = { message: string; kind?: string }
type Envelope<T> = { data: T | null; error: Err | null }

interface ResetHandle {
  updateUser(options: { nonce: string; password: string }): Promise<Envelope<SessionLike>>
}

/** 建号结果：账号本身 + 初始密码（只有用了默认密码才会回带，好让管理员线下告知本人） */
export interface CreatedUser {
  user: ManagedUser
  initialPassword: string | null
}

/** 改账号的入参。只传要改的字段 */
export interface UserPatch {
  userId: string
  role?: Role
  active?: boolean
  displayName?: string
  driverId?: string | null
}

export interface CreateUserInput {
  displayName: string
  role: Role
  /** 从驾驶员建号时传；手工建号（只读账号 / 车队长）不传 */
  driverId?: string | null
  /** 不传就用服务端默认初始密码 */
  password?: string
}

interface AuthSdk {
  getSession(): Promise<Envelope<SessionLike>>
  /**
   * 读当前用户详情。
   *
   * 与 getSession 的区别是关键：session.user 来自登录那一刻的 token 载荷，
   * SDK 只从里面映射了 sub / name / avatar_url，**没有 email 和 phone**；
   * 只有这个会打 GET /v1/user/me 的接口才带邮箱手机号。
   */
  getUser(): Promise<Envelope<UserLike>>
  signInWithPassword(input: { email: string; password: string }): Promise<Envelope<SessionLike>>
  resetPasswordForEmail(email: string): Promise<Envelope<ResetHandle>>
  resetPasswordForOld(input: { oldPassword: string; newPassword: string }): Promise<Envelope<unknown>>
  sendOtp(
    input: { email: string } | { phone: string },
  ): Promise<Envelope<{ verificationId: string; isExistingUser: boolean }>>
  verifyOtp(input: {
    email?: string
    phone?: string
    verificationId: string
    token: string
    isExistingUser: boolean
    password?: string
  }): Promise<Envelope<SessionLike>>
  signOut(): Promise<Envelope<unknown>>
  onAuthStateChange(callback: (event: string, session: SessionLike) => void): unknown
}

/**
 * 两个后端共用同一套 `AuthSdk` 调用点，只在这里换一次实现。
 *
 *   cloud —— WorkBuddy 云服务（云端构建）
 *   local —— NAS 上的 fleet-auth（自建构建），方法名与响应形状刻意对齐上述接口，
 *            这样 syncIdentity / signOut / changePassword 这些调用点一行都不用动。
 *
 * `localAuth` 没有 sendOtp / verifyOtp / resetPasswordForEmail 三个方法 ——
 * 自建部署不发邮件，「验证码登录」与「找回密码」没有实现基础，
 * 调用点由下面的 CLOUD_ONLY 统一挡掉，界面上也不会露出入口。
 */
const auth = (isLocalBackend ? localAuth : cloud.auth) as unknown as AuthSdk

/** 注册关闭时由数据库触发器抛出的信号 */
const REGISTRATION_CLOSED = '管理员已关闭注册，当前不接受新账号'

/** 自建部署下不支持、但云端仍可用的能力 */
const CLOUD_ONLY = '当前部署使用邮箱 + 密码登录，未启用该方式'

/**
 * 反向：只有自建部署才有的能力。
 * 云端用的是平台认证，平台明确不提供 admin user mutations
 * （不能禁用/删除终端用户、不能改密码、不能替别人建账号）。
 */
const LOCAL_ONLY = '当前部署使用云服务认证，平台不支持管理员重置他人密码'

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return '操作失败，请稍后重试'
}

/** 把服务端抛回的原始报错换成能直接给用户看的说法 */
function friendlyAuthError(message: string): string {
  if (/registration_closed/i.test(message)) return REGISTRATION_CLOSED
  if (/not_admin/i.test(message)) return '需要管理员权限'
  return message
}

interface AuthContextValue {
  user: AuthUser | null
  /** 启动检查（含微信回跳）是否已完成 */
  ready: boolean
  /** 当前账号是否为管理员。判定真源是服务端的角色（app_members.role='admin'） */
  isAdmin: boolean
  /**
   * 当前账号是否为只读用户。
   * 只读用户能看全部车辆 / 驾驶员 / 保险 / 维保，但不能新增、修改、删除，也看不到审计日志。
   * 管理员恒为 false —— 角色互斥，天然排除。
   */
  isViewer: boolean
  /**
   * 当前角色。由服务端 is_admin() / is_viewer() 实时判定派生 ——
   * 管理员在后台改了某人的角色，那个人刷新页面就生效，不用等令牌过期。
   */
  role: Role
  /**
   * 首次登录还没改掉初始密码。
   *
   * 为 true 时**服务端会拒绝一切写入**（15 条写策略都带 NOT must_change_password()），
   * 所以前端必须先把人挡在改密页 —— 否则他点任何一个「保存」都只会失败。
   */
  mustChangePassword: boolean
  /** 是否允许新用户注册（app_settings.registration_open） */
  registrationOpen: boolean
  /** 微信回跳失败的原因，非空时需要展示给用户 */
  oauthError: string | null
  clearOauthError(): void
  refreshRegistration(): Promise<void>
  /** 重新拉一次身份：改完密码、或管理员刚调整过自己的角色之后调用 */
  refreshIdentity(): Promise<void>
  signInWithPassword(login: string, password: string): Promise<void>
  /**
   * 注册。自建部署是「邮箱 + 密码（+ 姓名）」直接开通；
   * 云端走验证码流程，入口在 sendEmailCode/submitEmailCode。
   * name 只有自建线用得上：那边登录靠姓名，云端账号名由平台托管。
   */
  signUp(email: string, password: string, name?: string): Promise<void>
  sendEmailCode(email: string): Promise<void>
  submitEmailCode(email: string, code: string, password?: string): Promise<void>
  requestPasswordReset(email: string): Promise<void>
  completePasswordReset(code: string, newPassword: string): Promise<void>
  changePassword(oldPassword: string, newPassword: string): Promise<void>
  /**
   * 管理员替**他人**重置密码（仅自建部署可用）。
   *
   * 云端走平台认证，平台不提供「管理员改别人密码」的能力（不能禁用/删除终端用户、
   * 不能改密码、不能替别人建账号），所以那边调用会直接抛错。
   * 自建侧对应 fleet-auth 的 POST /auth/password/admin。
   *
   * 用 userId 而不是姓名/邮箱定位：姓名可能重名，邮箱用户根本看不到。
   */
  adminResetPassword(userId: string, newPassword?: string): Promise<void>
  /** 账号列表（仅自建部署）。含角色、是否停用、关联驾驶员 */
  listUsers(): Promise<ManagedUser[]>
  /** 建号（仅自建部署）。email 由服务端自动生成，不用也不能指定 */
  createUser(input: CreateUserInput): Promise<CreatedUser>
  /** 改角色 / 启用停用 / 改名 / 关联驾驶员（仅自建部署） */
  updateUser(patch: UserPatch): Promise<void>
  /** 驾驶员名单 + 是否已建号（仅自建部署） */
  listPendingDrivers(): Promise<PendingDriver[]>
  signInWithWechat(): Promise<void>
  signOut(): Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [ready, setReady] = useState(false)
  const [isAdmin, setIsAdmin] = useState(false)
  const [isViewer, setIsViewer] = useState(false)
  const [role, setRole] = useState<Role>('editor')
  const [mustChangePassword, setMustChangePassword] = useState(false)
  const [registrationOpen, setRegistrationOpen] = useState(true)
  const [oauthError, setOauthError] = useState<string | null>(null)

  // 验证码挑战与重置句柄必须留在事件处理器之外：
  // 「获取验证码」和「提交」是两个独立动作，提交时绝不能重新发码。
  const otpRef = useRef<{ email: string; verificationId: string; isExistingUser: boolean } | null>(null)
  const resetRef = useRef<{ email: string; handle: ResetHandle } | null>(null)
  // 同一账号的详情只查一次：首屏 getSession 与订阅回放的 INITIAL_SESSION 会各触发一次 syncIdentity
  const profileRef = useRef<{ id: string; user: AuthUser } | null>(null)
  /** 身份同步的单调序号：只让「最后一次」的结果落地，避免慢的旧请求覆盖新值（见 syncIdentity） */
  const syncSeqRef = useRef(0)

  /**
   * 身份落定后统一做三件事：补齐用户详情、解析管理员身份、登记用户档案。
   * 后两者都只影响 UI 与统计，任一失败都不能挡住登录本身。
   */
  const syncIdentity = useCallback(async (next: AuthUser | null) => {
    // ⚠️ 并发防护 —— 身份同步是「后来者为准」，但两次同步会互相穿插：
    //    改密的瞬间会有两次同步同时起飞：一次由 TOKEN_REFRESHED 事件触发（它在
    //    resetPasswordForOld 内部同步 emit，读到的是**改密前**的详情缓存），
    //    一次由 changePassword 里显式调用的 refreshIdentity 触发（缓存已清、拿到新值）。
    //    若前者的 RPC 后返回，就会把新值覆盖回旧值 —— 表现是「改密成功却停在改密页」。
    //    真踩过（2026-10-14）。这里用单调序号让被超车的那次直接放弃写入。
    const seq = (syncSeqRef.current += 1)
    setUser(next)
    if (!next) {
      setIsAdmin(false)
      setIsViewer(false)
      setRole('editor')
      setMustChangePassword(false)
      profileRef.current = null
      return
    }

    // 用户详情总是要拉一次：
    //   · NAS 线的 must_change_password 只在 /auth/me 里（令牌载荷里没有）；
    //   · 它也更新 —— 管理员刚改过角色、或刚给别人重置过密码，只有详情能反映出来。
    let detailed = next
    const cached = profileRef.current
    if (cached && cached.id === next.id) {
      detailed = cached.user
    } else {
      const { data } = await auth.getUser().catch(() => ({ data: null, error: null }))
      // 拉到一半被更新的同步超车了：这次的结果已经过期，不要再往下写
      if (seq !== syncSeqRef.current) return
      detailed = mergeUser(next, parseUser(data))
      // 只在真补到东西时缓存，否则下次登录还有机会重试
      if (detailed.email !== null || detailed.phone !== null) {
        profileRef.current = { id: next.id, user: detailed }
      }
    }
    setUser(detailed)

    const [admin, viewer] = await Promise.all([
      fetchIsAdmin(),
      fetchIsViewer(),
      // 档案里的姓名 / 邮箱此前可能是空的 —— 传进来的曾一直是 session 里的值。
      // touch_member() 内部用 auth.uid() 定位本人那一行，不会波及别人。
      touchMember(detailed.email, detailed.name ?? detailed.email ?? detailed.phone).catch(
        () => undefined,
      ),
    ])
    // 同上：这几次 RPC 之间可能又有更晚的同步完成了，别用旧值把新值盖回去
    if (seq !== syncSeqRef.current) return
    setIsAdmin(admin)
    // 服务端的 is_viewer() 已经是「角色 = viewer」，这里再兜一道防将来改判定时误锁管理员
    setIsViewer(viewer && !admin)
    // 角色以这两个实时 RPC 为准（而不是令牌里的 role）——
    // 这样管理员刚调整过角色的人，刷新一下页面就生效，不用等令牌过期。
    setRole(admin ? 'admin' : viewer ? 'viewer' : 'editor')
    setMustChangePassword(detailed.mustChangePassword)
  }, [])

  /**
   * 重新拉一次身份。
   * 改完密码（must_change_password 由 true 变 false）、或管理员改了自己的角色之后调用。
   * 必须先把详情缓存清掉，否则会拿回上一次的旧值。
   */
  const refreshIdentity = useCallback(async () => {
    profileRef.current = null
    const { data } = await auth.getSession().catch(() => ({ data: null, error: null }))
    await syncIdentity(toUser(data))
  }, [syncIdentity])

  const refreshRegistration = useCallback(async () => {
    const open = await fetchRegistrationOpen().catch(() => true)
    setRegistrationOpen(open)
  }, [])

  useEffect(() => {
    let alive = true

    const boot = async () => {
      // 注册开关与微信回跳互不依赖，并行拉取，别让开关拖慢首屏
      void refreshRegistration()

      // 云端：无条件先处理微信回跳，早于任何路由守卫。
      // 自建部署没有微信登录，直接跳过（省掉一次必然失败的 SDK 调用）。
      if (!isLocalBackend) {
        const callback = await handleWechatCallback().catch((error: unknown) => ({
          signedIn: false,
          error: messageOf(error),
        }))
        if (callback.error && alive) setOauthError(callback.error)
      }

      const { data } = await auth.getSession().catch(() => ({ data: null, error: null }))
      if (!alive) return
      await syncIdentity(toUser(data))
      if (alive) setReady(true)
    }

    void boot()

    const subscription = auth.onAuthStateChange((_event, session) => {
      void syncIdentity(toUser(session))
    })
    // SDK 可能返回取消函数，也可能返回 { data: { subscription } }，两种都兼容
    let unsubscribe: (() => void) | undefined
    if (typeof subscription === 'function') {
      unsubscribe = subscription as () => void
    } else {
      const maybe = subscription as { data?: { subscription?: { unsubscribe?: () => void } } } | null
      unsubscribe = maybe?.data?.subscription?.unsubscribe?.bind(maybe.data.subscription)
    }

    return () => {
      alive = false
      unsubscribe?.()
    }
  }, [syncIdentity, refreshRegistration])

  const signInWithPassword = useCallback(async (email: string, password: string) => {
    const { error } = await auth.signInWithPassword({ email, password })
    if (error) throw new Error(friendlyAuthError(error.message))
  }, [])

  /**
   * 自建部署的注册：邮箱 + 密码（姓名可选），不需要任何邮件服务。
   * 注册成功即登录（服务端会直接下发一对令牌），所以这里接着走 syncIdentity。
   */
  const signUp = useCallback(
    async (email: string, password: string, name?: string) => {
      if (!isLocalBackend) throw new Error('该部署请使用邮箱验证码注册')
      const { data, error } = await localAuth.signUp({ email, password, name })
      if (error) throw new Error(friendlyAuthError(error.message))
      await syncIdentity(toUser(data))
    },
    [syncIdentity],
  )

  const sendEmailCode = useCallback(async (email: string) => {
    if (isLocalBackend) throw new Error(CLOUD_ONLY)
    const sent = await auth.sendOtp({ email })
    if (sent.error) throw new Error(friendlyAuthError(sent.error.message))
    if (!sent.data) throw new Error('验证码发送失败，请稍后重试')

    // isExistingUser=false 意味着这次验证码将用于注册新账号。
    // 管理员关闭注册后在此拦下，且不保存挑战，后续提交无码可用。
    if (!sent.data.isExistingUser) {
      const open = await fetchRegistrationOpen().catch(() => true)
      if (!open) {
        otpRef.current = null
        throw new Error(REGISTRATION_CLOSED)
      }
    }

    otpRef.current = {
      email,
      verificationId: sent.data.verificationId,
      isExistingUser: sent.data.isExistingUser,
    }
  }, [])

  const submitEmailCode = useCallback(
    async (email: string, code: string, password?: string) => {
      if (isLocalBackend) throw new Error(CLOUD_ONLY)
      const pending = otpRef.current
      if (!pending || pending.email !== email) {
        throw new Error('请先获取当前邮箱的验证码')
      }
      const completed = await auth.verifyOtp({
        email: pending.email,
        verificationId: pending.verificationId,
        isExistingUser: pending.isExistingUser,
        token: code,
        // 新邮箱注册必须带密码；已注册用户走登录，不需要重复设置
        password: pending.isExistingUser ? undefined : password,
      })
      if (completed.error) throw new Error(friendlyAuthError(completed.error.message))
      otpRef.current = null
      await syncIdentity(toUser(completed.data))
    },
    [syncIdentity],
  )

  const requestPasswordReset = useCallback(async (email: string) => {
    if (isLocalBackend) throw new Error(CLOUD_ONLY)
    const started = await auth.resetPasswordForEmail(email)
    if (started.error) throw new Error(friendlyAuthError(started.error.message))
    if (!started.data) throw new Error('重置邮件发送失败，请稍后重试')
    resetRef.current = { email, handle: started.data }
  }, [])

  const completePasswordReset = useCallback(
    async (code: string, newPassword: string) => {
      if (isLocalBackend) throw new Error(CLOUD_ONLY)
      const pending = resetRef.current
      if (!pending) throw new Error('请先获取重置验证码')
      const completed = await pending.handle.updateUser({ nonce: code, password: newPassword })
      if (completed.error) throw new Error(friendlyAuthError(completed.error.message))
      resetRef.current = null
      await syncIdentity(toUser(completed.data))
    },
    [syncIdentity],
  )

  const changePassword = useCallback(
    async (oldPassword: string, newPassword: string) => {
      const result = await auth.resetPasswordForOld({ oldPassword, newPassword })
      if (result.error) throw new Error(friendlyAuthError(result.error.message))
      // ⚠️ 必须立刻重拉身份：改密成功后服务端把 must_change_password 清成了 false，
      //    不重新同步的话「首登强制改密」的闸门会一直挂着，用户改完密码照样处处点不动。
      await refreshIdentity()
    },
    [refreshIdentity],
  )

  /**
   * 管理员替他人重置密码。
   *
   * 不在这里同步自己的身份 —— 被重置的是**别人**，当前会话不受影响。
   * （服务端只作废目标账号的刷新令牌，管理员的令牌原样保留。）
   * 目标账号用 user_id 定位：姓名可能重名，邮箱用户根本看不到。
   */
  const adminResetPassword = useCallback(async (userId: string, newPassword?: string) => {
    if (!isLocalBackend) throw new Error(LOCAL_ONLY)
    const { error } = await localAuth.adminResetPassword({ userId, newPassword })
    if (error) throw new Error(friendlyAuthError(error.message))
  }, [])

  /* ------------------------------------------------------------------ 账号管理
   *
   * 四个方法都只走 fleet-auth（自建线）。它们做的是「改 app_users / 改 role」
   * 这类前端直连数据库做不到、也不该做的事 ——
   * app_users 对登录用户是 REVOKE ALL，app_members.role 又被 guard 触发器锁着。
   */

  const listUsers = useCallback(async (): Promise<ManagedUser[]> => {
    if (!isLocalBackend) throw new Error(LOCAL_ONLY)
    const { data, error } = await localAuth.listUsers()
    if (error) throw new Error(friendlyAuthError(error.message))
    return (data as { users?: ManagedUser[] } | null)?.users ?? []
  }, [])

  const createUser = useCallback(async (input: CreateUserInput): Promise<CreatedUser> => {
    if (!isLocalBackend) throw new Error(LOCAL_ONLY)
    const { data, error } = await localAuth.createUser(input)
    if (error) throw new Error(friendlyAuthError(error.message))
    const payload = data as { user?: ManagedUser; initial_password?: string | null } | null
    if (!payload?.user) throw new Error('建号失败，请稍后重试')
    return { user: payload.user, initialPassword: payload.initial_password ?? null }
  }, [])

  const updateUser = useCallback(async (patch: UserPatch): Promise<void> => {
    if (!isLocalBackend) throw new Error(LOCAL_ONLY)
    const { error } = await localAuth.updateUser(patch)
    if (error) throw new Error(friendlyAuthError(error.message))
  }, [])

  const listPendingDrivers = useCallback(async (): Promise<PendingDriver[]> => {
    if (!isLocalBackend) throw new Error(LOCAL_ONLY)
    const { data, error } = await localAuth.listPendingDrivers()
    if (error) throw new Error(friendlyAuthError(error.message))
    return (data as { drivers?: PendingDriver[] } | null)?.drivers ?? []
  }, [])

  const signInWithWechat = useCallback(async () => {
    if (isLocalBackend) throw new Error(CLOUD_ONLY)
    await startWechatLogin()
  }, [])

  const signOut = useCallback(async () => {
    const { error } = await auth.signOut()
    if (error) throw new Error(friendlyAuthError(error.message))
    otpRef.current = null
    resetRef.current = null
    profileRef.current = null
    setUser(null)
    setIsAdmin(false)
    setIsViewer(false)
    setRole('editor')
    setMustChangePassword(false)
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      ready,
      isAdmin,
      isViewer,
      role,
      mustChangePassword,
      registrationOpen,
      oauthError,
      clearOauthError: () => setOauthError(null),
      refreshRegistration,
      refreshIdentity,
      signInWithPassword,
      signUp,
      sendEmailCode,
      submitEmailCode,
      requestPasswordReset,
      completePasswordReset,
      changePassword,
      adminResetPassword,
      listUsers,
      createUser,
      updateUser,
      listPendingDrivers,
      signInWithWechat,
      signOut,
    }),
    [
      user,
      ready,
      isAdmin,
      isViewer,
      role,
      mustChangePassword,
      registrationOpen,
      oauthError,
      refreshRegistration,
      refreshIdentity,
      signInWithPassword,
      signUp,
      sendEmailCode,
      submitEmailCode,
      requestPasswordReset,
      completePasswordReset,
      changePassword,
      adminResetPassword,
      listUsers,
      createUser,
      updateUser,
      listPendingDrivers,
      signInWithWechat,
      signOut,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth 必须在 AuthProvider 内使用')
  return value
}
