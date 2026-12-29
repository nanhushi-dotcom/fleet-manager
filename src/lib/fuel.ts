/**
 * 油料模块的**纯逻辑**（零 React、零 fetch）。
 *
 * 放这里的理由与 lib/format.ts、lib/stats.ts 相同：纯函数才能用
 * `esbuild --bundle --format=esm` 打包出来直接跑断言。留在页面里的
 * 「本期里程」「结余」这类计算只能靠肉眼，而它们恰恰最容易写错、
 * 错了又最难看出来（会静默算错数字）。
 *
 * ---------------------------------------------------------------------------
 * 口径（2026-10-14 用户确认，2.3 起）
 * ---------------------------------------------------------------------------
 * 业务形态变了：**不再每次加油录一条**，而是线下纸质记录、**每月录一次**，
 * 一条记录 = 某车某月的加油汇总（车号 / 日期 / 油种 / 当前里程 / 加油量 / 总金额）。
 *
 * 由此派生两个量（**都不落库**，与「年龄/工龄」同一原则）：
 *
 *   本期里程(km) = 本次里程读数 − 同一辆车**上一期**的里程读数
 *   平均油耗(升/公里) = 本期加油量 ÷ 本期里程
 *   标准应耗(升)     = 本期里程 × 车辆标准油耗(升/公里)
 *   结余(升)         = 标准应耗 − 本期实际加油量      ← 正数 = 省油，负数 = 超支
 *
 * 「结余」为什么这么算：**结余 = 按标准本该烧掉的油 − 实际烧掉的油**。
 * 标准油耗是「这车正常情况下每公里该烧多少油」（写在车辆档案上），
 * 于是「里程 × 标准油耗」就是这段路**理论上的用油量**；实际加油量就是真实消耗。
 * 两者相减，正数说明比标准省，负数说明超支 —— 单位是**升**。
 * 换算成钱看单价即可（页面同时显示 金额 ÷ 加油量 的平均单价）。
 *
 * ⚠️ 注意一个前提：这里把「本月加油量」直接当成「本月消耗量」。
 *    月度汇总只能这么算（没有每次加油的油箱状态），所以**贴近期末的油箱存量会
 *    让某一期的数字偏一点**，长期看会互相抵消。这是纸质月度台账的固有精度，
 *    不是实现问题 —— 界面的口径说明里写明了这一点。
 *
 * 算不出来的情况**一律返回 null 并在界面上显示「—」**，绝不退化成 0：
 * 0 升/公里 看起来像「这车不烧油」，0 结余看起来像「刚好不赚不亏」，
 * 都会让人做出错误判断。原因由 `fuelGapReason()` 给出一句话解释。
 */
import { numberOrNull } from './format'
import type { FuelRecord } from '../types'

/**
 * 库里取回来的数值列 → `number | null`（区分「0」和「没填」）。
 *
 * ⚠️ **不能复用 `format.ts` 的 `numberOrNull`** —— 那个的入参是**输入框里的字符串**
 * （内部要 `.trim()`），把数字传进去会直接抛 `value.trim is not a function`。
 * 而 `numeric` 列经云 SDK 取回来还可能是**字符串**（如 `"45.2"`），所以两种都要能接。
 */
function numericOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const n = typeof value === 'number' ? value : Number(String(value).trim() || NaN)
  return Number.isFinite(n) ? n : null
}

/* ============================================================ 记账辅助 */

/**
 * 该车「上一期」的里程读数。
 *
 * 用于表单里的对照提示（选完车牌立刻显示上期里程）与倒退校验。
 *
 * 排序口径与列表一致：`fuel_date` 倒序、同日取 `id` 大的。
 * 编辑态传 `excludeId` 把自己排除掉 —— 否则会出现「和自己比」，
 * 编辑一条老记录时永远提示「里程倒退」。
 *
 * 只认 `odometer_km` 非空的行；一条都没有时返回 null（新车第一期就是这种情况）。
 */
export function lastOdometerOf(
  records: FuelRecord[],
  vehicleId: number,
  excludeId?: number,
): { km: number; date: string } | null {
  let best: FuelRecord | null = null
  for (const row of records) {
    if (row.vehicle_id !== vehicleId) continue
    if (excludeId !== undefined && row.id === excludeId) continue
    const km = numericOrNull(row.odometer_km)
    if (km === null) continue
    if (
      !best ||
      row.fuel_date > best.fuel_date ||
      (row.fuel_date === best.fuel_date && row.id > best.id)
    ) {
      best = row
    }
  }
  return best ? { km: Number(best.odometer_km), date: best.fuel_date } : null
}

/**
 * 里程是否倒退了。
 *
 * 里程倒退**不阻止保存**（可能换过仪表、修过车、或上一期就是录错的），
 * 但要在界面上说清楚「这一期算不出油耗与结余」——
 * 用户确认的前提是「每次都拿得到准确里程」，既然前提成立，
 * 倒退就是异常信号，值得当下就看一眼。
 *
 * 相等不算倒退：同一天补录两条、两条抄的是同一个读数，是正常情况。
 */
export function isOdometerRegression(current: number | null, previous: number | null): boolean {
  if (current === null || previous === null) return false
  return current < previous
}

/**
 * 里程合法性判定，供表单即时反馈用。
 *
 * 返回 `null` 表示没问题；否则是可以直接显示给用户的文案。
 * 空值与非法值分开提示：空里程是「算不出油耗」，非法字符是「填错了」。
 */
export function odometerWarning(
  raw: string,
  previous: { km: number; date: string } | null,
): string | null {
  const text = raw.trim()
  if (text === '') {
    return previous ? '未填里程：这一期算不出平均油耗与结余' : null
  }
  const value = numberOrNull(text)
  if (value === null || value < 0) return '里程要填数字（公里数）'
  if (previous && isOdometerRegression(value, previous.km)) {
    return `比上期记录的 ${previous.km.toLocaleString('zh-CN')} km 还小，请核对；这一期算不出油耗与结余`
  }
  return null
}

/**
 * 一条记录的钱。
 *
 * 金额允许为空（纸质表上偶尔只有一个数），缺省按 0 计，
 * 免得 `Number(row.amount ?? 0)` 之外再散落一处判空。
 */
export function fuelAmountOf(row: Pick<FuelRecord, 'amount'>): number {
  return numericOrNull(row.amount) ?? 0
}

/* ============================================================ 月度口径 */

/** 本期为什么算不出某个数字 —— 界面按这个给出人话解释 */
export type FuelGapReason =
  | 'first' // 该车第一期，没有上期里程
  | 'no-odometer' // 本期或上期缺里程
  | 'no-distance' // 里程没涨（≤ 0）
  | 'no-liters' // 缺加油量
  | 'no-standard' // 车辆未设标准油耗（只影响结余）

export interface FuelPeriod {
  recordId: number
  vehicleId: number
  date: string
  fuelType: string
  liters: number | null
  amount: number | null
  /** 本期期末里程读数 */
  odometer: number | null
  /** 上期里程读数与日期（表单/列表的对照用） */
  prevOdometer: number | null
  prevDate: string | null
  /** 本期里程(km)；算不出为 null */
  distance: number | null
  /** 平均油耗（升/公里）；算不出为 null */
  ratePerKm: number | null
  /** 车辆标准油耗（升/公里）；没设为 null */
  standardPerKm: number | null
  /** 标准应耗(升)；算不出为 null */
  standardNeed: number | null
  /** 结余(升)：正 = 省油，负 = 超支；算不出为 null */
  balance: number | null
  /** 平均单价（元/升）= 金额 ÷ 加油量；算不出为 null（只用于展示） */
  unitPrice: number | null
  /** 算不出数字的原因（能算出就是 null） */
  gap: FuelGapReason | null
}

/**
 * 把加油记录整理成「分期」视图：**同车按时间排序，一期一条**。
 *
 * ⚠️ 排序按 `fuel_date`（同日按 `id`），不按 `odometer_km` ——
 * 按里程排会让「里程倒退」这条兜底永远触发不到（差值必然 ≥ 0），
 * 还会把录错的读数搬到前面造出一个畸形的短区间。
 * 按时间排符合物理因果（先跑路、后读表），也让兜底真正生效。
 *
 * `standardOf` 是「车辆 id → 标准油耗（升/公里）」的映射；
 * 取不到（没设、或车辆已删）就把结余留空。
 *
 * `baselines` 是**上期基线**：调用方按 `since` 只取了窗口内的记录时，窗口内
 * 最早那一期的「上期」落在窗口外，光靠 `records` 会算不出它的油耗与结余。
 * 基线只参与「算上期」，**不进结果列表**（它的 recordId 不会出现在返回值里）——
 * 否则「最近 12 个月」的视图里会凭空冒出一条一年前的记录。
 */
export function buildFuelPeriods(
  records: FuelRecord[],
  standardOf: ReadonlyMap<number, number | null>,
  baselines: readonly FuelRecord[] = [],
): FuelPeriod[] {
  const byVehicle = new Map<number, FuelRecord[]>()
  for (const row of [...records, ...baselines]) {
    if (row.vehicle_id === null) continue
    const list = byVehicle.get(row.vehicle_id)
    if (list) list.push(row)
    else byVehicle.set(row.vehicle_id, [row])
  }

  /** 基线记录：用来喂 prev，但自己不出现在 out 里 */
  const baselineIds = new Set(baselines.map((row) => row.id))

  const out: FuelPeriod[] = []
  for (const [vehicleId, list] of byVehicle) {
    list.sort((a, b) => (a.fuel_date === b.fuel_date ? a.id - b.id : a.fuel_date < b.fuel_date ? -1 : 1))
    const standard = standardOf.get(vehicleId) ?? null
    let prev: FuelRecord | null = null

    for (const row of list) {
      // 基线：只把它记成「上期」就跳过，不产出分期
      if (baselineIds.has(row.id)) {
        prev = row
        continue
      }
      const odometer = numericOrNull(row.odometer_km)
      const liters = numericOrNull(row.liters)
      const amount = numericOrNull(row.amount)
      const prevKm = prev ? numericOrNull(prev.odometer_km) : null

      // 本期里程：两端都要有里程，且本次必须比上期大
      let distance: number | null = null
      let gap: FuelGapReason | null = null
      if (prev === null) gap = 'first'
      else if (odometer === null || prevKm === null) gap = 'no-odometer'
      else if (odometer <= prevKm) gap = 'no-distance'
      else distance = odometer - prevKm

      let ratePerKm: number | null = null
      let standardNeed: number | null = null
      let balance: number | null = null

      if (distance !== null) {
        if (liters === null) {
          gap = 'no-liters'
        } else {
          // 里程 > 0 已由上面的分支保证，不会除零
          ratePerKm = liters / distance
          if (standard !== null && standard > 0) {
            standardNeed = distance * standard
            balance = standardNeed - liters
          } else {
            gap = 'no-standard'
          }
        }
      }

      out.push({
        recordId: row.id,
        vehicleId,
        date: row.fuel_date,
        fuelType: row.fuel_type ?? '',
        liters,
        amount,
        odometer,
        prevOdometer: prevKm,
        prevDate: prev ? prev.fuel_date : null,
        distance,
        ratePerKm,
        standardPerKm: standard !== null && standard > 0 ? standard : null,
        standardNeed,
        balance,
        // 单价只是展示值，两端都有就能算，与里程无关
        unitPrice: liters !== null && liters > 0 && amount !== null ? amount / liters : null,
        gap,
      })

      prev = row
    }
  }

  // 列表按时间倒序展示（最新的在最上面），与加油台账的排序一致
  return out.sort((a, b) => (a.date === b.date ? b.recordId - a.recordId : a.date < b.date ? 1 : -1))
}

/** 算不出数字时给用户一句人话；能算出来返回 null */
export function fuelGapReason(period: FuelPeriod): string | null {
  switch (period.gap) {
    case 'first':
      return '第一期没有上期里程，算不出油耗与结余'
    case 'no-odometer':
      return '本期或上期缺里程，算不出油耗与结余'
    case 'no-distance':
      return '里程没比上期涨，算不出油耗与结余'
    case 'no-liters':
      return '缺加油量，算不出油耗与结余'
    case 'no-standard':
      return '车辆未设标准油耗，只算得出平均油耗'
    default:
      return null
  }
}

/** 单车汇总（费用统计用） */
export interface FuelVehicleStat {
  vehicleId: number
  /** 参与统计的记录条数 */
  count: number
  /** Σ加油量（全部记录，含首期那种算不出里程的） */
  liters: number
  amount: number
  /** 能算出本期里程的那些期的里程合计 */
  distance: number
  /**
   * 只累加「本期里程算得出」的那些期的加油量。
   *
   * ⚠️ **平均油耗的分子必须用它，不能用 `liters`** —— 首期没有上期读数，
   * 它那笔油对应的里程是未知的，计进分子只会把油耗算虚高。
   * 更糟的是会与结余**互相矛盾**：分子虚高 ⇒ 平均油耗看着超标准，
   * 结余却是「省油」（结余本来就只累加算得出的期），同一张卡片上两个数打架。
   */
  distanceLiters: number
  /** 汇总口径的平均油耗（升/公里）= Σ里程内加油量 ÷ Σ里程 */
  ratePerKm: number | null
  standardPerKm: number | null
  /** Σ标准应耗（只累加算得出的期）；一期都算不出为 null */
  standardNeed: number | null
  /** Σ结余（升）；一期都算不出为 null */
  balance: number | null
  /** 参与结余计算的期数（给界面写明「几期」用，避免拿一两期当结论） */
  balancePeriods: number
}

/**
 * 按车辆汇总。
 *
 * ⚠️ 汇总口径与单期口径**保持一致**：平均油耗用 Σ里程内加油量 ÷ Σ里程
 * （不是各期油耗的算术平均）—— 跑得多的那期天然该占更大权重，
 * 算术平均会让一个只跑了 200 km 的月份和跑了 5000 km 的月份等权。
 *
 * 结余只能累加「算得出的期」，所以另给 `balancePeriods` 说明样本量；
 * 平均油耗同理只用 `distanceLiters`，两者样本量一致，符号不会打架。
 */
export function summarizeFuelByVehicle(periods: FuelPeriod[]): FuelVehicleStat[] {
  const acc = new Map<number, FuelVehicleStat>()
  for (const p of periods) {
    let stat = acc.get(p.vehicleId)
    if (!stat) {
      stat = {
        vehicleId: p.vehicleId,
        count: 0,
        liters: 0,
        amount: 0,
        distance: 0,
        distanceLiters: 0,
        ratePerKm: null,
        standardPerKm: p.standardPerKm,
        standardNeed: null,
        balance: null,
        balancePeriods: 0,
      }
      acc.set(p.vehicleId, stat)
    }
    stat.count += 1
    stat.liters += p.liters ?? 0
    stat.amount += p.amount ?? 0
    if (p.distance !== null && p.liters !== null) {
      stat.distance += p.distance
      stat.distanceLiters += p.liters
    }
    if (p.standardNeed !== null && p.balance !== null) {
      stat.standardNeed = (stat.standardNeed ?? 0) + p.standardNeed
      stat.balance = (stat.balance ?? 0) + p.balance
      stat.balancePeriods += 1
    }
  }
  for (const stat of acc.values()) {
    stat.ratePerKm = stat.distance > 0 ? stat.distanceLiters / stat.distance : null
  }
  return [...acc.values()]
}

/** 油耗超支提醒（仪表盘用） */
export interface FuelOverrun {
  vehicleId: number
  recordId: number
  date: string
  /** 本期里程 */
  distance: number
  liters: number
  standardPerKm: number
  /** 平均油耗（升/公里） */
  ratePerKm: number
  /** 结余（升，负数 = 超支） */
  balance: number
}

/**
 * 每辆车**最近一期**里「超支」的那些（结余 < 0）。
 *
 * 为什么只看最近一期：月度台账的用途就是当月复盘 ——
 * 拿三个月前的超支天天提醒没有意义（而且历史期一改数据就会变）。
 * 只看结余为负，不设额外的倍数阈值：结余本身就是「比标准多烧了多少升」，
 * 绝对值大小已经写在提醒里，用户自己判断轻重。
 */
export function fuelOverruns(periods: FuelPeriod[]): FuelOverrun[] {
  const latest = new Map<number, FuelPeriod>()
  for (const p of periods) {
    const cur = latest.get(p.vehicleId)
    if (!cur || p.date > cur.date || (p.date === cur.date && p.recordId > cur.recordId)) {
      latest.set(p.vehicleId, p)
    }
  }
  const out: FuelOverrun[] = []
  for (const p of latest.values()) {
    if (p.balance === null || p.balance >= 0) continue
    if (p.distance === null || p.liters === null || p.ratePerKm === null) continue
    if (p.standardPerKm === null) continue
    out.push({
      vehicleId: p.vehicleId,
      recordId: p.recordId,
      date: p.date,
      distance: p.distance,
      liters: p.liters,
      standardPerKm: p.standardPerKm,
      ratePerKm: p.ratePerKm,
      balance: p.balance,
    })
  }
  // 超支多的排前面
  return out.sort((a, b) => a.balance - b.balance)
}

/* ============================================================ 显示格式 */

/**
 * 平均油耗 / 标准油耗的显示：**升/公里**，保留 3 位小数。
 *
 * 3 位是必须的：常见值 0.12 升/公里，只留 2 位的话 0.115 与 0.124 会显示成同一个数，
 * 而这两个数折算成百公里是 11.5 与 12.4 —— 对油耗判断来说差得不小。
 */
export function fmtFuelRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return value.toFixed(3)
}

/** 结余（升）：带正负号，保留 2 位；算不出给「—」 */
export function fmtBalance(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const text = value.toFixed(2)
  return value > 0 ? `+${text}` : text
}

/** 平均单价（元/升）；算不出给「—」 */
export function fmtFuelUnitPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return value.toFixed(2)
}

/**
 * 升/公里 ⇄ 升/百公里 的换算，只用于界面上的并列提示。
 *
 * 用户指定按「XX升/公里」录入（如 0.12），但大家看油耗的习惯是百公里，
 * 所以表单与列表里都把等价值一起显示出来，免得每次心算。
 */
export function perKmToPer100(perKm: number | null): number | null {
  if (perKm === null || !Number.isFinite(perKm)) return null
  return perKm * 100
}
