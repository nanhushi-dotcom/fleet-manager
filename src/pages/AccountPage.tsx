import { useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { isLocalBackend } from '../backend'
import { Field, PageHead, useToast } from '../components/ui'
import { UpdatePanel } from '../components/UpdatePanel'
import { ROLE_HINT, ROLE_LABEL, ROLE_TONE } from '../types'

export function AccountPage() {
  const { user, changePassword, signOut } = useAuth()
  const toast = useToast()
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    setError(null)
    if (!oldPassword) return setError('请输入当前密码')
    if (newPassword.length < 6) return setError('新密码至少 6 位')
    if (newPassword !== confirmPassword) return setError('两次输入的新密码不一致')
    setBusy(true)
    try {
      await changePassword(oldPassword, newPassword)
      setOldPassword('')
      setNewPassword('')
      setConfirmPassword('')
      toast.push('密码已更新', 'ok')
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHead title="账号设置" desc="查看当前登录身份、修改密码与退出登录" />

      <div className="grid-2">
        <div className="card">
          <div className="card-head">
            <h3>当前登录身份</h3>
          </div>
          <div className="card-body">
            <div className="alert-list">
              <div className="alert-item">
                <div>
                  <div className="t">姓名（登录名）</div>
                  <div className="d">{user?.name ?? '未设置'}</div>
                </div>
              </div>
              <div className="alert-item">
                <div>
                  <div className="t">角色</div>
                  <div className="d">
                    <span className={`badge ${ROLE_TONE[user?.role ?? 'editor']}`}>
                      {ROLE_LABEL[user?.role ?? 'editor']}
                    </span>
                    <span style={{ marginLeft: 8 }}>{ROLE_HINT[user?.role ?? 'editor']}</span>
                  </div>
                </div>
              </div>
            </div>
            <p className="cell-sub" style={{ marginTop: 14 }}>
              {isLocalBackend
                ? '本系统全员共用一套数据：所有登录账号都能查看全部车辆、驾驶员、保险与维保记录；' +
                  '新增、修改与删除都会写进审计日志（仅管理员可查）。'
                : '数据隔离说明：车辆、保险与维保记录均按登录账号归属，其他账号无法读写你的数据。'}
            </p>
            <button className="btn ghost" style={{ marginTop: 12 }} onClick={() => void signOut()}>
              退出登录
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-head">
            <h3>修改密码</h3>
          </div>
          <div className="card-body">
            {error ? <div className="notice error">{error}</div> : null}
            <div className="form-stack">
              <Field label="当前密码">
                <input
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={oldPassword}
                  onChange={(event) => setOldPassword(event.target.value)}
                />
              </Field>
              <Field label="新密码">
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  placeholder="至少 6 位"
                />
              </Field>
              <Field label="确认新密码">
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
              </Field>
              <button className="btn" onClick={() => void submit()} disabled={busy}>
                {busy ? '提交中…' : '更新密码'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 软件更新：安卓壳里显示本机版本 + 检查更新；网页版显示最新安卓版本 + 下载入口。
          挂在最下方，因为它平时用不上，只是看版本、给新同事装 App 的入口。 */}
      <UpdatePanel />
    </>
  )
}
