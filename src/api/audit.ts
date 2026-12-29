/**
 * 审计日志查询（仅管理员可见）。
 *
 * ⚠️ 这张表**只增不改**：authenticated 只有 SELECT 权限（建表时 REVOKE ALL 再 GRANT SELECT），
 *    所以这里只有查询，没有 update / delete —— 不是没写，是写不了。
 *    日志的写入只有两条路：业务表上的 DEFINER 触发器，以及 fleet-auth 的 service_role。
 *
 * 权限不做前端判断，交给数据库的 audit_logs_admin_read 策略去拒（非管理员查到 0 行）。
 * 界面上「系统管理」入口由 isAdmin 控制，那是体验层，不是安全层。
 */

import { db, fail, type Builder } from './db'

export interface AuditEntry {
  id: number
  actor_id: string | null
  actor_name: string | null
  action: string
  table_name: string | null
  record_id: number | null
  summary: string | null
  /** 只存变更字段的 diff：{ 字段: { before, after } }（DELETE 只有 before，INSERT 只有 after） */
  changes: Record<string, { before?: unknown; after?: unknown }> | null
  ip: string | null
  created_at: string
}

export interface AuditFilter {
  /** 关键字：同时匹配操作人姓名与摘要 */
  keyword?: string
  /** 业务表名；空表示不限 */
  table?: string
  /** 动作 token（insert / update / login …）；空表示不限 */
  action?: string
  /** 起始日期（含），YYYY-MM-DD */
  from?: string
  /** 结束日期（含），YYYY-MM-DD */
  to?: string
}

/**
 * 一页多少条。
 *
 * 定成 5 是刻意的：日志条目里可能挂着整行快照的 `changes`（大 JSON），
 * 手机上按页拉比一次性铺开更省流量，翻页也更容易对上「刚才看的是哪几条」。
 * 另外 PostgREST 侧用「多取一条」判断有没有下一页，5 条的开销可以忽略。
 */
export const AUDIT_PAGE_SIZE = 5

export interface AuditPage {
  rows: AuditEntry[]
  hasMore: boolean
  /**
   * 筛选后的总条数（页脚「共 N 条」用）。
   * 后端没给（理论上不该发生，万一 `Content-Range` 没透传回来）就是 null，
   * 页脚要回退成只显示区间 —— **绝不能当成 0 显示**。
   */
  total: number | null
}

/**
 * 把筛选条件绑到查询上。列表与导出共用，避免两处口径写歪。
 */
function applyFilter(query: Builder, filter: AuditFilter): Builder {
  let q = query
  if (filter.table) q = q.eq('table_name', filter.table)
  if (filter.action) q = q.eq('action', filter.action)
  // 日期只给到天，所以两头都补上时分秒 —— 否则「截止到今天」会把今天整天漏掉
  if (filter.from) q = q.gte('created_at', `${filter.from}T00:00:00`)
  if (filter.to) q = q.lte('created_at', `${filter.to}T23:59:59.999`)
  if (filter.keyword) {
    // PostgREST 的 or 语法：条件用逗号分隔（取 OR），ilike 用 * 当通配符。
    // ⚠️ 值必须 encodeURIComponent：姓名是中文，裸中文进 URL 会被 fetch 拒掉。
    // ⚠️ 先把 (),* 换成空格 —— 它们在这段语法里是分隔符，用户输入里出现会拆坏表达式。
    const safe = filter.keyword.replace(/[(),*]/g, ' ').trim()
    if (safe) {
      const encoded = encodeURIComponent(safe)
      q = q.or(`actor_name.ilike.*${encoded}*,summary.ilike.*${encoded}*`)
    }
  }
  return q
}

export async function listAuditLogs(filter: AuditFilter, offset: number): Promise<AuditPage> {
  // count=exact 让 PostgREST 在响应头 Content-Range 里带上**筛选后**的总数，
  // 与 range() 组合时拿到的就是全量总数而不是本页行数 —— 正好用来显示「共 N 条」。
  const base = db
    .from('audit_logs')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false })
  // 多取一条来判断还有没有下一页 —— 比 count 拿到的总数更省一次回退逻辑：
  // 万一后端哪天不给总数了，翻页照样能用（见 AuditPage.total 的注释）
  const { data, error, count } = await applyFilter(base, filter).range(offset, offset + AUDIT_PAGE_SIZE)
  if (error) fail(error)
  const all = (data ?? []) as unknown as AuditEntry[]
  return {
    rows: all.slice(0, AUDIT_PAGE_SIZE),
    hasMore: all.length > AUDIT_PAGE_SIZE,
    total: typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : null,
  }
}

/**
 * 导出用：按同一套筛选条件多拉一些。
 *
 * 上限 2000 是 PostgREST 的服务端硬限制（PGRST_DB_MAX_ROWS=2000），写得再大也不会多给。
 * 真要导更多，就缩小时间范围分几次导 —— 而不是指望一次拉全。
 */
export async function exportAuditLogs(filter: AuditFilter): Promise<AuditEntry[]> {
  const base = db.from('audit_logs').select('*').order('created_at', { ascending: false })
  const { data, error } = await applyFilter(base, filter).range(0, 1999)
  if (error) fail(error)
  return (data ?? []) as unknown as AuditEntry[]
}
