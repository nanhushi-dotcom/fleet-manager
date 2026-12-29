import { useCallback, useMemo, useState } from 'react'
import { listFuel, listInsurance, listMaintenance, listVehicles } from '../api/fleet'
import { useAuth } from '../auth/AuthContext'
import { EmptyState, PageHead, ReadOnlyNotice, Splash } from '../components/ui'
import { fmtDate, fmtMoney, fmtNumber, todayISO } from '../lib/format'
import {
  buildFuelPeriods,
  fmtBalance,
  fmtFuelRate,
  fuelAmountOf,
  summarizeFuelByVehicle,
} from '../lib/fuel'
import { useLoader } from '../lib/hooks'
import {
  clampMonthKeysTail,
  costByKey,
  costPercent,
  filterByMonthKeys,
  maxCost,
  monthKeysBetween,
  monthKeysOf,
  monthlyCostSeries,
  recentMonthKeys,
  sumBy,
  type MoneyBucket,
} from '../lib/stats'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import { IS_APK_LAYOUT } from '../layout'
import { MAINTENANCE_KINDS, type Vehicle } from '../types'

type Range = '12' | '24' | 'all' | 'custom'

/** 区间口径：前两个是「最近 N 个月」，all 用记录里实际跨到的月份，custom 由用户挑起止 */
const RANGE_OPTIONS: { value: Range; label: string }[] = [
  { value: '12', label: '最近 12 个月' },
  { value: '24', label: '最近 24 个月' },
  { value: 'all', label: '全部年份' },
  { value: 'custom', label: '自定义区间…' },
]

/** 月份序列的上限，避免「全部年份」攒了十年后把柱子挤成一条线 */
const MAX_MONTH_COLUMNS = 36

/** 单个维度最多列几项，多了就只显示最大的几个 */
const TOP_N = 8

/** 导出用的统一行形状：一个维度 + 一个项目 + 金额 + 笔数，可直接在 Excel 里透视 */
interface StatRow {
  group: string
  item: string
  cost: number | null
  count: number | null
  /** 只有「油耗·区间 / 油耗·全量」两组有值，其余留空 ——
      单开这几列比把油耗塞进「金额」里清楚（否则 Σ金额 会把他们当钱加起来） */
  ratePerKm?: number | null
  /** 同上：结余（升，正 = 省油） */
  balance?: number | null
  /** 同上：参与统计的里程（km） */
  distance?: number | null
}

/** 「用油分析 · 按车辆」的一行（区间口径 + 全量口径） */
interface FuelVehicleRow {
  vehicleId: number
  plate: string
  /** 区间口径：平均油耗（升/公里） */
  scopeRate: number | null
  /** 区间口径：结余（升，正 = 省油） */
  scopeBalance: number | null
  /** 区间口径：参与结余计算的期数 */
  scopeBalancePeriods: number
  scopeDistance: number
  /** 全量口径（不受区间影响） */
  allRate: number | null
  allBalance: number | null
  allBalancePeriods: number
  allDistance: number
}

function BarRow({ bucket, max }: { bucket: MoneyBucket; max: number }) {
  return (
    <div className="bar-row">
      <span className="k" title={bucket.key}>
        {bucket.key}
      </span>
      <span className="track">
        <span className="fill" style={{ width: `${costPercent(bucket.cost, max)}%` }} />
      </span>
      <span className="v">
        {fmtMoney(bucket.cost)}
        <em> · {bucket.count}</em>
      </span>
    </div>
  )
}

function BreakdownCard({
  title,
  hint,
  buckets,
  empty,
}: {
  title: string
  hint: string
  buckets: MoneyBucket[]
  empty: string
}) {
  const top = buckets.slice(0, TOP_N)
  const max = maxCost(top)
  const rest = buckets.slice(TOP_N)

  return (
    <div className="card">
      <div className="card-head">
        <h3>{title}</h3>
      </div>
      <div className="card-body">
        {buckets.length === 0 ? (
          <div className="cell-sub">{empty}</div>
        ) : (
          <>
            {top.map((bucket) => (
              <BarRow key={bucket.key} bucket={bucket} max={max} />
            ))}
            {rest.length > 0 ? (
              <div className="cell-sub" style={{ marginTop: 8 }}>
                另有 {rest.length} 项未显示，合计 {fmtMoney(sumBy(rest, (b) => b.cost))}。
              </div>
            ) : null}
          </>
        )}
        <div className="cell-sub" style={{ marginTop: 10 }}>
          {hint}
        </div>
      </div>
    </div>
  )
}

export function StatsPage() {
  const { isViewer } = useAuth()
  const [range, setRange] = useState<Range>('12')
  /** 自定义区间的起止日（`YYYY-MM-DD`，来自 `<input type="date">`）；空串表示还没填 */
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')

  const today = useMemo(() => todayISO(), [])

  /** 切到「自定义区间」时先垫上最近 12 个月，让用户在现成区间上改；空着两个框会像坏了 */
  const pickRange = (next: Range) => {
    if (next === 'custom' && (!customFrom || !customTo)) {
      setCustomFrom(`${recentMonthKeys(12, today)[0]}-01`)
      setCustomTo(today)
    }
    setRange(next)
  }

  const resetCustom = () => {
    setCustomFrom(`${recentMonthKeys(12, today)[0]}-01`)
    setCustomTo(today)
  }

  // 自定义区间的两种「没得算」状态：没填全 / 起止颠倒
  const customIncomplete = range === 'custom' && (!customFrom || !customTo)
  const customReversed = range === 'custom' && Boolean(customFrom && customTo && customFrom > customTo)
  const scopeReady = !customIncomplete && !customReversed

  // 服务端也按区间收窄，别把十年前的数据拉回来再在前端丢掉。
  // 自定义区间只填了「结束」没填「开始」时先不下界（宁可多取，也不能漏）。
  const since = useMemo(() => {
    if (range === 'custom') return customFrom || null
    const months = range === 'all' ? null : Number(range)
    return months === null ? null : `${recentMonthKeys(months, today)[0]}-01`
  }, [range, customFrom, today])

  const load = useCallback(async () => {
    const [records, vehicles, policies, fuel] = await Promise.all([
      listMaintenance({ since }),
      listVehicles(),
      listInsurance(),
      // ⚠️ 加油记录**不按 since 收窄**：油耗要算「历史中位数」与「区间累计」，
      //    缺了区间之前的那条基线记录，油耗会整段算不出来（或算错）。
      //    加油记录量级很小（每天几条），全取回来无所谓。
      listFuel(),
    ])
    return { records, vehicles, policies, fuel }
  }, [since])

  const { data, loading, error } = useLoader(load)

  const records = useMemo(() => data?.records ?? [], [data])
  const vehicles = useMemo(() => data?.vehicles ?? [], [data])
  const policies = useMemo(() => data?.policies ?? [], [data])
  const fuel = useMemo(() => data?.fuel ?? [], [data])

  const vehicleById = useMemo(() => {
    const map = new Map<number, Vehicle>()
    for (const item of vehicles) map.set(item.id, item)
    return map
  }, [vehicles])

  /**
   * **完整**的统计月份序列（升序）——筛选、合计、导出都以它为准。
   *
   * - 固定 N 个月：`recentMonthKeys`
   * - 全部年份：从记录里最早到最晚那两个月**逐月连起来**（不是只列有记录的月份），
   *   这样趋势图不会在没花钱的月份断格
   * - 自定义：`monthKeysBetween`
   */
  const scopeKeys = useMemo(() => {
    if (!scopeReady) return []
    if (range === 'custom') return monthKeysBetween(customFrom, customTo)
    if (range === 'all') {
      // 维保与油料任一有记录的月份都算进来 —— 只按维保算会让「只有加油记录的月份」整体消失
      const present = [
        ...new Set([
          ...monthKeysOf(records, (row) => row.service_date),
          ...monthKeysOf(fuel, (row) => row.fuel_date),
        ]),
      ].sort()
      if (present.length === 0) return []
      return monthKeysBetween(present[0], present[present.length - 1])
    }
    return recentMonthKeys(Number(range), today)
  }, [range, customFrom, customTo, scopeReady, records, fuel, today])

  /** 趋势图用的月份序列：只截尾，不动上面的 `scopeKeys`，所以合计不会被截 */
  const chartKeys = useMemo(() => clampMonthKeysTail(scopeKeys, MAX_MONTH_COLUMNS), [scopeKeys])
  const chartTruncated = chartKeys.length < scopeKeys.length

  const scoped = useMemo(() => {
    if (!scopeReady) return []
    // 区间没就绪、或日期串认不出（`monthKeysBetween` 返回空）时**必须给空**：
    // `filterByMonthKeys` 收到空数组的含义是「不裁」，会放行全量，那是静默的多算
    if (range === 'custom' && scopeKeys.length === 0) return []
    return filterByMonthKeys(records, scopeKeys, (row) => row.service_date)
  }, [records, scopeKeys, scopeReady, range])

  /** 区间内的加油记录（只用于「花了多少钱」这类随区间变的统计；油耗另有全量口径） */
  const scopedFuel = useMemo(() => {
    if (!scopeReady) return []
    if (range === 'custom' && scopeKeys.length === 0) return []
    return filterByMonthKeys(fuel, scopeKeys, (row) => row.fuel_date)
  }, [fuel, scopeKeys, scopeReady, range])

  const series = useMemo(
    () => monthlyCostSeries(scoped, chartKeys, (row) => row.service_date, (row) => row.cost),
    [scoped, chartKeys],
  )

  /**
   * 导出用的月度序列：**完整区间**，不截到 36。
   * 图和 Excel 的用途不同 —— 图要好看，台账要一条不漏，所以这里刻意不复用 `series`。
   */
  const fullSeries = useMemo(
    () => monthlyCostSeries(scoped, scopeKeys, (row) => row.service_date, (row) => row.cost),
    [scoped, scopeKeys],
  )

  const fuelSeries = useMemo(
    () => monthlyCostSeries(scopedFuel, chartKeys, (row) => row.fuel_date, fuelAmountOf),
    [scopedFuel, chartKeys],
  )

  const fullFuelSeries = useMemo(
    () => monthlyCostSeries(scopedFuel, scopeKeys, (row) => row.fuel_date, fuelAmountOf),
    [scopedFuel, scopeKeys],
  )

  /** 界面上写给人看的区间文案（图上、导出说明、页脚共用） */
  const scopeLabel = useMemo(() => {
    if (!scopeReady) return '未选定区间'
    if (range === 'custom') return `${customFrom} 至 ${customTo}（按整月，含起止月）`
    if (scopeKeys.length === 0) return '无记录'
    return `${scopeKeys[0]} 至 ${scopeKeys[scopeKeys.length - 1]}`
  }, [range, customFrom, customTo, scopeKeys, scopeReady])

  /**
   * 区间超过 12 个月时，横轴上月号会重复（出现两个「11 月」），柱子标签得带上年份。
   *
   * 正好 12 个月不用带：连续 12 个月里 1–12 各出现一次，写「11」不会有歧义 ——
   * 所以最常用的「最近 12 个月」保持原样，只在 24 个月 / 自定义长区间上才变宽。
   */
  const axisWithYear = scopeKeys.length > 12

  const totals = useMemo(() => {
    const cost = sumBy(scoped, (row) => row.cost)
    const fuelCost = sumBy(scopedFuel, fuelAmountOf)
    const fuelLiters = sumBy(scopedFuel, (row) => row.liters)
    return {
      cost,
      count: scoped.length,
      average: scoped.length === 0 ? 0 : cost / scoped.length,
      // 保单不是按月发生的支出（premium 是这张保单一年期的保费），
      // 所以这一项**不随区间变**，界面上要写清楚
      premium: sumBy(policies, (row) => row.premium),
      policyCount: policies.length,
      fuelCost,
      fuelCount: scopedFuel.length,
      fuelLiters,
      /** 平均油价。升数为 0 时给 null，界面显示「—」而不是假的 0 元/升 */
      fuelUnitPrice: fuelLiters > 0 ? fuelCost / fuelLiters : null,
      /**
       * 区间支出合计 = 维保 + 油料。
       *
       * **刻意不含保费**：保费是一年期的整笔支出、不随区间变化（见下方保费卡片），
       * 把它并进来会让「这个月比上个月涨了」看起来像暴涨，而其实只是续了一张保单。
       */
      grand: cost + fuelCost,
    }
  }, [scoped, scopedFuel, policies])

  const bySite = useMemo(
    () =>
      costByKey(
        scoped,
        (row) => {
          if (row.vehicle_id === null) return '未关联车辆'
          return vehicleById.get(row.vehicle_id)?.site ?? '车辆已删除'
        },
        (row) => row.cost,
      ),
    [scoped, vehicleById],
  )

  const byVehicle = useMemo(
    () =>
      costByKey(
        scoped,
        (row) =>
          row.vehicle_id === null ? '未关联车辆' : (vehicleById.get(row.vehicle_id)?.plate_no ?? '车辆已删除'),
        (row) => row.cost,
      ),
    [scoped, vehicleById],
  )

  const byKind = useMemo(() => costByKey(scoped, (row) => row.kind, (row) => row.cost), [scoped])

  const fuelByVehicle = useMemo(
    () =>
      costByKey(
        scopedFuel,
        (row) =>
          row.vehicle_id === null
            ? '未关联车辆'
            : (vehicleById.get(row.vehicle_id)?.plate_no ?? '车辆已删除'),
        fuelAmountOf,
      ),
    [scopedFuel, vehicleById],
  )

  const chartMax = useMemo(() => maxCost(series), [series])
  const fuelChartMax = useMemo(() => maxCost(fuelSeries), [fuelSeries])

  /** 车辆 → 标准油耗（升/公里）。结余全靠它；没设的车只算平均油耗 */
  const standardOf = useMemo(() => {
    const map = new Map<number, number | null>()
    for (const item of vehicles) {
      const raw = item.standard_fuel === null ? NaN : Number(item.standard_fuel)
      map.set(item.id, Number.isFinite(raw) && raw > 0 ? raw : null)
    }
    return map
  }, [vehicles])

  /**
   * 分期视图（**全部历史**，与区间无关）。
   *
   * ⚠️ 先按全量算好「本期 vs 上期」，**再**按区间挑要展示的期 ——
   * 反过来（先按区间筛记录、再分期）会让区间最早的那期找不到上期，
   * 白白丢掉一个数。区间口径与全量口径因此口径一致、可比。
   */
  const allFuelPeriods = useMemo(() => buildFuelPeriods(fuel, standardOf), [fuel, standardOf])

  const scopedFuelPeriods = useMemo(() => {
    if (!scopeReady) return []
    const set = new Set(scopeKeys)
    return allFuelPeriods.filter((p) => set.has(p.date.slice(0, 7)))
  }, [allFuelPeriods, scopeKeys, scopeReady])

  /**
   * 每辆车的平均油耗与结余（区间口径 + 全量口径）。
   *
   * 为什么要两个口径：
   *   · **区间口径**回答「这几个月这车省不省油」—— 汇报用这个
   *   · **全量口径**回答「这车平时的水平是多少」—— 它是超支提醒的基准，
   *     必须用全部历史，否则每次改区间，同一辆车的「正常水平」都跟着变
   *
   * 汇总口径与单期一致：平均油耗 = Σ里程内加油量 ÷ Σ里程（不是各期算术平均），
   * 跑得多的月份天然权重更大。
   */
  const fuelPerVehicle = useMemo(() => {
    const all = new Map(summarizeFuelByVehicle(allFuelPeriods).map((s) => [s.vehicleId, s]))
    const scoped = new Map(summarizeFuelByVehicle(scopedFuelPeriods).map((s) => [s.vehicleId, s]))
    const out: FuelVehicleRow[] = []
    for (const id of all.keys()) {
      const a = all.get(id)
      const b = scoped.get(id)
      if (!a) continue
      out.push({
        vehicleId: id,
        plate: vehicleById.get(id)?.plate_no ?? '车辆已删除',
        scopeRate: b?.ratePerKm ?? null,
        scopeBalance: b?.balance ?? null,
        scopeBalancePeriods: b?.balancePeriods ?? 0,
        scopeDistance: b?.distance ?? 0,
        allRate: a.ratePerKm,
        allBalance: a.balance,
        allBalancePeriods: a.balancePeriods,
        allDistance: a.distance,
      })
    }
    // 先按区间里程降序（跑得多的排前面），里程一样时按车牌，结果稳定
    return out.sort(
      (a, b) => b.scopeDistance - a.scopeDistance || a.plate.localeCompare(b.plate, 'zh-CN'),
    )
  }, [allFuelPeriods, scopedFuelPeriods, vehicleById])

  const exportStats = () => {
    const rows: StatRow[] = [
      ...fullSeries.map((bucket) => ({
        group: '维保月度',
        item: bucket.key,
        cost: bucket.cost,
        count: bucket.count,
      })),
      ...bySite.map((bucket) => ({
        group: '维保·站点',
        item: bucket.key,
        cost: bucket.cost,
        count: bucket.count,
      })),
      ...byVehicle.map((bucket) => ({
        group: '维保·车辆',
        item: bucket.key,
        cost: bucket.cost,
        count: bucket.count,
      })),
      ...byKind.map((bucket) => ({
        group: '维保·类型',
        item: bucket.key,
        cost: bucket.cost,
        count: bucket.count,
      })),
      ...fullFuelSeries.map((bucket) => ({
        group: '油料月度',
        item: bucket.key,
        cost: bucket.cost,
        count: bucket.count,
      })),
      ...fuelByVehicle.map((bucket) => ({
        group: '油料·车辆',
        item: bucket.key,
        cost: bucket.cost,
        count: bucket.count,
      })),
      // 用油分析单独两组：金额列留空，数值落在「平均油耗 / 结余 / 里程」三列，
      // 绝不混进金额列（否则「Σ金额」会把油耗当成钱加起来）
      ...fuelPerVehicle.map((item) => ({
        group: '油耗·区间',
        item: item.plate,
        cost: null,
        count: item.scopeBalancePeriods,
        ratePerKm: item.scopeRate,
        balance: item.scopeBalance,
        distance: item.scopeDistance,
      })),
      ...fuelPerVehicle.map((item) => ({
        group: '油耗·全量',
        item: item.plate,
        cost: null,
        count: item.allBalancePeriods,
        ratePerKm: item.allRate,
        balance: item.allBalance,
        distance: item.allDistance,
      })),
      // 保费只出一行总计：界面上不再按险种 / 保险公司拆开
      ...(totals.policyCount > 0
        ? [{ group: '保险', item: '保费总计', cost: totals.premium, count: totals.policyCount }]
        : []),
      // 合计口径写在最前一行更好找，但行序要跟界面一致，放最后并标清楚组成
      ...(scoped.length > 0 || scopedFuel.length > 0
        ? [
            {
              group: '合计',
              item: '维保 + 油料（不含保费）',
              cost: totals.grand,
              count: scoped.length + scopedFuel.length,
            },
          ]
        : []),
    ]

    if (rows.length === 0) return

    downloadXlsx(`费用统计_${fileStamp()}.xlsx`, {
      sheetName: '费用统计',
      columns: [
        { header: '维度', width: 14, value: (row) => row.group },
        { header: '项目', width: 22, value: (row) => row.item },
        { header: '金额 (元)', width: 14, value: (row) => row.cost, numberFormat: 'money' },
        { header: '笔数', width: 10, value: (row) => row.count, numberFormat: 'integer' },
        { header: '平均油耗 (升/公里)', width: 18, value: (row) => row.ratePerKm ?? null, numberFormat: 'money' },
        { header: '结余 (升)', width: 12, value: (row) => row.balance ?? null, numberFormat: 'money' },
        { header: '里程 (km)', width: 12, value: (row) => row.distance ?? null, numberFormat: 'integer' },
      ],
      rows,
      notes: [
        `统计区间：${scopeLabel}`,
        '「维保月度 / 站点 / 车辆 / 类型」四项只统计区间内的维保记录。',
        '「油料月度 / 油料·车辆」两项只统计区间内的加油记录，金额取「金额」列，未填按 0 计。',
        '「油耗·区间 / 油耗·全量」是同一套口径的两个时间范围：平均油耗 = Σ里程内加油量 ÷ Σ里程（升/公里），结余(升) = Σ(本期里程 × 标准油耗) − Σ里程内加油量，正数 = 比标准省。',
        '⚠️ 平均油耗的分子只含「本期里程算得出」的那几期 —— 第一期没有上期读数，它的油量对应的里程未知，计进去会把油耗算虚高，还会与结余的符号打架。',
        '结余要用车辆档案里的「标准油耗」(升/公里)；没设的车只有平均油耗、结余列为空。',
        '「笔数」列在油耗两组里表示**参与计算的期数**（第一期没有上期里程，不计入）。',
        '「合计」= 维保 + 油料，不含保费 —— 保费是一年期的整笔支出、不随区间变化（单列在「保险 · 保费总计」）。',
        '平均油耗写成 3 位小数（0.12 升/公里 = 12 升/百公里），界面上并列显示百公里值。',
        '同一笔金额会在不同维度里重复出现（例如按月与按车辆各算一次），跨维度求和会重复计数。',
        chartTruncated
          ? `注：区间共 ${scopeKeys.length} 个月，界面上趋势图只画了最近 ${MAX_MONTH_COLUMNS} 个月；本表的「维保月度 / 油料月度」是完整区间。`
          : '注：月度即区间内全部月份，无记录也占一行（金额 0）。',
      ],
    })
  }

  if (loading && !data) return <Splash text="正在汇总费用数据…" />

  return (
    <>
      <PageHead
        title="费用统计"
        desc="维保、保险与油料的多维汇总（含平均油耗与结余）"
        actions={
          <>
            <select
              className="select"
              value={range}
              title="区间口径；「自定义区间」可自选起止月份"
              onChange={(event) => pickRange(event.target.value as Range)}
            >
              {RANGE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {/* 安卓版不带导出（网页版照旧）—— 判定见 src/layout.ts */}
            {IS_APK_LAYOUT ? null : (
              <button
                className="btn ghost"
                onClick={exportStats}
                disabled={
                  !scopeReady || (records.length === 0 && policies.length === 0 && fuel.length === 0)
                }
              >
                导出统计 Excel
              </button>
            )}
          </>
        }
      />

      {range === 'custom' ? (
        <div className="toolbar">
          <span className="cell-sub">统计区间</span>
          <input
            className="input date-field"
            type="date"
            value={customFrom}
            max={customTo || undefined}
            onChange={(event) => setCustomFrom(event.target.value)}
          />
          <span className="cell-sub">至</span>
          <input
            className="input date-field"
            type="date"
            value={customTo}
            min={customFrom || undefined}
            onChange={(event) => setCustomTo(event.target.value)}
          />
          <button className="btn ghost sm" onClick={resetCustom}>
            重置为最近 12 个月
          </button>
          <span className="cell-sub">
            {customReversed
              ? '起始日期晚于结束日期'
              : customIncomplete
                ? '请选择起始与结束日期'
                : `按整月统计，含起止共 ${scopeKeys.length} 个月`}
          </span>
        </div>
      ) : null}

      {customReversed ? (
        <div className="notice error">起始日期晚于结束日期，请调整区间。</div>
      ) : null}

      {error ? <div className="notice error">{error}</div> : null}

      {isViewer ? (
        <ReadOnlyNotice what="全部车辆、驾驶员、保单、保养维修与加油记录" />
      ) : null}

      {/* 合计口径单独写一行：趋势图头部的区间在截断时与合并不一致，别让人对不上 */}
      <div className="cell-sub" style={{ margin: '0 0 10px' }}>
        统计区间 <strong>{scopeLabel}</strong>
        {chartTruncated ? ` · 趋势图只画最近 ${MAX_MONTH_COLUMNS} 个月` : ''}
      </div>

      <div className="stat-grid">
        <div className="stat">
          <div className="k">维保支出</div>
          <div className="v" style={{ fontSize: 22 }}>
            {fmtMoney(totals.cost)}
          </div>
        </div>
        <div className="stat">
          <div className="k">维保笔数</div>
          <div className="v">
            {totals.count}
            <small>笔</small>
          </div>
        </div>
        <div className="stat">
          <div className="k">平均单笔维保</div>
          <div className="v" style={{ fontSize: 22 }}>
            {fmtMoney(totals.average)}
          </div>
        </div>
        <div className="stat">
          <div className="k">保费合计（全部保单）</div>
          <div className="v" style={{ fontSize: 22 }}>
            {fmtMoney(totals.premium)}
            <small>{totals.policyCount} 张</small>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>维保费用月度趋势</h3>
          <span className="cell-sub">
            {chartKeys.length > 0
              ? `${chartKeys[0]} 至 ${chartKeys[chartKeys.length - 1]} · 峰值 ${fmtMoney(chartMax)}${
                  chartTruncated ? ` · 只画最近 ${MAX_MONTH_COLUMNS} 个月` : ''
                }`
              : '无记录'}
          </span>
        </div>
        <div className="card-body">
          {!scopeReady ? (
            <EmptyState text="请选择起始与结束日期" />
          ) : series.length === 0 || chartMax === 0 ? (
            <EmptyState text="当前区间没有维保费用记录" />
          ) : (
            <>
              <div className={axisWithYear ? 'bars axis-year' : 'bars'}>
                {series.map((bucket) => (
                  <div
                    className="bar-col"
                    key={bucket.key}
                    title={`${bucket.key}：${fmtMoney(bucket.cost)}（${bucket.count} 笔）`}
                  >
                    <div className="bar-col-track">
                      <div
                        className="bar-col-fill"
                        style={{ height: `${costPercent(bucket.cost, chartMax)}%` }}
                      />
                    </div>
                    <div className="bar-col-label">
                      {axisWithYear ? bucket.key.slice(2) : bucket.key.slice(5)}
                      {axisWithYear ? null : <span className="bar-col-unit">月</span>}
                    </div>
                  </div>
                ))}
              </div>
              <div className="cell-sub" style={{ marginTop: 10 }}>
                柱高按区间内的最大值等比缩放；把鼠标停在柱子上可看到当月金额与笔数。
                {chartTruncated
                  ? `区间共 ${scopeKeys.length} 个月，图里只画最近 ${MAX_MONTH_COLUMNS} 个月，合计与下方各维度仍按完整区间计算。`
                  : ''}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="grid-2" style={{ marginBottom: 18 }}>
        <BreakdownCard
          title="维保费用 · 按站点"
          hint="按车辆当前的「所属站点」归类，站点改了历史记录会跟着变。未关联车辆的单据单独一组。"
          buckets={bySite}
          empty="当前区间没有维保记录"
        />
        <BreakdownCard
          title="维保费用 · 按车辆"
          hint={`只显示费用最高的 ${TOP_N} 辆车；车辆删除后其历史费用归到「车辆已删除」。`}
          buckets={byVehicle}
          empty="当前区间没有维保记录"
        />
      </div>

      <div className="grid-2">
        <BreakdownCard
          title="维保费用 · 按类型"
          // 类型清单**从 MAINTENANCE_KINDS 生成**，不手写枚举。
          // 2026-10-14 的教训：加「换胎」时这里手写的四个字没跟上，用户看到
          // 「（保养 / 维修 / 年检 / 事故）」就以为换胎没被统计 —— 其实统计是全数据驱动的，
          // 只是他那几条换胎在所选区间之外。文案与代码同源之后这类误导不会再出现。
          hint={`类型取自维保记录本身（${MAINTENANCE_KINDS.join(' / ')}），不随车辆变化。`}
          buckets={byKind}
          empty="当前区间没有维保记录"
        />
        {/* 保费只留一个总计：按险种 / 保险公司拆开看没有实际用处，去掉了 */}
        <div className="card">
          <div className="card-head">
            <h3>保费总计</h3>
            <span className="cell-sub">全部保单</span>
          </div>
          <div className="card-body">
            <div className="premium-total">
              <span className="v">{fmtMoney(totals.premium)}</span>
              <span className="cell-sub">共 {totals.policyCount} 张保单</span>
            </div>
            {totals.policyCount > 0 ? (
              <div className="cell-sub" style={{ marginTop: 6 }}>
                平均每张 {fmtMoney(totals.premium / totals.policyCount)}
              </div>
            ) : null}
            <div className="cell-sub" style={{ marginTop: 10 }}>
              统计全部保单的保费，不随上方区间变化 —— 保费是一年期的整笔支出，不是按月发生的。
            </div>
          </div>
        </div>
      </div>

      {/* ─────────────── 油料（2.2 二期）───────────────
          刻意与维保并列成独立一块，而不是并进上面的「维保支出」：
          口径混了之后「上个月的总费用不含油费、这个月含」看起来就像暴涨，
          而且再也分不清「维修花多了」和「油加多了」。 */}
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>油料</h3>
          <span className="cell-sub">区间内的加油支出与油耗</span>
        </div>
        <div className="card-body">
          <div className="stat-grid" style={{ marginBottom: 0 }}>
            <div className="stat">
              <div className="k">油料支出</div>
              <div className="v" style={{ fontSize: 22 }}>
                {fmtMoney(totals.fuelCost)}
              </div>
            </div>
            <div className="stat">
              <div className="k">加油量</div>
              <div className="v">
                {fmtNumber(totals.fuelLiters, 1)}
                <small>L</small>
              </div>
            </div>
            <div className="stat">
              <div className="k">加油笔数</div>
              <div className="v">
                {totals.fuelCount}
                <small>笔</small>
              </div>
            </div>
            <div className="stat">
              <div className="k">平均油价</div>
              <div className="v" style={{ fontSize: 22 }}>
                {totals.fuelUnitPrice === null ? '—' : `¥${fmtNumber(totals.fuelUnitPrice, 2)}`}
                {totals.fuelUnitPrice === null ? null : <small>/L</small>}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>油料费用月度趋势</h3>
          <span className="cell-sub">
            {chartKeys.length > 0
              ? `峰值 ${fmtMoney(fuelChartMax)}${chartTruncated ? ` · 只画最近 ${MAX_MONTH_COLUMNS} 个月` : ''}`
              : '无记录'}
          </span>
        </div>
        <div className="card-body">
          {!scopeReady ? (
            <EmptyState text="请选择起始与结束日期" />
          ) : fuelSeries.length === 0 || fuelChartMax === 0 ? (
            <EmptyState text="当前区间没有加油记录" />
          ) : (
            <>
              <div className={axisWithYear ? 'bars axis-year' : 'bars'}>
                {fuelSeries.map((bucket) => (
                  <div
                    className="bar-col"
                    key={bucket.key}
                    title={`${bucket.key}：${fmtMoney(bucket.cost)}（${bucket.count} 笔）`}
                  >
                    <div className="bar-col-track">
                      <div
                        className="bar-col-fill"
                        style={{ height: `${costPercent(bucket.cost, fuelChartMax)}%` }}
                      />
                    </div>
                    <div className="bar-col-label">
                      {axisWithYear ? bucket.key.slice(2) : bucket.key.slice(5)}
                      {axisWithYear ? null : <span className="bar-col-unit">月</span>}
                    </div>
                  </div>
                ))}
              </div>
              <div className="cell-sub" style={{ marginTop: 10 }}>
                与上方维保趋势各自独立缩放，两张图的柱高<strong>不能横向对比</strong>。
              </div>
            </>
          )}
        </div>
      </div>

      <div className="grid-2" style={{ marginTop: 18 }}>
        <BreakdownCard
          title="油料费用 · 按车辆"
          hint="金额取记录的「总金额」。车辆删除后其历史费用归到「车辆已删除」。"
          buckets={fuelByVehicle}
          empty="当前区间没有加油记录"
        />
        <div className="card">
          <div className="card-head">
            <h3>用油分析 · 按车辆</h3>
            <span className="cell-sub">全部历史口径</span>
          </div>
          {fuelPerVehicle.length === 0 ? (
            <EmptyState text="还没有可用于分析的油料记录（需要里程与加油量）" />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>车辆</th>
                    <th className="num">平均油耗 (升/公里)</th>
                    <th className="num">结余 (L)</th>
                    <th className="num">统计里程</th>
                  </tr>
                </thead>
                <tbody>
                  {fuelPerVehicle.slice(0, TOP_N).map((item) => (
                    <tr key={item.vehicleId}>
                      <td>
                        <strong>{item.plate}</strong>
                        <div className="cell-sub">
                          {item.allRate !== null ? (
                            <>
                              ≈ {fmtNumber((item.allRate ?? 0) * 100, 1)} L/100km
                              {item.allBalancePeriods > 0
                                ? ` · ${item.allBalancePeriods} 期`
                                : ''}
                            </>
                          ) : (
                            '数据不足（需要至少两期带里程的记录）'
                          )}
                        </div>
                      </td>
                      <td className="num">{fmtFuelRate(item.allRate)}</td>
                      <td className="num">
                        {item.allBalance === null ? (
                          '—'
                        ) : (
                          <span className={`badge ${item.allBalance >= 0 ? 'ok' : 'warn'}`}>
                            {fmtBalance(item.allBalance)}
                          </span>
                        )}
                      </td>
                      <td className="num">{fmtNumber(item.allDistance)} km</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="card-body">
            <div className="cell-sub">
              口径（按月录入）：<strong>本期里程</strong> = 本次里程 − 上期里程；
              <strong>平均油耗（升/公里）</strong> = 本期加油量 ÷ 本期里程，再按 Σ里程内加油量 ÷ Σ里程 汇总；
              <strong>结余（升）</strong> = 本期里程 × 车辆<strong>标准油耗</strong> − 本期加油量，
              <strong>正数 = 比标准省，负数 = 超支</strong>。平均值按里程加权，跑得多的月份权重更大。
              第一期没有上期里程（油量对应的里程未知），它的油量不计入油耗的分子分母，也不参与结余；
              未设标准油耗的车只有平均油耗。下表默认展示全部区间，随上方区间变化的「区间口径」
              见导出 Excel 的「油耗·区间」组。
              {fuelPerVehicle.length > TOP_N
                ? ` 只列里程最多的 ${TOP_N} 辆，导出 Excel 是全部车辆。`
                : ''}
            </div>
          </div>
        </div>
      </div>

      {/* 「合计」单独一张卡：三块口径不同（保费不随区间），并排写清楚比藏起来强 */}
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>区间支出合计</h3>
          <span className="cell-sub">{scopeLabel}</span>
        </div>
        <div className="card-body">
          <div className="stat-grid" style={{ marginBottom: 12 }}>
            <div className="stat">
              <div className="k">维保支出</div>
              <div className="v" style={{ fontSize: 20 }}>
                {fmtMoney(totals.cost)}
              </div>
            </div>
            <div className="stat">
              <div className="k">油料支出</div>
              <div className="v" style={{ fontSize: 20 }}>
                {fmtMoney(totals.fuelCost)}
              </div>
            </div>
            <div className="stat">
              <div className="k">合计（维保 + 油料）</div>
              <div className="v" style={{ fontSize: 22 }}>
                {fmtMoney(totals.grand)}
              </div>
            </div>
          </div>
          <div className="cell-sub">
            保费 {fmtMoney(totals.premium)}（{totals.policyCount} 张保单）是<strong>一年期的整笔支出</strong>，
            不随区间变化，因此<strong>不计入</strong>上面的合计 —— 并进来会让「这个月涨了」看起来像异常，
            实际只是续了一张保单。
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>口径说明</h3>
        </div>
        <div className="card-body">
          <ul className="plain-list">
            <li>维保金额取自记录的「费用 (元)」，未填写的按 0 计。</li>
            <li>
              油料金额取自加油记录的「金额 (元)」（即当月合计加油金额），未填按 0 计；
              「平均油价」是 <strong>Σ金额 ÷ Σ加油量</strong> 的派生值，不落库。
            </li>
            <li>
              平均油耗按<strong>月度台账</strong>算：一条记录 = 一辆车一个月的加油汇总，
              本月里程 = 本次里程读数 − 上期读数，平均油耗 = 本月加油量 ÷ 本月里程。
              多期汇总时按 <strong>Σ里程内加油量 ÷ Σ里程</strong>（里程加权），
              不是各期油耗的算术平均 —— 跑得多的月份天然权重更大。
              <strong>第一期没有上期里程</strong>，它的油量不计入分子也不计入分母
              （对应里程未知），所以「加油量」合计会略大于参与油耗计算的那部分，属正常。
            </li>
            <li>
              <strong>结余（升）</strong> = 本期里程 × 车辆标准油耗 − 本期加油量：
              <strong>正数 = 比标准省，负数 = 超支</strong>。标准油耗在「车辆管理」里按
              XX 升/公里维护；车没设这个字段，或有任何一期算不出里程，结余就留空显示「—」，
              <strong>绝不退化成 0</strong>（0 看起来像「刚好不赚不亏」）。
            </li>
            <li>
              保费取自保单的「保费 (元)」，一张保单算一笔整年支出；
              <strong>续保会新增一张保单，不是覆盖旧的那张</strong>，所以保费合计是逐年累加的。
              <strong>保费不计入「区间支出合计」</strong>，理由见那张卡片。
            </li>
            <li>
              区间一律按<strong>整月</strong>统计：「自定义区间」的起止日落在月中间也算整月
              —— 选 3 月 15 日 ~ 9 月 10 日，等于统计 3 月到 9 月这 7 个月。
              区间超过 {MAX_MONTH_COLUMNS} 个月时，趋势图只画最近 {MAX_MONTH_COLUMNS} 个月，
              上方合计与下方各维度仍按<strong>完整区间</strong>计算。
            </li>
            <li>同一笔金额会在不同维度里重复出现（按月、按站点、按车辆各算一次），跨维度求和会重复计数。</li>
            <li>「按站点」与「按车辆」都是按车辆<strong>当前</strong>档案归类的，属于当期视角而非历史快照。</li>
          </ul>
          <div className="cell-sub" style={{ marginTop: 12 }}>
            数据截至 {fmtDate(todayISO())}；统计区间 {scopeLabel}，
            维保记录共 {records.length} 条（区间内 {scoped.length} 条），
            加油记录共 {fuel.length} 条（区间内 {scopedFuel.length} 条）。
          </div>
        </div>
      </div>
    </>
  )
}
