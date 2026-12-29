/**
 * 审计日志的纯函数部分（可单独打包跑单测，不依赖 React / 网络）。
 *
 * `audit_logs.changes` 一个字段承载了三种形状，全靠动作类型区分：
 *   INSERT → { after:  {整行…} }
 *   DELETE → { before: {整行…} }
 *   UPDATE → { 字段: { before, after }, … }   ← 逐字段比对，只记真变了的
 * 界面上要把它渲染成「谁把什么从 X 改成了 Y」，转换逻辑收在这里，
 * 免得散在组件里各写一遍 —— 三处写歪一处，日志就会显示成错的。
 */

import { AUDIT_FIELD_LABEL, ROLE_LABEL, isRole } from '../types'
import { fmtDateTime } from './format'

/** 整行 dump 时跳过的字段：这几列是系统维护的，列出来只会淹没真正的变更 */
const NOISE_FIELDS = new Set(['id', 'owner_id', 'created_at', 'updated_at', 'data'])

export type AuditChangeMode = 'insert' | 'update' | 'delete'

export interface AuditDiffRow {
  key: string
  /** 中文字段名，取不到就退回原始列名 */
  label: string
  /** 变更前的值；null = 原来没有值（插入时的空白、或字段被清空） */
  before: string | null
  after: string | null
}

export interface AuditDiff {
  mode: AuditChangeMode
  rows: AuditDiffRow[]
}

/**
 * 单个值 → 人能读的字符串。
 * 空字符串与 null 一律归一成 null，界面上显示成「空」——
 * 「原来是空的」和「原来没有这个字段」对使用者是同一件事。
 */
export function fmtAuditValue(key: string, value: unknown): string | null {
  if (value === null || value === undefined) return null
  // 角色字段存的是英文 token，显示要换中文（app_members.role 的变更走这条）
  if (key === 'role' && isRole(value)) return ROLE_LABEL[value]
  if (key === 'active') return value === true ? '启用' : '停用'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    // ISO 时间戳按本地时间显示；纯日期（YYYY-MM-DD）原样保留
    if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return fmtDateTime(text)
    return text
  }
  // 数组 / 对象：审计里只有 jsonb 字段会走到这里，直接 JSON 化
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function fieldLabel(key: string): string {
  return AUDIT_FIELD_LABEL[key] ?? key
}

/**
 * 把一条日志的 changes 摊平成若干行「原值 → 新值」。
 *
 * 整行 dump（插入 / 删除）会把系统维护的字段滤掉；逐字段 diff 不做过滤 ——
 * 那些字段能出现在 diff 里，就说明它们真的被改过。
 */
export function describeChanges(changes: unknown): AuditDiff {
  if (!changes || typeof changes !== 'object') return { mode: 'update', rows: [] }
  const record = changes as Record<string, unknown>
  const keys = Object.keys(record)

  // 整行快照：键只有一个，且是 after / before
  if (keys.length === 1 && (keys[0] === 'after' || keys[0] === 'before')) {
    const mode: AuditChangeMode = keys[0] === 'after' ? 'insert' : 'delete'
    const row = record[keys[0]]
    if (!row || typeof row !== 'object') return { mode, rows: [] }
    const rows: AuditDiffRow[] = []
    for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
      if (NOISE_FIELDS.has(key)) continue
      const text = fmtAuditValue(key, value)
      if (text === null) continue
      rows.push({
        key,
        label: fieldLabel(key),
        before: mode === 'delete' ? text : null,
        after: mode === 'insert' ? text : null,
      })
    }
    return { mode, rows }
  }

  // 逐字段 diff
  const rows: AuditDiffRow[] = []
  for (const key of keys) {
    const item = record[key]
    if (!item || typeof item !== 'object') continue
    const before = fmtAuditValue(key, (item as Record<string, unknown>).before)
    const after = fmtAuditValue(key, (item as Record<string, unknown>).after)
    // 两个值渲染后都空（比如备注从 '' 改成 null）就不占一行，免得用户看到一行全是「空」
    if (before === null && after === null) continue
    rows.push({ key, label: fieldLabel(key), before, after })
  }
  return { mode: 'update', rows }
}

/** 一条日志有没有可展示的明细 */
export function hasDiff(changes: unknown): boolean {
  return describeChanges(changes).rows.length > 0
}

/**
 * 摘要在列表里的显示文本 —— 去掉与左侧动作徽标重复的前缀。
 *
 * 服务端写摘要时是「动作 + 对象」拼起来的（`修改 驾驶员1`、`重置密码：张三`），
 * 这样 Excel 导出与纯文本场景都自解释。但界面上左边已经有一个动作徽标，
 * 直接渲染就读成「修改　修改 驾驶员1」。
 *
 * 两条裁剪规则：
 *  1. 动作词后面跟**空格或冒号**才裁（不带分隔符的同一前缀不动）；
 *  2. 裁完若还剩「成功：」/「失败：」，再裁一层 —— `登录成功：张三` 的徽标已经是
 *     「登录」，留下「成功：张三」比完整句子更难懂。
 *
 * ⚠️ 规则 1 的分隔符判断不是多余的：`登录成功：张三` 也以「登录」开头，
 *    但后面紧跟的是「成」，不判分隔符就会裁成「成功：张三」。
 */
export function summaryForDisplay(summary: string | null, actionLabel: string): string {
  const original = (summary ?? '').trim()
  if (!original) return '—'
  if (!actionLabel || !original.startsWith(actionLabel)) return original

  const tail = original.slice(actionLabel.length)
  // 规则 1
  if (!/^[\s：:]/.test(tail)) {
    // 规则 2：不动动作词本身，只把「成功：/失败：」这层去掉
    if (/^(成功|失败)[：:]/.test(tail)) {
      const trimmed = tail.replace(/^(成功|失败)[：:]\s*/, '').trim()
      return trimmed || original
    }
    return original
  }
  const rest = tail.replace(/^[\s：:]+/, '').trim()
  return rest || original
}
