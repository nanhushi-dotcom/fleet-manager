/** 时间/数字格式化：全部按本地时区展示，避免 UTC 串时区 */

const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * 今天的**本地**日期（YYYY-MM-DD）。
 *
 * ⚠️ 不能用 `toISOString().slice(0, 10)` —— 那是 UTC 日期，在东八区 0:00–8:00 之间
 * 会给出「昨天」，于是表单默认日期、默认统计区间都会整体差一天。
 * 本文件所有格式化的口径都是本地时区，这里必须跟着一致。
 */
export function todayISO(): string {
  const now = new Date()
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

/** 某年某月的天数。`new Date(y, m, 0)` 的第 0 天就是上个月的最后一天 */
function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

/**
 * N 个月前的今天（YYYY-MM-DD），用于「最近一年」这类默认区间。
 *
 * 与 fmtElapsed 同理，**手动做年月运算**：`YYYY-MM-DD` 交给 `new Date()` 会按 UTC
 * 解析，负时区下整体前移一天。目标月天数不足时钳到月末（3-31 往前 1 个月 → 2-28/29），
 * 而不是溢出成 3-03。
 */
export function monthsAgoISO(months: number, from = todayISO()): string {
  const parts = from.slice(0, 10).split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) return from
  const [year, month, day] = parts
  const total = year * 12 + (month - 1) - months
  const y = Math.floor(total / 12)
  const m = (((total % 12) + 12) % 12) + 1
  return `${y}-${pad2(m)}-${pad2(Math.min(day, daysInMonth(y, m)))}`
}

export function fmtDate(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function fmtDateTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${fmtDate(value)} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function fmtMoney(value: number | null): string {
  const n = Number(value ?? 0)
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function fmtNumber(value: number | null, digits = 0): string {
  const n = Number(value ?? 0)
  return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** 输入框里的空字符串统一转成 null，避免用 "" 污染数值/日期列 */
export function textOrNull(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

export function numberOrNull(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

/**
 * 解析 PostgREST 的 `Content-Range` 响应头，取出**筛选后**的总条数。
 *
 * 头的形状是「起-末/总数」：有数据是 0-4/57，空结果的分母是 0，
 * 被 `PGRST_DB_MAX_ROWS` 截断时总数那一格是星号。
 * 解析不出（头缺失、形状不对、总数是星号）一律返回 null ——
 * 调用方要能优雅回退，**绝不能显示成 0**（0 会让人以为日志被清了）。
 */
export function parseContentRange(value: string | null | undefined): number | null {
  if (!value) return null
  const total = value.split('/')[1]
  if (total === undefined) return null
  const n = Number.parseInt(total, 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** 距离今天还有多少天；已过期返回负数 */
export function daysUntil(value: string | null): number | null {
  if (!value) return null
  const target = new Date(value)
  if (Number.isNaN(target.getTime())) return null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  target.setHours(0, 0, 0, 0)
  return Math.round((target.getTime() - today.getTime()) / 86400000)
}

/**
 * 从某个日期到今天，已经过去多少个**已满整月**，格式固定为「X年X个月」（整年也写 `6年0个月`）。
 *
 * 车龄、年龄、入职时长三者算法完全一样，只是叫法不同，所以只留这一份实现，
 * 各处按语义取用（车辆管理叫 `fmtTenure`，驾驶员页的年龄与工龄直接用它）。
 *
 * 手动拆字符串而不是 new Date(dateString)：date 列返回的是 `YYYY-MM-DD`，
 * 交给 Date 会按 UTC 解析，在负时区会整体前移一天，年/月都会算错。
 * 当月同日尚未到达时不算满一个月（例如 1-15 购于 10-10 看，是 8 个月不是 9 个月）。
 * 日期缺失或非法返回 `—`；未来的日期按 0 年 0 个月处理，不出现负数。
 */
export function fmtElapsed(fromDate: string | null): string {
  if (!fromDate) return '—'
  const parts = fromDate.slice(0, 10).split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) return '—'
  const [year, month, day] = parts

  const now = new Date()
  let months = (now.getFullYear() - year) * 12 + (now.getMonth() + 1 - month)
  if (now.getDate() < day) months -= 1
  if (months < 0) months = 0

  return `${Math.floor(months / 12)}年${months % 12}个月`
}

/** 车龄 —— `fmtElapsed` 的别名，保留旧名以免改动车辆管理与仪表盘的引用 */
export const fmtTenure = fmtElapsed

/**
 * 出生年月：库里固定存当月 1 号（date 列），界面只展示到月，形如「1980年5月」。
 *
 * 与 fmtTenure 同理，**手动拆字符串**：date 列返回 `YYYY-MM-DD`，
 * 交给 new Date() 会按 UTC 解析，负时区下整体前移一天，月份都可能跟着错。
 * 年份补零显示没有意义，所以数字化后再拼，`05` 会写成「5月」。
 */
export function fmtYearMonth(value: string | null): string {
  if (!value) return '—'
  const parts = /^(\d{4})-(\d{2})/.exec(value)
  if (!parts) return value
  return `${Number(parts[1])}年${Number(parts[2])}月`
}

/**
 * `<input type="month">` 的 `YYYY-MM` → 库里的 `YYYY-MM-01`。
 * 月份限定 01–12，浏览器理论上不会给别的值，但导入/粘贴路径可能给，挡在入库前。
 * 格式不合法返回 null，由调用方决定当成空值还是报错。
 */
export function monthToDate(value: string): string | null {
  const trimmed = value.trim()
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(trimmed) ? `${trimmed}-01` : null
}

/** 库里的 `YYYY-MM-01` → `<input type="month">` 的 `YYYY-MM`（编辑时回填用） */
export function dateToMonth(value: string | null): string {
  if (!value) return ''
  const parts = /^(\d{4})-(\d{2})/.exec(value)
  return parts ? `${parts[1]}-${parts[2]}` : ''
}
