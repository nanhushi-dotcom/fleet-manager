/**
 * 登录框的标识符归一。
 *
 * 平台**不支持用用户名登录** —— 三条依据：
 *   1. 官方 auth 契约明确 `username login` 不在公开 SDK 能力内（provisioned 环境未启用）
 *   2. 实测 `auth.users.username` 为 NULL，该账号的登录标识就是 email
 *   3. 实测 `POST /.cloud/auth/v1/verification` 用裸用户名会被平台正则挡下
 *      （`SendVerificationCodeRequest.Email` 要求 `xxx@yyy.zz` 形式）
 *
 * 所以这里做的是把短名字**补成完整邮箱**再走正常的邮箱登录 ——
 * 不是绕过平台能力，只是省得用户手打 `@example.com`。
 *
 * ⚠️ 下面的值是账号邮箱，会进前端产物（公开可见）。这里只放别名，
 * 绝不要放密码、密钥之类的真正机密。
 */

/** 短名字 → 完整登录邮箱。加新账号时在这里补一行；键统一按小写比较 */
export const LOGIN_ALIASES: Record<string, string> = {
  '13800000000': '13800000000@example.com',
}

/** 与登录页原有的校验同口径：有一个 @、两侧非空、域名带点 */
export function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}

/**
 * 把用户输入的登录标识归一成用于登录的邮箱。
 * - 已经是邮箱 → 去空格后原样返回
 * - 命中别名表 → 返回对应邮箱（大小写不敏感）
 * - 都不命中 → null，由调用方给出明确提示
 */
export function resolveLoginId(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (isEmailLike(value)) return value
  return LOGIN_ALIASES[value.toLowerCase()] ?? null
}
