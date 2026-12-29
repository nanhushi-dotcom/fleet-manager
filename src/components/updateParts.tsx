/**
 * 两个更新弹窗（启动闸门 UpdateGate / 账号设置里的 UpdatePanel）共用的展示块。
 *
 * 抽出来的唯一理由是**文案**：权限说明、下载进度、安装提示、失败提示这几段
 * 又长又关键 —— 少一句「只需设置一次」用户就会以为每次更新都要重新授权，
 * 少一句「本应用会自动关闭」用户就会以为应用崩了。写成两份迟早会漂移，
 * 所以放在这里一份。样式沿用 styles.css 里的 .update-* 前缀那一块。
 */
import { formatBytes } from '../lib/updater'
import type { UpdatePhase } from './useUpdateFlow'

/**
 * 更新说明在 README 里带 markdown 加粗标记（`**这样**`），弹窗是纯文本渲染，
 * 直接显示会露出一堆星号。这里统一去掉标记 —— 换来的可读性比保留粗体更值。
 */
export function plainNotes(notes: string[]): string[] {
  return notes.map((n) => n.replace(/\*\*(.+?)\*\*/g, '$1'))
}

/** 「旧版本 → 新版本」+ 安装包体积 + 本次更新内容 */
export function VersionDelta({
  from,
  to,
  size,
  notes,
  notesTitle = '本次更新内容',
}: {
  from: string
  to: string
  size?: number
  notes: string[]
  notesTitle?: string
}) {
  const items = plainNotes(notes)
  return (
    <>
      <div className="update-versions">
        <span className="update-from">{from}</span>
        <span className="update-arrow">→</span>
        <span className="update-to">{to}</span>
      </div>
      <div className="cell-sub">
        安装包 {formatBytes(size)}
        {items.length ? '' : '；本次更新暂无说明'}
      </div>
      {items.length > 0 ? (
        <div className="update-notes">
          <div className="update-notes-title">{notesTitle}</div>
          <ul>
            {items.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  )
}

/**
 * 下载流程的四种状态提示。`idle` / `prompt` 不渲染任何东西 ——
 * 那时候该由调用方显示「要不要更新」而不是「正在干什么」。
 */
export function UpdateFlowStatus({
  phase,
  percent,
  error,
}: {
  phase: UpdatePhase
  percent: number
  error: string
}) {
  return (
    <>
      {phase === 'need-permission' ? (
        <div className="update-tip">
          <strong>需要先允许一次安装权限</strong>
          <div>
            这是安卓系统的硬性要求：从应用内安装新版本，必须先允许「车队管理」安装未知应用。
            <strong>只需设置一次，以后更新全自动</strong>，不会再打扰你。
          </div>
          <div className="cell-sub">点下面的按钮会跳到系统设置页，打开开关后返回本应用即可，会自动继续。</div>
        </div>
      ) : null}

      {phase === 'downloading' ? (
        <div className="update-progress">
          <div className="update-bar">
            <i style={{ width: `${percent < 0 ? 100 : percent}%` }} />
          </div>
          <div className="cell-sub">
            {percent < 0 ? '正在下载…' : `正在从 NAS 下载… ${percent}%`}
          </div>
        </div>
      ) : null}

      {phase === 'installing' ? (
        <div className="update-tip">
          <strong>下载完成，已打开安装界面</strong>
          <div>请在系统弹出的界面点「安装」。安装过程中本应用会自动关闭，装好后重新打开即可。</div>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="update-tip danger">
          <strong>{error}</strong>
          <div>可以稍后重试。当前版本仍可正常使用，不影响业务。</div>
        </div>
      ) : null}
    </>
  )
}
