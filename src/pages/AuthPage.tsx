import { useEffect, useState } from 'react'
import { BACKEND_LABEL, isLocalBackend } from '../backend'
import { useAuth } from '../auth/AuthContext'
import { isEmailLike, resolveLoginId } from '../auth/loginId'

type Tab = 'password' | 'otp' | 'signup' | 'reset'

const TAB_LABEL: Record<Tab, string> = {
  password: '密码登录',
  otp: '验证码登录',
  signup: '注册',
  reset: '找回密码',
}

/**
 * 自建部署（NAS）不发邮件，所以「验证码登录」与「找回密码」没有实现基础：
 * 前者要往邮箱发码，后者要往邮箱发重置链接 —— 两者都需要 SMTP，
 * 而自建这套是刻意不引入邮件服务的（邮箱只作为登录标识使用）。
 * 于是这两个 tab 只在云端出现。
 */
const signupNeedsCode = !isLocalBackend

export function AuthPage() {
  const auth = useAuth()
  const [tab, setTab] = useState<Tab>('password')
  const [email, setEmail] = useState('')
  const [signupName, setSignupName] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [countdown, setCountdown] = useState(0)

  useEffect(() => {
    if (auth.oauthError) setError(auth.oauthError)
  }, [auth.oauthError])

  useEffect(() => {
    if (countdown <= 0) return
    const timer = window.setTimeout(() => setCountdown((value) => value - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [countdown])

  // 自建部署下把不可用的 tab 弹回密码登录：
  // 正常路径点不到，但浏览器回退、遗留的组件状态都可能把它带出来
  useEffect(() => {
    if (isLocalBackend && (tab === 'otp' || tab === 'reset')) setTab('password')
  }, [tab])

  const switchTab = (next: Tab) => {
    setTab(next)
    setError(null)
    setInfo(null)
    setCode('')
    auth.clearOauthError()
  }

  // 管理员关闭注册后，把正停在注册页的人推回登录页
  useEffect(() => {
    if (auth.registrationOpen || tab !== 'signup') return
    setTab('password')
    setError(null)
    setInfo(null)
  }, [auth.registrationOpen, tab])

  /** 统一包一层：处理 busy / 错误 / 倒计时，避免四个流程各写一遍 */
  const run = async (task: () => Promise<void>, onDone?: () => void) => {
    setBusy(true)
    setError(null)
    try {
      await task()
      onDone?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  /**
   * 把输入框里的内容解析成真正拿去登录的标识。
   *
   * ⚠️ 两个后端在这一步分道扬镳：
   *    自建线（NAS）—— 服务端 /auth/signin 同时接受**姓名**与邮箱，前端原样送过去即可，
   *      不做任何归一。这也是「中文姓名登录」能成立的原因：姓名到邮箱的映射在服务端完成，
   *      不会像别名表那样把全员邮箱泄进前端产物。
   *    云端线 —— 平台不支持用户名登录，所以还是老办法：靠 LOGIN_ALIASES
   *      把短名字补成完整邮箱再走邮箱通道（见 auth/loginId.ts）。
   *
   * 注册（plainEmailOnly）两边都要求完整邮箱：新账号就是新身份，必须给真邮箱。
   */
  const resolveId = (plainEmailOnly = false): string | null => {
    if (isLocalBackend) {
      const value = email.trim()
      if (!value) {
        setError(plainEmailOnly ? '请输入完整的邮箱地址' : '请输入姓名')
        return null
      }
      if (plainEmailOnly && !isEmailLike(value)) {
        setError('请输入完整的邮箱地址')
        return null
      }
      return value
    }

    if (plainEmailOnly) {
      if (!isEmailLike(email)) {
        setError('请输入完整的邮箱地址')
        return null
      }
      return email.trim()
    }
    const resolved = resolveLoginId(email)
    if (!resolved) {
      setError(email.trim() ? '用户名无法识别，请改用完整邮箱登录' : '请输入邮箱或用户名')
      return null
    }
    return resolved
  }

  // —— 发送类动作绑定到「获取验证码」，提交类动作绝不重新发码 ——
  const sendCode = () =>
    run(async () => {
      const id = resolveId()
      if (!id) return
      await auth.sendEmailCode(id)
      setCode('')
      setCountdown(60)
      setInfo('验证码已发送，请查收邮件（10 分钟内有效）')
    })

  const sendResetCode = () =>
    run(async () => {
      const id = resolveId()
      if (!id) return
      await auth.requestPasswordReset(id)
      setCode('')
      setCountdown(60)
      setInfo('若该邮箱已注册，重置验证码已发出，请查收邮件')
    })

  const submitPassword = () =>
    run(async () => {
      const id = resolveId()
      if (!id) return
      if (!password) return setError('请输入密码')
      await auth.signInWithPassword(id, password)
    })

  const submitOtp = () =>
    run(async () => {
      // 与 sendCode 解析到同一个邮箱即算同一次挑战，所以两次输法不同也没关系
      const id = resolveId()
      if (!id) return
      if (!code) return setError('请输入验证码')
      await auth.submitEmailCode(id, code.trim())
    })

  const submitSignup = () =>
    run(async () => {
      const id = resolveId(true)
      if (!id) return
      if (password.length < 6) return setError('密码至少 6 位')
      // 自建部署：邮箱 + 密码直接开通，没有邮件验证码这一步
      if (!signupNeedsCode) {
        await auth.signUp(id, password, signupName.trim() || undefined)
        return
      }
      if (!code) return setError('请输入验证码')
      await auth.submitEmailCode(id, code.trim(), password)
    })

  const submitReset = () =>
    run(async () => {
      if (!code) return setError('请输入验证码')
      if (newPassword.length < 6) return setError('新密码至少 6 位')
      await auth.completePasswordReset(code.trim(), newPassword)
    })

  const showCodeField = tab === 'otp' || (tab === 'signup' && signupNeedsCode)

  return (
    <div className="auth-wrap">
      <section className="auth-hero">
        <div className="logo">
          <i>⛟</i>
          车队管理系统
        </div>
        <div>
          <h1>
            车辆、保险与维保
            <br />
            一套系统管到底
          </h1>
          {/* 两个后端的授权模型不同，这句得分开写：
              自建线 2.0 起是「全员共享 + 按角色授权」，云端仍是按 owner 隔离 */}
          <p>
            {isLocalBackend
              ? `按角色授权：管理员、录入员、只读账号各司其职，数据全员共享并留痕，登录后自动同步到${BACKEND_LABEL}数据库。`
              : `多账号体系下数据按用户隔离，登录后自动同步到${BACKEND_LABEL}数据库。`}
          </p>
          <ul>
            <li>车辆档案与在用状态跟踪</li>
            <li>保单台账与到期提醒</li>
            <li>保养维修记录与里程留档</li>
            <li>维保费用归集与月度统计</li>
          </ul>
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-card">
          <h2>{TAB_LABEL[tab]}</h2>
          <p className="sub">
            {tab === 'signup'
              ? signupNeedsCode
                ? '新邮箱注册需要验证码与密码'
                : '设置邮箱、姓名与密码即可开通账号'
              : tab === 'reset'
                ? '通过邮箱验证码重置登录密码，可填邮箱或用户名'
                : isLocalBackend
                  ? '用姓名 + 密码进入车队管理系统'
                  : '用邮箱或用户名 + 密码、或邮箱验证码进入车队管理系统'}
          </p>

          <div className="tabs">
            <button
              className={tab === 'password' ? 'active' : ''}
              onClick={() => switchTab('password')}
              type="button"
            >
              密码登录
            </button>
            {isLocalBackend ? null : (
              <button
                className={tab === 'otp' ? 'active' : ''}
                onClick={() => switchTab('otp')}
                type="button"
              >
                验证码登录
              </button>
            )}
            {auth.registrationOpen ? (
              <button
                className={tab === 'signup' ? 'active' : ''}
                onClick={() => switchTab('signup')}
                type="button"
              >
                注册
              </button>
            ) : null}
          </div>

          {error ? <div className="notice error">{error}</div> : null}
          {info ? <div className="notice ok">{info}</div> : null}
          {auth.registrationOpen ? null : (
            <div className="notice info">管理员已关闭注册，当前不接受新账号；已有账号可正常登录。</div>
          )}

          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault()
              if (tab === 'password') void submitPassword()
              else if (tab === 'otp') void submitOtp()
              else if (tab === 'signup') void submitSignup()
              else void submitReset()
            }}
          >
            {tab === 'reset' ? null : (
              <div className="field">
                <label>
                  {tab === 'signup' ? '邮箱' : isLocalBackend ? '姓名' : '邮箱 / 用户名'}
                </label>
                <input
                  className="input"
                  // 注册必须是完整邮箱，留着浏览器原生校验；登录类在自建线是中文姓名、
                  // 在云端线是短用户名，都不能写成 type="email" —— 原生校验会直接把提交挡掉
                  type={tab === 'signup' ? 'email' : 'text'}
                  autoComplete="username"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder={
                    tab === 'signup'
                      ? 'name@company.com'
                      : isLocalBackend
                        ? '请输入你的姓名'
                        : 'name@company.com 或用户名'
                  }
                />
              </div>
            )}

            {/* 自建线登录靠姓名，所以注册时必须能填姓名；留空则服务端取邮箱前缀兜底 */}
            {tab === 'signup' && isLocalBackend ? (
              <div className="field">
                <label>姓名</label>
                <input
                  className="input"
                  type="text"
                  autoComplete="name"
                  value={signupName}
                  onChange={(event) => setSignupName(event.target.value)}
                  placeholder="登录时用的姓名，如：张三"
                />
              </div>
            ) : null}

            {tab === 'password' ? (
              <div className="field">
                <label>密码</label>
                <input
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="请输入登录密码"
                />
              </div>
            ) : null}

            {tab === 'signup' ? (
              <div className="field">
                <label>密码</label>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="至少 6 位"
                />
              </div>
            ) : null}

            {tab === 'reset' ? (
              <>
                <div className="field">
                  <label>邮箱 / 用户名</label>
                  <input
                    className="input"
                    type="text"
                    autoComplete="username"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="name@company.com 或用户名"
                  />
                </div>
                <div className="field">
                  <label>验证码</label>
                  <div className="row-inline">
                    <input
                      className="input"
                      value={code}
                      onChange={(event) => setCode(event.target.value)}
                      placeholder="邮件中的验证码"
                    />
                    <button
                      className="btn ghost"
                      type="button"
                      disabled={busy || countdown > 0}
                      onClick={() => void sendResetCode()}
                    >
                      {countdown > 0 ? `${countdown}s` : '获取验证码'}
                    </button>
                  </div>
                </div>
                <div className="field">
                  <label>新密码</label>
                  <input
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    placeholder="至少 6 位"
                  />
                </div>
              </>
            ) : null}

            {showCodeField ? (
              <div className="field">
                <label>邮箱验证码</label>
                <div className="row-inline">
                  <input
                    className="input"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder="6 位验证码"
                  />
                  <button
                    className="btn ghost"
                    type="button"
                    disabled={busy || countdown > 0}
                    onClick={() => void sendCode()}
                  >
                    {countdown > 0 ? `${countdown}s` : '获取验证码'}
                  </button>
                </div>
              </div>
            ) : null}

            <button className="btn block" type="submit" disabled={busy}>
              {busy
                ? '处理中…'
                : tab === 'password'
                  ? '登录'
                  : tab === 'otp'
                    ? '验证码登录'
                    : tab === 'signup'
                      ? signupNeedsCode
                        ? '注册并登录'
                        : '注册'
                      : '重置密码并登录'}
            </button>
          </form>

          {/*
            微信扫码入口已移除此处。平台把微信登录归到 `custom`（自定义登录）provider，
            每见到一个陌生的微信 openid 就新建一个独立用户，且平台与 SDK 都不提供
            「把第三方身份绑定到已有账号」的能力（官方原文：provider bind/unbind 属于
            account linking，不在公开契约内）。结果就是同一个人的微信登录与邮箱登录
            会分裂成两个互不相通的账号。
            平台侧关闭微信登录后该入口也无法工作，因此不再展示。
            AuthContext 里的微信回跳处理保留，日后如需重新启用只需补回这个按钮。
          */}

          <div style={{ marginTop: 18, display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
            {isLocalBackend ? (
              // 自建部署没有邮件服务，自助找回密码无从实现；管理员可以在
              // 「系统管理」里给忘记密码的账号重置一次
              <span className="cell-sub">忘记密码请联系管理员重置</span>
            ) : tab === 'reset' ? (
              <button className="btn ghost sm" type="button" onClick={() => switchTab('password')}>
                返回登录
              </button>
            ) : (
              <button className="btn ghost sm" type="button" onClick={() => switchTab('reset')}>
                忘记密码？
              </button>
            )}
            {tab === 'signup' || !auth.registrationOpen ? null : (
              <button className="btn ghost sm" type="button" onClick={() => switchTab('signup')}>
                注册新账号
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
