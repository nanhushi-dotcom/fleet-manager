/**
 * 首登强制改密闸门。
 *
 * 管理员发的初始密码只用来「把账号交到本人手里」，所以在改掉之前，服务端会拒绝
 * 这个账号的**一切写入** —— 15 条写策略都带 `NOT public.must_change_password()`。
 *
 * 那为什么还要前端拦一道？因为只靠数据库拦的体验是「每个保存按钮都失败」，
 * 使用者会以为系统坏了。这里在进系统之前就把人挡在改密页，只放行「改密码」与「退出登录」。
 *
 * ⚠️ 这只是体验层。真正的硬拦截在 RLS 上：改一下 localStorage 也绕不过去。
 *    所以这个组件**不是**安全措施，不要因为它被绕过而担心。
 */

import { useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { Field, useToast } from './ui'

export function ForcePasswordChange() {
  const { user, changePassword, signOut } = useAuth()
  const toast = useToast()
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    setError(null)
    if (!oldPassword) return setError('请输入管理员给你的初始密码')
    if (newPassword.length < 6) return setError('新密码至少 6 位')
    if (newPassword === oldPassword) return setError('新密码不能和初始密码一样')
    if (newPassword !== confirmPassword) return setError('两次输入的新密码不一致')
    setBusy(true)
    try {
      // changePassword 内部会在成功后重新同步身份，
      // 于是 mustChangePassword 变 false、这个闸门自动放行（见 AuthContext）。
      await changePassword(oldPassword, newPassword)
      toast.push('密码已更新，可以开始使用了', 'ok')
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-wrap">
      <section className="auth-hero">
        <div className="logo">
          <i>⛟</i>
          车队管理系统
        </div>
        <div>
          <h1>
            首次登录
            <br />
            请先修改密码
          </h1>
          <p>管理员给你的密码只用来把账号交到你手上，改掉之后才能录入数据。</p>
          <ul>
            <li>新密码只要求至少 6 位，不要求复杂字符</li>
            <li>改完会自动用新密码登录当前设备</li>
            <li>其他已登录的设备会被登出，需要重新登录一次</li>
            <li>忘记密码请联系管理员重置</li>
          </ul>
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-card">
          <h2>设置新密码</h2>
          <p className="sub">当前账号：{user?.name ?? '—'}</p>

          {error ? <div className="notice error">{error}</div> : null}

          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
          >
            <Field label="当前密码（初始密码）">
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                value={oldPassword}
                onChange={(event) => setOldPassword(event.target.value)}
              />
            </Field>
            <Field label="新密码" hint="至少 6 位">
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                placeholder="想一个自己记得住的"
              />
            </Field>
            <Field label="确认新密码">
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                placeholder="再输一次"
              />
            </Field>
            <button className="btn block" type="submit" disabled={busy}>
              {busy ? '提交中…' : '修改密码并进入系统'}
            </button>
          </form>

          <div style={{ marginTop: 18, display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
            <span className="cell-sub">初始密码由管理员当面告知</span>
            <button className="btn ghost sm" type="button" onClick={() => void signOut()}>
              退出登录
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}
