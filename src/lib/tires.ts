/**
 * 轮胎更换与寿命的**纯逻辑**（零 React、零 fetch）。
 *
 * 放这里的理由与 lib/fuel.ts、lib/stats.ts 相同：纯函数才能用
 * `esbuild --bundle --format=esm` 打包出来直接跑断言。而轮胎寿命恰恰是最
 * 容易被写成「看着对、其实漏了一个轮位」的那类逻辑 —— 屏幕上最多显示两行字，
 * 算错了完全看不出来，必须靠单测兜。
 *
 * ---------------------------------------------------------------------------
 * 口径（2026-10-14 用户拍板，详见 docs/轮胎更换与寿命方案.md）
 * ---------------------------------------------------------------------------
 * 1) **不新开表**：换胎就是 `maintenance_records` 里 `kind = '换胎'` 的一条记录
 *    （用户定的类型名就叫「换胎」，不叫「更换轮胎」）。列表 / 搜索 / 筛选 /
 *    导出 / 导入 / 附件 / 审计 / 备份 / RLS 全部沿用现成的。
 *    新增只有两列：`tire_position`（前轮 / 后轮 / 全部）与 `tire_count`（条数）。
 *
 * 2) ⭐ **「全部」是覆盖范围，不是并列的第三个轮位**。
 *    算寿命时**每个轮位各取「最近一条覆盖到它的记录」**：
 *      位置=全部 → 同时重置前轮 + 后轮两条线
 *      位置=前轮 → 只重置前轮的线
 *      位置=后轮 → 只重置后轮的线
 *    ⚠️ 偷懒写成「取最近一条换胎记录当两个轮位的起点」会**漏报后轮**：
 *      2025-11 换前轮（3.0 万 km）、2026-03 换后轮（4.2 万 km）之后，
 *      后者才是后轮的起点；只看最近一条会把后轮的已用里程算成 4.2 万。
 *
 * 3) **寿命两条互相独立的尺**，哪个先到盯哪个 —— 所以两个数都要显示：
 *      已用里程(km) = 当前里程 − 该轮位寿命起点的里程读数
 *      已用时间     = 今天 − 该轮位寿命起点的日期      → 复用 fmtElapsed() → "X年X个月"
 *    两条尺的时间边界天然不同：里程算到**最近一次读数**，时间算到**今天**。
 *    这是有意的，不是 bug。
 *
 * 4) 用户要的是**「已用」而不是「剩余」** —— 剩余要先定标准寿命值（跑多少公里 /
 *    多少年该换），用户还没给这个数，属于 v1 明确不做的事。界面文案统一叫「轮胎寿命」，
 *    正文写「已用」口径的两个数。
 *
 * 5) 算不出一律 null、界面显示「—」，**绝不退化成 0**（同 fuel.ts）：
 *    0 km 看起来像「这条轮胎今天刚换」，会让人误判。
 */
import { fmtElapsed } from './format'
import { TIRE_KIND, type TirePosition } from '../types'

/** 库里数值列 → `number | null`。与 lib/fuel.ts 里那份同源，刻意不互相 import，
 *  免得两个纯函数模块之间横生依赖；两边都只认「数字或数字字符串」。 */
function numericOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const n = typeof value === 'number' ? value : Number(String(value).trim() || NaN)
  return Number.isFinite(n) ? n : null
}

/**
 * 算寿命时的两个**真正独立**的轮位。
 *
 * 刻意与 `TIRE_POSITIONS`（下拉选项，含「全部」）分开：
 * 那个是「用户填什么」，这个是「我们要分别盯哪两条线」。
 * 混成一个数组迟早会写出「遍历含『全部』的选项」这种把两条线算重/算漏的代码。
 */
export const TIRE_AXLES = ['前轮', '后轮'] as const

export type TireAxle = (typeof TIRE_AXLES)[number]

/* ============================================================ 当前里程 */

export type OdometerSource = 'maintenance' | 'fuel'

/** 一条里程读数候选 */
export interface OdometerReading {
  km: number
  /** YYYY-MM-DD（date 列取回来就是这个形状，定长串，字典序即时间序） */
  date: string
  source: OdometerSource
}

/** 维保记录里与「里程读数」有关的那几列 */
export interface MaintenanceOdometerLike {
  vehicle_id: number | null
  odometer_km: number | null
  service_date: string | null
}

/** 加油记录里与「里程读数」有关的那几列 */
export interface FuelOdometerLike {
  vehicle_id: number | null
  odometer_km: number | null
  fuel_date: string | null
}

/** 两条候选谁更新：日期新的优先；同一天取读数大的；再平手**维保优先**（源稳定，便于断言） */
function newer(a: OdometerReading, b: OdometerReading): OdometerReading {
  if (a.date !== b.date) return a.date > b.date ? a : b
  if (a.km !== b.km) return a.km > b.km ? a : b
  return a.source === 'maintenance' ? a : b
}

/**
 * ⭐ 这辆车**现在**多少公里。
 *
 * 系统里**没有任何地方**存「当前里程」这个值 —— `vehicles.mileage_km` 在
 * 2.0 时就被刻意删掉了（口径会随每次里程录入变化，落库必然过期）。
 * 所以只能**从两条来源里推**：
 *   maintenance_records.odometer_km（保养/维修/换胎时的读数）
 *   fuel_records.odometer_km     （月度台账的期末读数）
 * 取**日期最晚**的那一条的读数。
 *
 * 为什么 2.3 之后油料成为最可靠来源：月度台账**每月必录、里程必填**，
 * 而且录入时校验「不能比上期小」；维保则是想起来才记。
 * 但两者都要看 —— 刚保养完还没到月底时，维保那边才是最晚的读数。
 *
 * 注意「最晚日期」不是「最大读数」：最大读数会被一条录错的、虚高的历史值污染，
 * 而日期是最稳的。同一天的多条才退化为取较大读数。
 */
export function latestOdometerOf(
  vehicleId: number,
  maintenance: readonly MaintenanceOdometerLike[],
  fuel: readonly FuelOdometerLike[],
): OdometerReading | null {
  let best: OdometerReading | null = null
  const consider = (km: number | null, date: string | null, source: OdometerSource) => {
    if (!date) return
    const value = numericOrNull(km)
    if (value === null) return
    const candidate: OdometerReading = { km: value, date, source }
    best = best === null ? candidate : newer(candidate, best)
  }

  for (const row of maintenance) {
    if (row.vehicle_id !== vehicleId) continue
    consider(row.odometer_km, row.service_date, 'maintenance')
  }
  for (const row of fuel) {
    if (row.vehicle_id !== vehicleId) continue
    consider(row.odometer_km, row.fuel_date, 'fuel')
  }
  return best
}

/* ============================================================ 轮位覆盖 */

/**
 * 这条换胎记录是否覆盖某个轮位。
 *
 * `'全部'` / 空 / 任何**不认识**的值都算覆盖两个轮位 ——
 * 库里没有 CHECK 约束（与 `kind`、`vehicles.site` 同一风格），
 * 遇到脏值时宁可多覆盖（顶多把寿命算短一点、早提醒），也不要静默漏掉一条线。
 */
export function coversAxle(position: string | null | undefined, axle: TireAxle): boolean {
  const value = (position ?? '').trim()
  if (value === '前轮' || value === '后轮') return value === axle
  return true
}

/** 换胎记录里与寿命有关的那几列 */
export interface TireRecordLike {
  id: number
  vehicle_id: number | null
  kind: string
  service_date: string
  odometer_km: number | null
  tire_position?: string | null
}

/** 记录形状（只要 kind / 位置 / 数量三列就能算数量） */
export interface TireCountLike {
  kind: string
  tire_position?: string | null
  tire_count?: number | null
}

/* ============================================================ 轮胎数量 */

/**
 * 轮位 → 轮胎数量（条）。用户 2026-10-14 定的规则：
 * **前轮 / 后轮 = 2 条，全部 = 4 条**。
 *
 * 为什么不让手填：救护车换胎本来就是**成对或四条一起换**，手填只会填出
 * 「位置=全部 但数量=2 条」这种自相矛盾的记录，而年检最常问的就是「换了几条」。
 * 所以表单里**自动带出并设为只读**（同「油卡号」取自车辆档案的做法）。
 *
 * ⚠️ 数量**仍然落库**（`maintenance_records.tire_count`）：导入 / 导出 / 审计 /
 * 备份都要它；将来若要放开「只换 1 条」，改这张表即可，不必动表结构。
 */
export const TIRE_COUNT_BY_POSITION: Record<TirePosition, number> = {
  全部: 4,
  前轮: 2,
  后轮: 2,
}

/**
 * 由轮位推出轮胎数量。
 *
 * 认不出的值（空 / 历史脏值）按「全部」处理 —— 与 `coversAxle` 的兜底口径一致
 * （那边也把未知值当成覆盖两个轮位），两处口径不能一个当「全部」一个当别的。
 */
export function tireCountForPosition(position: string | null | undefined): number {
  const value = (position ?? '').trim()
  return TIRE_COUNT_BY_POSITION[value as TirePosition] ?? TIRE_COUNT_BY_POSITION['全部']
}

/**
 * 一条记录上的轮胎数量，供**列表显示与导出**共用。
 *
 * 口径：**以位置派生值为准** —— 库里存了就用存的，没存（2.4 之前录的、或导入时留空）
 * 就按位置补上。这样列表、导出、表单三处永远是同一个数（导出遵循项目里
 * 「所见即所得」的约定），不会出现「一条『全部』的换胎记录显示成没有条数」。
 * 非换胎记录返回 null（不显示、导出留空单元格）。
 */
export function tireCountOf(row: TireCountLike): number | null {
  if (row.kind !== TIRE_KIND) return null
  const stored = numericOrNull(row.tire_count)
  return stored ?? tireCountForPosition(row.tire_position)
}

/** 单个轮位的寿命 */
export interface TireWear {
  axle: TireAxle
  /** 寿命起点的那条换胎记录 */
  recordId: number
  startDate: string
  /** 起点记录里的里程读数；缺了就算不出已用里程 */
  startOdometer: number | null
  /** 起点记录写的轮位（前轮 / 后轮 / 全部）—— 「全部」说明它同时重置了两个轮位 */
  coveredBy: string
  /** 全车最新里程读数（跨维保与油料） */
  currentOdometer: number | null
  currentDate: string | null
  /** 已用里程(km)；缺起点里程 / 缺当前里程 / 里程倒退 → null */
  usedKm: number | null
  /** 已用时间（X年X个月）；起点日期异常 → '—' */
  usedTime: string
}

/** 一辆车的轮胎状态。没有换胎记录的车辆**不会**出现在结果里（由页面显示「暂无记录」）。 */
export interface TireState {
  vehicleId: number
  front: TireWear | null
  rear: TireWear | null
}

/**
 * 按车辆算出两个轮位的寿命。
 *
 * 只处理 `kind = '换胎'` 且挂了车辆的记录；其余类型（保养/维修/年检/事故）
 * 完全不影响轮胎寿命 —— 换胎之外的进厂不会让橡胶变新。
 *
 * 起点选择：该轮位的候选记录里按 `service_date` 倒序、同日按 `id` 倒序取第一条
 * （与列表排序一致，不依赖查询返回顺序）。
 */
export function tireStateByVehicle(
  maintenance: readonly TireRecordLike[],
  fuel: readonly FuelOdometerLike[],
): Map<number, TireState> {
  // 车 → 换胎记录
  const tiresOf = new Map<number, TireRecordLike[]>()
  for (const row of maintenance) {
    if (row.kind !== TIRE_KIND || row.vehicle_id === null) continue
    const list = tiresOf.get(row.vehicle_id)
    if (list) list.push(row)
    else tiresOf.set(row.vehicle_id, [row])
  }

  const out = new Map<number, TireState>()
  for (const [vehicleId, list] of tiresOf) {
    list.sort((a, b) =>
      a.service_date === b.service_date ? b.id - a.id : a.service_date < b.service_date ? 1 : -1,
    )
    const current = latestOdometerOf(vehicleId, maintenance, fuel)
    out.set(vehicleId, {
      vehicleId,
      front: wearOf(list, '前轮', current),
      rear: wearOf(list, '后轮', current),
    })
  }
  return out
}

function wearOf(
  sortedTires: readonly TireRecordLike[],
  axle: TireAxle,
  current: OdometerReading | null,
): TireWear | null {
  const start = sortedTires.find((row) => coversAxle(row.tire_position, axle))
  if (!start) return null
  const startOdometer = numericOrNull(start.odometer_km)
  const currentOdometer = current ? current.km : null
  const usedKm =
    startOdometer === null || currentOdometer === null || currentOdometer < startOdometer
      ? null
      : currentOdometer - startOdometer
  return {
    axle,
    recordId: start.id,
    startDate: start.service_date,
    startOdometer,
    coveredBy: (start.tire_position ?? '').trim() || '全部',
    currentOdometer,
    currentDate: current ? current.date : null,
    usedKm,
    usedTime: fmtElapsed(start.service_date),
  }
}

/* ============================================================ 显示格式 */

/**
 * 里程显示：`30,000 km`。
 *
 * 用户 2026-10-14 拍板「按 30000 km 格式」—— 明确**不要**方案里那版
 * 「3.0万 km」。千分位沿用全站 `fmtNumber` 的口径（同一张卡片上的
 * 「保养里程」也是 `30,000 km`），免得两种写法并排出现像 bug。
 */
export function fmtTireKm(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${Math.round(value).toLocaleString('zh-CN')} km`
}

/** 单个轮位的正文：`30,000 km · 1年7个月`；算不出里程时退化成一串「— · 时间」 */
export function fmtTireWear(wear: TireWear): string {
  return `${fmtTireKm(wear.usedKm)} · ${wear.usedTime}`
}

/**
 * 仪表盘「轮胎寿命」那一行的正文（不含「轮胎寿命」四个字）。
 *
 * 返回 null 表示这辆车**一条换胎记录都没有**，由调用方决定显示「暂无记录」
 * —— 这里不直接返回「暂无记录」是为了让「有没有数据」这件事在调用方是显式的。
 * 顺序按前轮 → 后轮（与下拉选项里用户列举的顺序一致）。
 */
export function fmtTireLife(state: TireState | null | undefined): string | null {
  if (!state) return null
  const parts: string[] = []
  if (state.front) parts.push(`${state.front.axle} ${fmtTireWear(state.front)}`)
  if (state.rear) parts.push(`${state.rear.axle} ${fmtTireWear(state.rear)}`)
  return parts.length > 0 ? parts.join(' ｜ ') : null
}

/**
 * 维保列表里的「轮胎」单元格：`全部 · 4 条`。
 *
 * 把位置和条数并成一列 —— 表格已经有 10 列，再拆两列在手机上会把内容挤没。
 * 条数走 `tireCountOf`（缺了就按位置补），所以**换胎行永远带上条数**；
 * 非换胎行返回 `—`（不显示空字符串，免得看起来像加载失败）。
 */
export function fmtTireCell(row: TireCountLike): string {
  if (row.kind !== TIRE_KIND) return '—'
  const position = (row.tire_position ?? '').trim() || '全部'
  const count = tireCountOf(row)
  return count === null ? position : `${position} · ${count.toLocaleString('zh-CN')} 条`
}
