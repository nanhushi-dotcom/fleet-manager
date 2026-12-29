import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

import { MAINTENANCE_KIND_TONE, VEHICLE_SITE_TONE } from '../types'

/* ------------------------------------------------------------------ 载入态 */

export function Splash({ text = '正在加载…' }: { text?: string }) {
  return (
    <div className="splash">
      <div className="spinner" />
      <span>{text}</span>
    </div>
  )
}

/* ------------------------------------------------------------------ 轻提示 */

type ToastKind = 'info' | 'ok' | 'error'
interface ToastItem {
  id: number
  kind: ToastKind
  text: string
}

const ToastContext = createContext<{ push: (text: string, kind?: ToastKind) => void } | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])

  const push = useCallback((text: string, kind: ToastKind = 'info') => {
    const id = Date.now() + Math.random()
    setItems((prev) => [...prev, { id, kind, text }])
    window.setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id))
    }, 3600)
  }, [])

  const value = useMemo(() => ({ push }), [push])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-host">
        {items.map((item) => (
          <div key={item.id} className={`toast ${item.kind}`}>
            {item.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用')
  return ctx
}

/* ------------------------------------------------------------------ 弹层 */

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /** 内容较宽时用（导入错误明细这类表格），默认 520px */
  wide?: boolean
}) {
  return (
    <div className="modal-mask" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`modal${wide ? ' modal-wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 表单字段 */

export function Field({
  label,
  hint,
  span,
  children,
}: {
  label: string
  hint?: string
  span?: boolean
  children: ReactNode
}) {
  return (
    <div className={`field${span ? ' span-2' : ''}`}>
      <label>{label}</label>
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </div>
  )
}

/* ------------------------------------------------------------------ 状态徽标 */

const TONE_BY_VALUE: Record<string, string> = {
  // 车辆状态
  正常: 'ok',
  维修: 'warn',
  备用: 'info',
  // 保险状态（由到期日派生）
  active: 'ok',
  expiring: 'warn',
  expired: 'danger',
}

export function StatusBadge({ value, label }: { value: string; label: string }) {
  return <span className={`badge ${TONE_BY_VALUE[value] ?? 'muted'}`}>{label}</span>
}

/**
 * 所属站点的彩色标识。
 *
 * 单独一个组件而不是复用 StatusBadge：两者的取值域完全不重叠（站点是中文地名，
 * 状态是「正常/维修/备用」），共用一张色调表迟早会互相踩到；这里查
 * VEHICLE_SITE_TONE，未配置的站点落灰色兜底。
 */
export function SiteBadge({ site }: { site: string }) {
  return <span className={`badge ${VEHICLE_SITE_TONE[site] ?? 'muted'}`}>{site}</span>
}

/**
 * 保养维修类型的彩色标识（保养 / 维修 / 年检 / 事故 / 换胎）。
 *
 * 与 `SiteBadge` 完全同一套做法：查 `MAINTENANCE_KIND_TONE` 拿色调类，
 * 认不出的值落灰色兜底。**刻意不复用 StatusBadge** —— 状态那套色调
 * （绿=正常、橙=维修、蓝=备用）与类型要表达的意思完全不同，
 * 共用一张表会出现「保养」和「正常」撞色这种莫名其妙的观感。
 */
export function KindBadge({ kind }: { kind: string }) {
  return <span className={`badge ${MAINTENANCE_KIND_TONE[kind] ?? 'muted'}`}>{kind}</span>
}

/* ------------------------------------------------------------------ 表格单元格
 *
 * 手机端（≤720px）业务表格会变成「一行一卡」的卡片列表，卡片里每一行都需要列名。
 * 做法：列名写进 data-label，桌面端完全不读它 —— 渲染结果与直接写 <td> 一模一样；
 * 手机端 styles.css 用 td::before 把列名补回来。
 *
 * ⚠️ label 必须与同一列的 <th> 文字一致。两者在源码里相邻，肉眼即可对齐；
 *    漏写或写错，手机端那一行就没有列名，桌面上则毫无征兆。
 */

export function Td({
  label,
  className,
  heading,
  title,
  children,
}: {
  /** 列名，与所在列的表头一致 */
  label: string
  className?: string
  /** 手机端把这一行渲染成卡片标题（通常是车牌号 / 姓名 / 单号这类首列） */
  heading?: boolean
  /** 可选：鼠标悬停提示。宽表里被限宽省略的列用它显示全文 */
  title?: string
  children: ReactNode
}) {
  const cls = [className, heading ? 'card-title' : ''].filter(Boolean).join(' ')
  return (
    <td className={cls} data-label={label} title={title}>
      {/* 内容包一层：手机端是 label 左、值右的两栏 flex，需要一个稳定的右栏元素 */}
      <span className="cell">{children}</span>
    </td>
  )
}

/* ------------------------------------------------------------------ 空态 */

export function EmptyState({ text }: { text: string }) {
  return (
    <div className="empty">
      <div className="icon">◍</div>
      {text}
    </div>
  )
}

/* ------------------------------------------------------------------ 只读提示 */

/**
 * 只读账号的提示条。
 *
 * 光把按钮藏起来不够：使用者看不到「为什么没有新增按钮」，
 * 会当成页面出故障。所以隐藏入口的同时，明确说清原因与能看什么。
 */
export function ReadOnlyNotice({ what }: { what: string }) {
  return (
    <div className="notice info">
      当前是<strong>只读账号</strong>：可以查看{what}，不能新增、修改或删除。如需调整数据，请联系管理员。
    </div>
  )
}

/* ------------------------------------------------------------------ 页头 */

export function PageHead({
  title,
  desc,
  actions,
}: {
  title: string
  desc?: string
  actions?: ReactNode
}) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {desc ? <p>{desc}</p> : null}
      </div>
      {actions ? <div className="head-actions">{actions}</div> : null}
    </div>
  )
}
