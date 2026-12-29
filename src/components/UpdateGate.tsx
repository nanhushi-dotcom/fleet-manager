/**
 * 启动时的自更新闸门。
 *
 * 挂在 App 最外层（登录页和主界面之上），只有当构建目标是安卓壳、
 * 且 NAS 上确实有新版本时才渲染出弹窗 —— 其余时候返回 null，对现有
 * 页面结构零影响。网页版 canSelfUpdate 恒为 false，整套逻辑是死代码。
 *
 * 策略（与需求确认一致）：**可跳过**。用户点「稍后」只关掉本次会话的提示，
 * 下次启动还会再提醒 —— 不持久化「跳过这个版本」，避免用户被永久留在旧版上。
 *
 * 下载/安装状态机走 useUpdateFlow、展示块走 updateParts —— 与「账号设置」里的
 * 检查更新面板共用，理由见那两个文件。
 */
import { useEffect, useState } from 'react'
import { canSelfUpdate, checkUpdate, type UpdateInfo } from '../lib/updater'
import { Modal } from './ui'
import { UpdateFlowStatus, VersionDelta } from './updateParts'
import { useUpdateFlow } from './useUpdateFlow'

export function UpdateGate() {
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const { phase, percent, error, busy, start, requestPermission, reset } = useUpdateFlow()

  // 启动时静默检查一次。任何异常都咽掉 —— 更新是锦上添花，
  // 网络不通的早晨不能因此把应用卡在启动页。
  useEffect(() => {
    if (!canSelfUpdate) return
    let alive = true
    checkUpdate()
      .then((found) => {
        if (alive && found) setInfo(found)
      })
      .catch(() => {
        /* 静默：当作没有更新 */
      })
    return () => {
      alive = false
    }
  }, [])

  if (!info) return null

  // 闸门一弹出来就是要用户表态，所以 hook 里的 idle 在这里等同「待确认」
  const view = phase === 'idle' ? 'prompt' : phase

  const close = () => {
    if (busy) return
    setInfo(null)
    reset()
  }

  return (
    <Modal
      title={view === 'error' ? '更新失败' : '发现新版本'}
      onClose={close}
      footer={
        <>
          {view === 'prompt' || view === 'error' ? (
            <>
              <button className="btn ghost" onClick={() => setInfo(null)}>
                稍后
              </button>
              <button className="btn" onClick={() => void start(info)}>
                {view === 'error' ? '重试' : '立即更新'}
              </button>
            </>
          ) : null}

          {view === 'need-permission' ? (
            <>
              <button className="btn ghost" onClick={() => setInfo(null)}>
                稍后
              </button>
              <button className="btn" onClick={() => void requestPermission()}>
                去授权
              </button>
            </>
          ) : null}

          {view === 'downloading' ? (
            <span className="update-foot-note">下载中，请保持应用在前台…</span>
          ) : null}

          {view === 'installing' ? (
            <button className="btn ghost" onClick={() => setInfo(null)}>
              知道了
            </button>
          ) : null}
        </>
      }
    >
      <div className="update-box">
        <VersionDelta
          from={info.currentVersionName}
          to={info.versionName}
          size={info.size}
          notes={info.notes ?? []}
        />
        <UpdateFlowStatus phase={phase} percent={percent} error={error} />
      </div>
    </Modal>
  )
}
