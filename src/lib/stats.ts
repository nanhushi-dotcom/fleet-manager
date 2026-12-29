/**
 * 统计聚合。
 *
 * 全部是**纯函数**：不依赖 React、不碰任何 io，只做「同一份数据换个角度看」。
 * 放在 `lib/` 而不是页面里，是为了能用 esbuild 打包出来直接跑用例 ——
 * 留在 React 页面里的函数测不了，只能靠肉眼（见项目约定第 8 条）。
 *
 * 金额一律用 `Number(x ?? 0)` 归一：`numeric` 列经云 SDK 取回来是**字符串**
 * （如 `"1200"`），直接相加会变成字符串拼接。这个坑在导出模块里踩过一次。
 *
 * ⚠️ **本文件不 import 任何业务类型**（2.2 二期泛型化）：月度聚合这几个函数
 * 只认「一行里怎么取日期、怎么取金额」，所以维保（`service_date` / `cost`）与
 * 油料（`fuel_date` / `amount`）能共用同一套代码。调用方把访问器传进来即可。
 */

export interface MoneyBucket {
  /** 分组键（月份 / 站点 / 车牌 / 类型…） */
  key: string
  cost: number
  count: number
}

/**
 * 把 `YYYY-MM` 或 `YYYY-MM-DD` 折成「年 × 12 + 月」的序号，非法输入返回 null。
 *
 * 全程手动拆字符串，不走 `Date`：`YYYY-MM-DD` 交给 `new Date()` 会按 UTC 解析，
 * 负时区下整体前移一天，月初就会算成上个月。
 */
function monthIndex(value: string): number | null {
  const parts = value.slice(0, 10).split('-')
  const year = Number(parts[0])
  const month = Number(parts[1])
  if (!Number.isInteger(year) || !Number.isInteger(month)) return null
  if (month < 1 || month > 12) return null
  return year * 12 + (month - 1)
}

/** 序号 → `YYYY-MM`（`monthIndex` 的逆运算） */
function monthKeyOf(index: number): string {
  const year = Math.floor(index / 12)
  const month = (((index % 12) + 12) % 12) + 1
  return `${year}-${String(month).padStart(2, '0')}`
}

/**
 * 生成最近 `count` 个月的 `YYYY-MM` 键，**升序**（最后一格是当月）。
 */
export function recentMonthKeys(count: number, today: string): string[] {
  const end = monthIndex(today)
  if (end === null || count <= 0) return []
  const keys: string[] = []
  for (let i = count - 1; i >= 0; i -= 1) keys.push(monthKeyOf(end - i))
  return keys
}

/**
 * 生成 `[from, to]` 之间的全部月份键（**含首尾**，升序）。
 *
 * 入参可以是 `YYYY-MM`，也可以是日期输入框给的 `YYYY-MM-DD`（只取年月）。
 * 「自定义区间」与「全部年份」都走这里，好处是**中间没有记录的月份也会补上** ——
 * 趋势图上「那个月没花钱」应该是根 0 高度的柱子，而不是被整格跳过。
 * 任一参数非法、或 `from` 晚于 `to` 时返回空数组（调用方据此判为区间未就绪）。
 */
export function monthKeysBetween(from: string, to: string): string[] {
  const start = monthIndex(from)
  const end = monthIndex(to)
  if (start === null || end === null || start > end) return []
  const keys: string[] = []
  for (let i = start; i <= end; i += 1) keys.push(monthKeyOf(i))
  return keys
}

/**
 * 只保留**最后** `max` 个月份键；不足 `max` 时原样返回。
 *
 * 趋势图最多画这么多根柱子。注意：**截断只影响图**，不该影响聚合 ——
 * 调用方要拿完整的月份序列去筛选与求和，只把这里的结果交给趋势图，
 * 否则「全部年份」的合计会悄悄漏掉更早的账。
 */
export function clampMonthKeysTail(keys: string[], max: number): string[] {
  return keys.length > max ? keys.slice(keys.length - max) : keys
}

/** 记录里实际出现过的月份（升序）。用于「全部年份」这种不预设区间的口径 */
export function monthKeysOf<T>(records: T[], dateOf: (row: T) => string | null | undefined): string[] {
  const set = new Set<string>()
  for (const row of records) {
    const key = (dateOf(row) ?? '').slice(0, 7)
    if (key.length === 7) set.add(key)
  }
  return [...set].sort()
}

/**
 * 把记录裁到给定月份序列内（闭区间，按 `YYYY-MM` 比较）。
 *
 * 传入空数组表示不裁。判断走字符串比较：`YYYY-MM` 是定长串，字典序即时间序。
 */
export function filterByMonthKeys<T>(rows: T[], monthKeys: string[], dateOf: (row: T) => string): T[] {
  if (monthKeys.length === 0) return rows
  const from = monthKeys[0]
  const to = monthKeys[monthKeys.length - 1]
  return rows.filter((row) => {
    const key = dateOf(row).slice(0, 7)
    return key >= from && key <= to
  })
}

/**
 * 按月汇总费用。
 *
 * 给定的每个月份都会出现在结果里，没有记录的补 0 —— 趋势图的柱子不能凭空断掉，
 * 否则「那个月没花钱」会被误读成「那个月没数据」。
 *
 * `dateOf` / `costOf` 是**访问器**：维保传 `service_date` / `cost`，
 * 油料传 `fuel_date` / `fuelAmountOf` —— 后者兼作「金额缺省按 0 计」的统一入口
 * （`fuelAmountOf` 内部就是 `amount ?? 0`）。
 *
 * ⚠️ 2026-10-16 修正旧注释：这里原本写着「金额缺省时要用升数×单价兜底」，
 *    但 **2.3 起 `fuel_records` 已经没有单价列**（迁移 `011_fuel_drop_cols.sql` 删掉了），
 *    「升数 × 单价」物理上算不出来，实现也就是 `amount ?? 0`。旧说法会让人
 *    以为这里是漏算，进而去「修」出一个更错的版本。
 */
export function monthlyCostSeries<T>(
  records: T[],
  monthKeys: string[],
  dateOf: (row: T) => string | null | undefined,
  costOf: (row: T) => number | null,
): MoneyBucket[] {
  const index = new Map<string, MoneyBucket>()
  for (const key of monthKeys) index.set(key, { key, cost: 0, count: 0 })

  for (const row of records) {
    const bucket = index.get((dateOf(row) ?? '').slice(0, 7))
    // 区间外的记录直接跳过：调用方传进来的月份序列就是「要看的范围」
    if (!bucket) continue
    bucket.cost += Number(costOf(row) ?? 0)
    bucket.count += 1
  }

  return monthKeys.map((key) => index.get(key) as MoneyBucket)
}

/**
 * 按任意维度汇总。
 *
 * `keyOf` 返回空串表示「没填这一项」，统一归到「未填写」，
 * 免得出现一个空标题的分组。排序：金额降序 → 次数降序 → 名称，保证结果稳定。
 */
export function costByKey<T>(
  rows: T[],
  keyOf: (row: T) => string | null | undefined,
  costOf: (row: T) => number | null,
): MoneyBucket[] {
  const index = new Map<string, MoneyBucket>()
  for (const row of rows) {
    const key = (keyOf(row) ?? '').trim() || '未填写'
    const bucket = index.get(key) ?? { key, cost: 0, count: 0 }
    bucket.cost += Number(costOf(row) ?? 0)
    bucket.count += 1
    index.set(key, bucket)
  }
  return [...index.values()].sort(
    (a, b) => b.cost - a.cost || b.count - a.count || a.key.localeCompare(b.key),
  )
}

/** 求和，顺带把「字符串形式的数字」归一 —— 见文件头注释 */
export function sumBy<T>(rows: T[], valueOf: (row: T) => number | null): number {
  return rows.reduce((sum, row) => sum + Number(valueOf(row) ?? 0), 0)
}

/**
 * 分组的最大金额，用于把条形宽度换算成百分比。
 * 全为 0（或没有分组）时返回 0，调用方据此避免除零。
 */
export function maxCost(buckets: MoneyBucket[]): number {
  return buckets.reduce((max, bucket) => (bucket.cost > max ? bucket.cost : max), 0)
}

/** 金额占最大值的百分比，用于条形的宽度；`max` 为 0 时统一给 0 */
export function costPercent(cost: number, max: number): number {
  if (max <= 0) return 0
  const pct = (cost / max) * 100
  // 有一点点金额就至少给 2%，否则「有记录但很便宜」的分组看起来像空的
  return cost > 0 ? Math.max(2, Math.round(pct * 10) / 10) : 0
}
