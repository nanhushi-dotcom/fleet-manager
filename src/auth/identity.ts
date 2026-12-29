/**
 * 登录身份的取值口径。
 *
 * 单独放一个不依赖 React 的模块，是为了这段逻辑能直接跑单测 —— 它踩过坑：
 * `cloud.auth.getSession()` 返回的 `session.user` 来自登录那一刻的 token 载荷，
 * SDK 的 `userFromSessionPayload()` 只从里面映射了 `sub`（→ id）、`name`、
 * `avatar_url`、`is_anonymous`，**没有 email 和 phone**。
 * 邮箱与手机号只在 `cloud.auth.getUser()`（GET /v1/user/me）返回的对象里。
 *
 * 所以「拿 session 当身份」会得到 email 恒为 null 的结果：侧栏一直显示兜底文案、
 * app_members 的邮箱与昵称恒为 NULL、账号设置页一直显示「未绑定邮箱」。
 */

import { isRole, type Role } from '../types'

export interface AuthUser {
  id: string
  /**
   * 账号名。
   *
   * ⚠️ 2026-10-13 起在 NAS 线这里放的是**中文姓名**（`app_users.display_name`），
   *    不再是平台账号名。自建服务的 publicUser() 把 display_name 映射成 name，
   *    所以下面这段历史说明依然成立：拿 session 当身份只能拿到 name，邮箱要另查。
   */
  name: string | null
  /**
   * ⚠️ NAS 线这里是**系统自动生成的内部邮箱**（`u00001@fleet.local`），
   *    用户看不到、也用不到（本系统刻意不引入 SMTP）。
   *    保留字段是为了让 touch_member() 有值可写、以及云端线继续工作。
   *    界面上不要展示它 —— 账号设置页显示的是姓名与角色。
   */
  email: string | null
  phone: string | null
  /** 角色：admin / editor / viewer。判定真源在服务端，这里只是拿来做界面门禁 */
  role: Role
  /** 首次登录（管理员发的初始密码）还没改掉时为 true —— 此时服务端拒绝一切写入 */
  mustChangePassword: boolean
}

/** 平台用户对象的可读字段；session.user 与 /v1/user/me 返回的是同一种形状 */
export type UserLike = {
  id?: unknown
  name?: string | null
  email?: string | null
  phone?: string | null
  role?: unknown
  /** 服务端按库列名下发（snake_case），到这里再转成 mustChangePassword */
  must_change_password?: unknown
} | null

export type SessionLike = { user?: UserLike } | null

/** 缺失一律落成 null，不用 undefined —— 渲染层全部按 null 判空 */
export function parseUser(raw: UserLike): AuthUser | null {
  if (!raw) return null
  return {
    id: String(raw.id ?? ''),
    name: raw.name ?? null,
    email: raw.email ?? null,
    phone: raw.phone ?? null,
    // 认不出来的角色一律当录入员 —— 宁可界面多给权限也不能把正常人误降级成只读；
    // 真正的写限制由 RLS 兜底，这里只是门禁（与 fetchIsViewer 的失败降级同一思路）。
    role: isRole(raw.role) ? raw.role : 'editor',
    mustChangePassword: raw.must_change_password === true,
  }
}

export function toUser(session: SessionLike): AuthUser | null {
  return parseUser(session?.user ?? null)
}

/** 详情优先、session 兜底；某个字段详情里没有时不能把 session 已有的值冲掉 */
export function mergeUser(base: AuthUser, detail: AuthUser | null): AuthUser {
  if (!detail) return base
  return {
    id: base.id || detail.id,
    name: detail.name ?? base.name,
    email: detail.email ?? base.email,
    phone: detail.phone ?? base.phone,
    // 角色与改密标志以详情为准：它刚查过库，比登录那一刻的令牌载荷新
    role: detail.role,
    mustChangePassword: detail.mustChangePassword,
  }
}

/** 侧栏与账号页显示的那个名字：真名优先，逐级回退到邮箱、手机号 */
export function displayName(user: AuthUser | null): string | null {
  if (!user) return null
  return user.name ?? user.email ?? user.phone ?? null
}
