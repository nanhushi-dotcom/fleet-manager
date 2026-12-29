/**
 * 操作日志（审计日志）面板 —— 仅自建部署 / 仅管理员。
 *
 * 数据来自 `audit_logs`，由**数据库触发器**写入（不是前端上报），所以这里只读：
 * 即使把前端全改了，日志照样在。authenticated 对该表只有 SELECT 权限，
 * 管理员在 SQL 里也删不掉（要动只能走 service_role 的定时清理）。
 *
 * 分页是**页码式**（每页 `AUDIT_PAGE_SIZE` 条，当前 5），不是「加载更多」：
 * 日志按时间倒序看，页码能明确回答「我在第几页、看的是哪一段」。
 * PostgREST 的 range 偏移分页天然就是这个形状，翻页只是换个 offset。
 *
 * 总条数走 PostgREST 的 `count=exact`（请求带 `Prefer` 头，从响应头 `Content-Range`
 * 的分母拿**筛选后**的总数，解析在 `lib/format.ts` 的 `parseContentRange`）：
 * 每次翻页多做一个 `COUNT(*)`，管理员专用、每页仅 5 条的日志表完全无感。
 * 「有没有下一页」仍然由多取一条来判断（见 `api/audit.ts`）—— 万一哪天后端
 * 不给总数了，翻页不受影响，页脚自动回退成只显示已显示区间。
 */

import { useEffect, useState } from 'react'
import {
  AUDIT_PAGE_SIZE,
  exportAuditLogs,
  listAuditLogs,
  type AuditEntry,
  type AuditFilter,
} from '../api/audit'
import { describeChanges, hasDiff, summaryForDisplay } from '../lib/audit'
import { fmtDateTime } from '../lib/format'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import { AUDIT_ACTION_LABEL, AUDIT_TABLE_LABEL, auditActionTone } from '../types'
import { EmptyState, useToast } from './ui'

/** 导出上限：PostgREST 的服务端硬限制（PGRST_DB_MAX_ROWS），写更大也没用 */
const EXPORT_LIMIT = 2000

const EMPTY_DRAFT = { keyword: '', table: '', action: '', from: '', to: '' }
type Draft = typeof EMPTY_DRAFT

/** 把界面上的草稿收成查询条件：空串一律不传，否则会变成 `eq('', …)` 查不到东西 */
function toFilter(draft: Draft): AuditFilter {
  const filter: AuditFilter = {}
  const keyword = draft.keyword.trim()
  if (keyword) filter.keyword = keyword
  if (draft.table) filter.table = draft.table
  if (draft.action) filter.action = draft.action
  if (draft.from) filter.from = draft.from
  if (draft.to) filter.to = draft.to
  return filter
}

/** 变更明细 → 单行文本，给 Excel 导出用 */
function diffToText(entry: AuditEntry): string {
  const { mode, rows } = describeChanges(entry.changes)
  return rows
    .map((row) => {
      if (mode === 'insert') return `${row.label}：${row.after ?? '（空）'}`
      if (mode === 'delete') return `${row.label}：${row.before ?? '（空）'}`
      return `${row.label}：${row.before ?? '（空）'} → ${row.after ?? '（空）'}`
    })
    .join('；')
}

export function AuditLogPanel() {
  const toast = useToast()

  // draft 是输入框里的内容，applied 是真正拿去查的条件 ——
  // 分开之后，打字不会每敲一个字就打一次接口
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [applied, setApplied] = useState<AuditFilter>({})

  const [rows, setRows] = useState<AuditEntry[]>([])
  const [hasMore, setHasMore] = useState(false)
  /** 筛选后的总条数；后端没给就是 null（页脚回退成只显示区间） */
  const [total, setTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  /** 当前页码，从 1 开始 */
  const [page, setPage] = useState(1)
  /** 展开了明细的那一条 */
  const [openId, setOpenId] = useState<number | null>(null)

  // 条件或页码一变就重拉。alive 标志防止快速翻页时旧请求把新结果覆盖掉
  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void (async () => {
      try {
        const offset = (page - 1) * AUDIT_PAGE_SIZE
        const result = await listAuditLogs(applied, offset)
        if (!alive) return
        // 翻到了空页（页码超出实际页数）—— 退回第 1 页，别让用户对着一片空白猜。
        // 这里刻意不 setRows（保留旧数据），避免中间闪一下空列表。
        if (result.rows.length === 0 && page > 1) {
          setPage(1)
          return
        }
        setRows(result.rows)
        setHasMore(result.hasMore)
        setTotal(result.total)
        setOpenId(null)
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : '日志加载失败')
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [applied, page])

  const runExport = async () => {
    setExporting(true)
    try {
      const all = await exportAuditLogs(applied)
      if (!all.length) {
        toast.push('当前条件下没有日志可导出', 'error')
        return
      }
      downloadXlsx(`操作日志_${fileStamp()}.xlsx`, {
        sheetName: '操作日志',
        columns: [
          { header: '时间', width: 20, value: (row: AuditEntry) => fmtDateTime(row.created_at) },
          { header: '动作', width: 10, value: (row: AuditEntry) => AUDIT_ACTION_LABEL[row.action] ?? row.action },
          {
            header: '对象',
            width: 12,
            value: (row: AuditEntry) =>
              row.table_name ? (AUDIT_TABLE_LABEL[row.table_name] ?? row.table_name) : '账号',
          },
          { header: '摘要', width: 34, value: (row: AuditEntry) => row.summary ?? '' },
          { header: '操作人', width: 12, value: (row: AuditEntry) => row.actor_name ?? '系统' },
          { header: '变更明细', width: 60, value: diffToText },
          { header: '来源 IP', width: 16, value: (row: AuditEntry) => row.ip ?? '' },
        ],
        rows: all,
        notes: [
          '本表由系统自动导出，记录每一次数据的增删改与账号操作，不可修改。',
          '「变更明细」里，新增只列新值、删除只列原值、修改写成「原值 → 新值」。',
          `单次导出上限 ${EXPORT_LIMIT} 条；超出请缩小时间范围分几次导出。`,
        ],
      })
      toast.push(`已导出 ${all.length} 条日志`, 'ok')
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '导出失败，请稍后重试', 'error')
    } finally {
      setExporting(false)
    }
  }

  // ⚠️ 改条件时必须同时把页码拨回第 1 页：否则在第 3 页筛出只剩 2 条，
  //    会拿到一个空列表，看起来像「按这个条件查不到记录」。
  const submit = () => {
    setPage(1)
    setApplied(toFilter(draft))
  }
  const reset = () => {
    setDraft(EMPTY_DRAFT)
    setPage(1)
    setApplied({})
  }

  /**
   * 页脚显示的区间。日志按时间倒序排，所以这里说的是「第 N 条」——
   * 不是记录自己的 id（那个和排序无关）。
   */
  const firstIndex = (page - 1) * AUDIT_PAGE_SIZE + 1
  const lastIndex = (page - 1) * AUDIT_PAGE_SIZE + rows.length

  return (
    <div className="card">
      <div className="card-head">
        <h3>操作日志</h3>
        <span className="cell-sub">谁在什么时候改了什么，全部留痕且不可修改</span>
      </div>

      <div className="card-body">
        <div className="notice info" style={{ marginTop: 0 }}>
          日志由<strong>数据库触发器</strong>自动记录，不经过前端，所以既漏不掉也改不了。
          业务数据的每一次新增、修改、删除，以及登录、改密、建号、改角色都会入账。
        </div>

        <div className="audit-filter" style={{ marginTop: 14 }}>
          <input
            className="input"
            value={draft.keyword}
            onChange={(event) => setDraft({ ...draft, keyword: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit()
            }}
            placeholder="搜摘要或操作人"
          />
          <select
            className="select"
            value={draft.table}
            onChange={(event) => setDraft({ ...draft, table: event.target.value })}
          >
            <option value="">全部对象</option>
            {Object.entries(AUDIT_TABLE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select
            className="select"
            value={draft.action}
            onChange={(event) => setDraft({ ...draft, action: event.target.value })}
          >
            <option value="">全部动作</option>
            {Object.entries(AUDIT_ACTION_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <input
            className="input date-field"
            type="date"
            value={draft.from}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
            title="起始日期（含）"
          />
          <input
            className="input date-field"
            type="date"
            value={draft.to}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
            title="结束日期（含）"
          />
          <button className="btn" type="button" onClick={submit}>
            查询
          </button>
          <button className="btn ghost" type="button" onClick={reset}>
            重置
          </button>
        </div>

        {error ? <div className="notice error">{error}</div> : null}

        {rows.length === 0 ? (
          loading ? (
            <div className="cell-sub">正在加载日志…</div>
          ) : (
            <EmptyState text="没有符合条件的日志" />
          )
        ) : (
          <div className={`audit-list${loading ? ' is-loading' : ''}`}>
            {rows.map((row) => {
              const open = openId === row.id
              const diff = describeChanges(row.changes)
              const showable = hasDiff(row.changes)
              const actionLabel = AUDIT_ACTION_LABEL[row.action] ?? row.action
              return (
                <div className={`audit-item${open ? ' wide' : ''}`} key={row.id}>
                  <div className="when">{fmtDateTime(row.created_at)}</div>
                  <div className="body">
                    <div className="sum">
                      <span className={`badge ${auditActionTone(row.action)}`}>{actionLabel}</span>{' '}
                      {/* 摘要里本来就带动作前缀（给 Excel 与纯文本用），
                          这里去掉，免得和左边徽标一起读成「修改　修改 驾驶员1」 */}
                      {summaryForDisplay(row.summary, actionLabel)}
                    </div>
                    <div className="who">
                      {row.actor_name ?? '系统'}
                      {' · '}
                      {row.table_name ? (AUDIT_TABLE_LABEL[row.table_name] ?? row.table_name) : '账号'}
                      {row.ip ? ` · ${row.ip}` : ''}
                    </div>

                    {open ? (
                      diff.rows.length === 0 ? (
                        <div className="cell-sub" style={{ marginTop: 6 }}>
                          这条没有可展示的字段明细。
                        </div>
                      ) : (
                        <div className="audit-diff">
                          {diff.rows.map((item) => (
                            <div className="audit-diff-row" key={item.key}>
                              <span className="k">{item.label}</span>
                              {/* 三种形状分开渲染：新增只给新值，删除只给原值，
                                  修改才写成「原值 → 新值」。统一成箭头会让新增显示成
                                  「（空）→ x」，读起来像在暗示原来有个空值 */}
                              {diff.mode === 'insert' ? (
                                <span className="after">{item.after ?? '（空）'}</span>
                              ) : diff.mode === 'delete' ? (
                                <span className="before">{item.before ?? '（空）'}</span>
                              ) : (
                                <>
                                  <span className={item.before === null ? 'arrow' : 'before'}>
                                    {item.before ?? '（空）'}
                                  </span>
                                  <span className="arrow">→</span>
                                  <span className={item.after === null ? 'arrow' : 'after'}>
                                    {item.after ?? '（空）'}
                                  </span>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                      )
                    ) : null}
                  </div>

                  <div className="tail">
                    {showable ? (
                      <button
                        className="btn ghost sm"
                        type="button"
                        onClick={() => setOpenId(open ? null : row.id)}
                      >
                        {open ? '收起' : '明细'}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {rows.length > 0 ? (
          <div className="audit-more">
            <button
              className="btn ghost"
              type="button"
              disabled={loading || page <= 1}
              onClick={() => setPage(page - 1)}
            >
              上一页
            </button>
            <span className="cell-sub">
              {loading
                ? `第 ${page} 页加载中…`
                : total !== null
                  ? `共 ${total} 条 · 第 ${firstIndex}–${lastIndex} 条 · 第 ${page}/${Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE))} 页`
                  : `第 ${firstIndex}–${lastIndex} 条 · 第 ${page} 页`}
            </span>
            <button
              className="btn ghost"
              type="button"
              disabled={loading || !hasMore}
              onClick={() => setPage(page + 1)}
            >
              下一页
            </button>
          </div>
        ) : null}

        <div className="backup-actions">
          <button className="btn" type="button" disabled={exporting} onClick={() => void runExport()}>
            {exporting ? '正在导出…' : '导出筛选结果（Excel）'}
          </button>
          <span className="cell-sub">
            一次最多 {EXPORT_LIMIT} 条，超过请缩小时间范围分次导。日志保留 12 个月，
            更早的由服务端定时任务清理。
          </span>
        </div>
      </div>
    </div>
  )
}
