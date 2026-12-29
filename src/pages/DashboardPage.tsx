import { useCallback, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { listDrivers, listFuel, listInsurance, listMaintenance, listVehicles } from '../api/fleet'
import { useAuth } from '../auth/AuthContext'
import { EmptyState, KindBadge, PageHead, SiteBadge, Splash, StatusBadge } from '../components/ui'
import { useLoader } from '../lib/hooks'
import { daysUntil, fmtDate, fmtMoney, fmtNumber, fmtTenure, todayISO } from '../lib/format'
import { buildFuelPeriods, fmtBalance, fmtFuelRate, fuelOverruns } from '../lib/fuel'
import { fmtTireLife, tireStateByVehicle } from '../lib/tires'
import {
  INSURANCE_STATE_LABEL,
  INSURANCE_WARN_DAYS,
  insuranceDaysLabel,
  insuranceState,
  LICENSE_WARN_DAYS,
  licenseDaysLabel,
  licenseState,
  VEHICLE_STATUS_LABEL,
  type Driver,
  type InsurancePolicy,
  type MaintenanceRecord,
  type Vehicle,
  type VehicleStatus,
} from '../types'
import { fetchSites } from '../api/settings'
import { IS_APK_LAYOUT } from '../layout'
import { DEFAULT_VEHICLE_SITES, VEHICLE_STATUSES } from '../types'

/**
 * 仪表盘「保险到期提醒」列表的窗口。
 *
 * 刻意比 INSURANCE_WARN_DAYS（30 天，那是状态徽标 / 统计卡的口径）宽：
 * 徽标回答「现在算不算即将到期」，这张卡片是「提前打铃」—— 续保要走流程，得留缓冲。
 * 两个数字都印在界面上（统计卡写 30 天、卡片标题写 45 天），所以看起来不会对不上。
 */
const ALERT_WINDOW_DAYS = 45

/** 提醒卡片最多列几条，多了挤占首屏 */
const ALERT_LIMIT = 6

/**
 * 快捷录入入口：跳到对应页并带 ?new=1，页面读到就自动弹新增表单。
 *
 * 只留**高频**的两个：加油与维保是日常隔三差五就要录的；车辆 / 保单 / 驾驶员
 * 是低频操作（一年才添几条），真要录就从各自列表页的新增按钮进。
 * 两个入口走 `.quick-grid.pair` 的「双大按钮」布局 —— 比之前 5 个塞 4 列
 * （桌面端必然空一格）干净得多。
 */
const QUICK_ENTRIES = [
  { to: '/fuel?new=1', label: '新增加油', icon: '⛽' },
  { to: '/maintenance?new=1', label: '新增维保', icon: '⚙' },
]

export function DashboardPage() {
  // 只读账号不能新增，快捷入口整块不渲染（服务端 RLS 本来也拦得住）
  const { isViewer } = useAuth()
  const load = useCallback(async () => {
    const [vehicles, policies, maintenance, drivers, fuel, sites] = await Promise.all([
      listVehicles(),
      listInsurance(),
      listMaintenance(),
      listDrivers(),
      // 全量取：轮胎寿命要靠**最早**那条换胎记录当起点（只取近 12 个月会把
      // 两年前那次换胎漏掉，寿命直接算成 0），超支提醒也顺带用同一份数据。
      listFuel(),
      // 站点名单（app_settings.sites）：「车辆状态分布」按它分列；
      // 读失败在 fetchSites 内部回退出厂默认，不会拖垮整页
      fetchSites(),
    ])
    return { vehicles, policies, maintenance, drivers, fuel, sites }
  }, [])

  const { data, loading, error } = useLoader(load)

  const plateOf = useMemo(() => {
    const map = new Map<number, string>()
    for (const item of data?.vehicles ?? []) map.set(item.id, item.plate_no)
    return map
  }, [data])

  const stats = useMemo(() => {
    const vehicles = data?.vehicles ?? []
    const policies = data?.policies ?? []
    const maintenance = data?.maintenance ?? []
    // ⚠️ 取月份必须走 todayISO()，**不能**用 `new Date().toISOString()` ——
    // 后者是 UTC，东八区每月 1 号 00:00–08:00 之间它还停在上个月，
    // 那时仪表盘显示的「本月维保支出」其实是上个月的数。
    const month = todayISO().slice(0, 7)
    const monthlyCost = maintenance
      .filter((row) => row.service_date.slice(0, 7) === month)
      .reduce((sum, row) => sum + Number(row.cost ?? 0), 0)
    const annualPremium = policies.reduce((sum, row) => sum + Number(row.premium ?? 0), 0)
    const states = policies.map((row) => insuranceState(daysUntil(row.expiry_date)))
    // 已投保的车辆数：有保单的车辆去重
    const insuredVehicles = new Set(
      policies.filter((row) => row.vehicle_id !== null).map((row) => row.vehicle_id as number),
    )
    return {
      vehicleTotal: vehicles.length,
      vehicleNormal: vehicles.filter((row) => row.status === '正常').length,
      policyTotal: policies.length,
      expiring: states.filter((state) => state === 'expiring').length,
      expired: states.filter((state) => state === 'expired').length,
      uninsured: vehicles.filter((row) => !insuredVehicles.has(row.id)).length,
      annualPremium,
      monthlyCost,
    }
  }, [data])

  const alerts = useMemo(() => {
    const list: { policy: InsurancePolicy; days: number }[] = []
    for (const policy of data?.policies ?? []) {
      const days = daysUntil(policy.expiry_date)
      if (days !== null && days < ALERT_WINDOW_DAYS) list.push({ policy, days })
    }
    return list.sort((a, b) => a.days - b.days).slice(0, ALERT_LIMIT)
  }, [data])

  /**
   * 驾驶证到期提醒。
   *
   * 窗口用 LICENSE_WARN_DAYS —— 与保险那张卡片不同，这里**不额外放宽**：
   * 驾驶员管理页的状态列就是 30 天口径，卡片与列表页保持一致，不引入第三个数字。
   * 到期日为 null 表示「长期有效」，日期比较不命中，自动不提醒（与列表页同口径）。
   */
  const licenseAlerts = useMemo(() => {
    const list: { driver: Driver; days: number }[] = []
    for (const driver of data?.drivers ?? []) {
      const days = daysUntil(driver.license_expiry)
      if (days !== null && days < LICENSE_WARN_DAYS) list.push({ driver, days })
    }
    return list.sort((a, b) => a.days - b.days).slice(0, ALERT_LIMIT)
  }, [data])

  const recentMaintenance = useMemo(() => (data?.maintenance ?? []).slice(0, 6), [data])

  /**
   * 「车辆状态分布」按院区分组，一列一个院区。
   *
   * 顺序由**管理员配置的站点名单**（`app_settings.sites`）决定：第 0 项在最左
   * （窄屏在最上），出厂名单是「本部院区在前、太白湖在后」。
   * 不依赖接口返回顺序 —— 后端没有 ORDER BY，返回顺序变了列表就会跳。
   * 窄屏 CSS 把两列退化成一列，此时 DOM 顺序就是名单顺序，
   * 正好是用户要的排法，不需要第二套排序逻辑。
   *
   * 站点的库列是**自由文本**（无 CHECK 约束，有人直接改库就可能冒出新值）：
   * 表外的站点各自追加一组排在最后，绝不因为「不在枚举里」就把车藏掉。
   * 空组也保留 —— 列位置永远对应院区，一眼能对上，比「没车就整列消失」好读。
   */
  const siteGroups = useMemo(() => {
    // 名单异常（读失败已被 fetchSites 兜底）再防御一层：空数组时仍按出厂默认分列
    const configured = (data?.sites?.length ? data.sites : DEFAULT_VEHICLE_SITES).map(
      (site) => site || DEFAULT_VEHICLE_SITES[0],
    )
    const bySite = new Map<string, Vehicle[]>()
    for (const site of configured) bySite.set(site, [])
    for (const row of data?.vehicles ?? []) {
      const site = row.site || configured[0]
      const bucket = bySite.get(site)
      if (bucket) bucket.push(row)
      else bySite.set(site, [row])
    }
    return [...bySite.entries()].map(([site, rows]) => ({ site, rows }))
  }, [data])

  /**
   * APK 端「车辆状态分布」可收起：每个院区一行，点标题展开/收起该院区的车辆明细。
   * 网页版不渲染折叠按钮（IS_APK_LAYOUT 编译期常量，产物里这段被摇掉），DOM 不变。
   *
   * 默认**全部收起** —— 仪表盘是概览，首屏只要看到各院区有多少车、几种状态；
   * 车辆清单属于「点开再看」的明细。展开状态用 Set 记站点名，名单变化时天然兼容
   * （新增站点默认收起，改名/删名不会残留无效 key）。
   */
  const [expandedSites, setExpandedSites] = useState<ReadonlySet<string>>(() => new Set())

  /**
   * APK 端仪表盘底部的三段「口径说明」默认收起，点下方链接才展开 ——
   * 手机上这三段长文字会占掉小半屏，概览页首屏只想看数字与提醒。
   * 网页版不渲染这个开关（IS_APK_LAYOUT 编译期常量 ⇒ 这段被摇掉），
   * 三段说明照旧直接输出，DOM 与以前完全一致。
   */
  const [notesExpanded, setNotesExpanded] = useState(false)

  const toggleSite = useCallback((site: string) => {
    setExpandedSites((prev) => {
      const next = new Set(prev)
      if (next.has(site)) next.delete(site)
      else next.add(site)
      return next
    })
  }, [])
  const allExpanded = siteGroups.length > 0 && siteGroups.every((g) => expandedSites.has(g.site))
  const toggleAll = useCallback(() => {
    setExpandedSites(allExpanded ? new Set() : new Set(siteGroups.map((g) => g.site)))
  }, [allExpanded, siteGroups])

  /** 每个院区按状态计数，收起时列头就能看出「正常/维修/备用各几辆」。 */
  const siteTally = useMemo(() => {
    const tally = new Map<string, Record<string, number>>()
    for (const { site, rows } of siteGroups) {
      const counts: Record<string, number> = {}
      for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1
      tally.set(site, counts)
    }
    return tally
  }, [siteGroups])

  const fuelRecords = useMemo(() => data?.fuel ?? [], [data])

  /** 车辆 → 标准油耗（升/公里）。结余全靠它；没设的车只算得出平均油耗。 */
  const standardOf = useMemo(() => {
    const map = new Map<number, number | null>()
    for (const row of data?.vehicles ?? []) {
      const raw = row.standard_fuel === null ? NaN : Number(row.standard_fuel)
      map.set(row.id, Number.isFinite(raw) && raw > 0 ? raw : null)
    }
    return map
  }, [data])

  /**
   * 油耗超支提醒（2.3 月度口径）。
   *
   * 口径：某车**最近一期**的结余 < 0，即「实际加油量 > 里程 × 标准油耗」。
   * 结余本身就是「比标准多烧了多少升」，所以不再设额外的倍数阈值 ——
   * 绝对值大小直接印在提醒里，轻重由用户自己判断。
   *
   * 为什么只看最近一期：月度台账的用途就是当月复盘，拿三个月前的超支
   * 天天提醒没有意义（而且历史期一改数据结论就变）。
   *
   * 只做页面显示，不做企业微信推送 —— 先跑稳再加（设计文档 §8 第 5 条）。
   */
  const fuelAlerts = useMemo(
    () =>
      fuelOverruns(buildFuelPeriods(fuelRecords, standardOf))
        .map((item) => ({ ...item, plate: plateOf.get(item.vehicleId) ?? '车辆已删除' }))
        .slice(0, ALERT_LIMIT),
    [fuelRecords, standardOf, plateOf],
  )

  // 每辆车最近一次保养（含当时的里程）。不依赖查询顺序，显式比日期更稳。
  const lastMaintenanceByVehicle = useMemo(() => {
    const map = new Map<number, MaintenanceRecord>()
    for (const row of data?.maintenance ?? []) {
      if (row.vehicle_id === null) continue
      const prev = map.get(row.vehicle_id)
      if (!prev || row.service_date > prev.service_date) map.set(row.vehicle_id, row)
    }
    return map
  }, [data])

  /**
   * 每辆车的两个轮位各用了多少（轮胎寿命）。
   *
   * ⭐ 起点选择在 lib/tires.ts 里：**每个轮位各取「最近一条覆盖到它的记录」**,
   * 所以一条「全部」的换胎记录会同时重置前轮与后轮。
   * 当前里程跨「维保 ∪ 油料」取日期最晚的那条读数 —— 系统里没有任何地方
   * 存着「这车现在多少公里」。
   *
   * 传的是全量记录（没传 since）：起点可能是一两年前那次换胎，截窗口会算错。
   */
  const tireStates = useMemo(
    () => tireStateByVehicle(data?.maintenance ?? [], data?.fuel ?? []),
    [data],
  )

  // 每辆车最近到期的保单剩余天数。一车可能有多个险种（交强险 / 商业险），
  // 取剩余天数最少的那张 —— 那才是需要盯的。口径与车辆管理列表的「最近到期」一致。
  const insuranceDaysByVehicle = useMemo(() => {
    const map = new Map<number, number>()
    for (const policy of data?.policies ?? []) {
      if (policy.vehicle_id === null) continue
      const days = daysUntil(policy.expiry_date)
      if (days === null) continue
      const prev = map.get(policy.vehicle_id)
      if (prev === undefined || days < prev) map.set(policy.vehicle_id, days)
    }
    return map
  }, [data])

  if (loading && !data) return <Splash text="正在汇总车队数据…" />

  return (
    <>
      <PageHead title="仪表盘" desc="车辆总量、保险到期与费用一览" />

      {error ? <div className="notice error">{error}</div> : null}

      {/* 手机上的主路径就是「点开就录」，把两个高频新增入口顶到最上面；桌面端也顺手 */}
      {!isViewer ? (
        <div className="card" style={{ marginBottom: 18 }}>
          <div className="card-body">
            <div className="quick-grid pair">
              {QUICK_ENTRIES.map((entry) => (
                <Link className="quick-btn" key={entry.to} to={entry.to}>
                  <i aria-hidden>{entry.icon}</i>
                  {entry.label}
                </Link>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <div className="stat-grid">
        <div className="stat">
          <div className="k">车辆总数</div>
          <div className="v">
            {stats.vehicleTotal}
            <small>辆 · 正常 {stats.vehicleNormal}</small>
          </div>
        </div>
        <div className="stat">
          <div className="k">保单总数</div>
          <div className="v">
            {stats.policyTotal}
            <small>张 · 未投保车辆 {stats.uninsured}</small>
          </div>
        </div>
        <div className="stat">
          <div className="k">即将到期（{INSURANCE_WARN_DAYS} 天内）</div>
          <div className="v" style={{ color: stats.expiring > 0 ? 'var(--warn-fg)' : undefined }}>
            {stats.expiring}
            <small>张</small>
          </div>
        </div>
        <div className="stat">
          <div className="k">已过期</div>
          <div className="v" style={{ color: stats.expired > 0 ? 'var(--danger-fg)' : undefined }}>
            {stats.expired}
            <small>张</small>
          </div>
        </div>
        <div className="stat">
          <div className="k">本月维保支出</div>
          <div className="v" style={{ fontSize: 22 }}>
            {fmtMoney(stats.monthlyCost)}
          </div>
        </div>
        <div className="stat">
          <div className="k">保单保费合计</div>
          <div className="v" style={{ fontSize: 22 }}>
            {fmtMoney(stats.annualPremium)}
          </div>
        </div>
      </div>

      {/* 两张提醒并排放最前 —— 打开系统最该先看到的就是「有什么要到期了」 */}
      <div className="grid-2">
        <div className="card">
          <div className="card-head">
            <h3>保险到期提醒（{ALERT_WINDOW_DAYS} 天内）</h3>
            <Link className="btn ghost sm" to="/insurance">
              保险管理
            </Link>
          </div>
          <div className="card-body">
            {alerts.length === 0 ? (
              <div className="cell-sub">{ALERT_WINDOW_DAYS} 天内没有保单到期。</div>
            ) : (
              <div className="alert-list">
                {alerts.map(({ policy, days }) => (
                  <div className="alert-item" key={policy.id}>
                    <div>
                      <div className="t">
                        {policy.vehicle_id ? (plateOf.get(policy.vehicle_id) ?? '车辆已删除') : '未指定车辆'}{' '}
                        · {policy.kind}
                      </div>
                      <div className="d">
                        到期日 {fmtDate(policy.expiry_date)}
                        {policy.insurer ? ` · ${policy.insurer}` : ''}
                      </div>
                    </div>
                    <span className={`badge ${days < 0 ? 'danger' : 'warn'}`}>
                      {days < 0 ? `已过期 ${-days} 天` : `剩 ${days} 天`}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 窗口用 LICENSE_WARN_DAYS，与驾驶员管理页的状态列同一口径，不另设数字 */}
        <div className="card">
          <div className="card-head">
            <h3>驾驶证到期提醒（{LICENSE_WARN_DAYS} 天内）</h3>
            <Link className="btn ghost sm" to="/drivers">
              驾驶员管理
            </Link>
          </div>
          <div className="card-body">
            {(data?.drivers ?? []).length === 0 ? (
              <div className="cell-sub">
                还没有驾驶员档案。
                <Link to="/drivers?new=1" style={{ marginLeft: 6 }}>
                  去录入
                </Link>
              </div>
            ) : licenseAlerts.length === 0 ? (
              <div className="cell-sub">{LICENSE_WARN_DAYS} 天内没有驾驶证到期。</div>
            ) : (
              <div className="alert-list">
                {licenseAlerts.map(({ driver, days }) => (
                  <div className="alert-item" key={driver.id}>
                    <div>
                      <div className="t">
                        {driver.name} · {driver.license_type}
                      </div>
                      <div className="d">到期日 {fmtDate(driver.license_expiry)}</div>
                    </div>
                    <span
                      className={`badge ${licenseState(days) === 'expired' ? 'danger' : 'warn'}`}
                    >
                      {licenseDaysLabel(days)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 用油超支（2.3 月度口径）。刻意只做「超支」不做「本月油费」——
          纯数字卡片不会让人采取任何行动，超支提醒才会。 */}
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>用油超支提醒</h3>
          <Link className="btn ghost sm" to="/fuel">
            油料管理
          </Link>
        </div>
        <div className="card-body">
          {fuelRecords.length === 0 ? (
            <div className="cell-sub">
              还没有加油记录。
              <Link to="/fuel?new=1" style={{ marginLeft: 6 }}>
                去录入
              </Link>
            </div>
          ) : fuelAlerts.length === 0 ? (
            <div className="cell-sub">
              最近一期没有超支。判定口径：每辆车按<strong>最近一期</strong>算 ——
              结余 = 里程 × 标准油耗 − 实际加油量，负数才算超支；
              车辆没设「标准油耗」，或本期/上期缺里程，都不参与判定。
            </div>
          ) : (
            <div className="alert-list">
              {fuelAlerts.map((item) => (
                <div className="alert-item" key={item.vehicleId}>
                  <div>
                    <div className="t">
                      {item.plate}
                      <span className="badge muted" style={{ marginLeft: 6 }}>
                        {item.date.slice(0, 7)}
                      </span>
                    </div>
                    <div className="d">
                      里程 {fmtNumber(item.distance)} km · 加油 {fmtNumber(item.liters)} L · 平均油耗{' '}
                      {fmtFuelRate(item.ratePerKm)} 升/公里（标准{' '}
                      {fmtFuelRate(item.standardPerKm)}）· 结余 {fmtBalance(item.balance)} L
                    </div>
                  </div>
                  <span className="badge danger">超支 {fmtNumber(Math.abs(item.balance))} L</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>最近维保记录</h3>
          <Link className="btn ghost sm" to="/maintenance">
            查看全部
          </Link>
        </div>
        {recentMaintenance.length === 0 ? (
          <EmptyState text="还没有维保记录" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>日期</th>
                  <th>车辆</th>
                  <th>类型</th>
                  <th className="num">费用</th>
                </tr>
              </thead>
              <tbody>
                {recentMaintenance.map((row) => (
                  <tr key={row.id}>
                    <td>{fmtDate(row.service_date)}</td>
                    <td>
                      <strong>
                        {row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆已删除') : '—'}
                      </strong>
                    </td>
                    <td>
                      <KindBadge kind={row.kind} />
                    </td>
                    <td className="num">{fmtMoney(row.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>车辆状态分布</h3>
          {IS_APK_LAYOUT ? (
            <div className="card-head-actions">
              {siteGroups.length > 0 && (
                <button type="button" className="btn ghost sm" onClick={toggleAll}>
                  {allExpanded ? '全部收起' : '全部展开'}
                </button>
              )}
              <Link className="btn ghost sm" to="/vehicles">
                车辆管理
              </Link>
            </div>
          ) : (
            <Link className="btn ghost sm" to="/vehicles">
              车辆管理
            </Link>
          )}
        </div>
        <div className="card-body">
          {(data?.vehicles ?? []).length === 0 ? (
            <div className="cell-sub">还没有车辆数据。</div>
          ) : (
            /* 桌面：左本部、右太白湖两列并排，方便对着看；≤980px 退化成单列，
               顺序仍是本部全部在前、太白湖全部在后（见 siteGroups 的注释）。
               APK 端：列头可点按收起/展开，默认全收起，列头直接显示状态分布计数。 */
            <div className="site-columns">
              {siteGroups.map(({ site, rows }) => {
                // 网页版永远展开（IS_APK_LAYOUT 编译期常量 ⇒ 这段分支被摇掉）
                const expanded = !IS_APK_LAYOUT || expandedSites.has(site)
                const counts = siteTally.get(site) ?? {}
                const summary = VEHICLE_STATUSES.filter((s) => counts[s])
                  .map((s) => `${s}${counts[s]}`)
                  .join(' · ')
                return (
                  <div className="site-col" key={site}>
                    {/* 列头就是院区名 —— 行内不再重复挂站点徽标（列宽只有一半，
                        省下的空间留给车牌与状态）。APK 上列头同时是折叠开关。 */}
                    {IS_APK_LAYOUT ? (
                      <button
                        type="button"
                        className="site-col-head site-col-toggle"
                        aria-expanded={expanded}
                        onClick={() => toggleSite(site)}
                      >
                        <span className="site-col-toggle-label">
                          <SiteBadge site={site} />
                          <span className="cell-sub">{rows.length} 辆</span>
                          {summary && <span className="site-col-summary">{summary}</span>}
                        </span>
                        <span className="site-col-chevron" aria-hidden="true">
                          {expanded ? '▾' : '▸'}
                        </span>
                      </button>
                    ) : (
                      <div className="site-col-head">
                        <SiteBadge site={site} />
                        <span className="cell-sub">{rows.length} 辆</span>
                      </div>
                    )}
                    {rows.length === 0 ? (
                      <div className="cell-sub">暂无车辆</div>
                    ) : expanded ? (
                      <div className="alert-list">
                        {rows.map((row) => {
                          const last = lastMaintenanceByVehicle.get(row.id)
                          const tireLife = fmtTireLife(tireStates.get(row.id))
                          return (
                            <div className="alert-item" key={row.id}>
                              <div>
                                <div className="t">{row.plate_no}</div>
                                <div className="d">{row.model ?? '未填写车型'}</div>
                                <div className="d">
                                  年限 {fmtTenure(row.purchase_date)} · 最近维保{' '}
                                  {last ? fmtDate(last.service_date) : '暂无记录'}
                                  {last && last.odometer_km !== null
                                    ? ` · 保养里程 ${fmtNumber(last.odometer_km)} km`
                                    : ''}
                                  {` · ${insuranceDaysLabel(insuranceDaysByVehicle.get(row.id) ?? null)}`}
                                </div>
                                {/* 轮胎寿命**单独一行**（排法 B，用户 2026-10-14 拍板）：
                                    两个轮位两条独立的尺，挤进上面那行会被截断看不清。
                                    一条换胎记录都没有时显示灰字「暂无记录」，而不是把整行藏掉 ——
                                    让管理员知道「这个功能有数据要补」。 */}
                                <div className="d">
                                  轮胎寿命{' '}
                                  {tireLife ? tireLife : <span className="cell-sub">暂无记录</span>}
                                </div>
                              </div>
                              <StatusBadge
                                value={row.status}
                                label={VEHICLE_STATUS_LABEL[row.status as VehicleStatus] ?? row.status}
                              />
                            </div>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/**
       * 底部三段「口径说明」：APP 端默认收起、点链接再展开；网页版原样直出。
       * 三段 JSX 抽成变量，两种布局共用同一份内容，避免两处维护漂移。
       * 网页版分支（!IS_APK_LAYOUT）在编译期确定为 true，APP 专属的那段被摇掉。
       */}
      {(() => {
        const notes = (
          <>
            <div className="cell-sub" style={{ marginTop: 14 }}>
              状态说明：保险与驾驶证同一套口径 —— {INSURANCE_STATE_LABEL.active} /{' '}
              {INSURANCE_STATE_LABEL.expiring}（{INSURANCE_WARN_DAYS} 天内） /{' '}
              {INSURANCE_STATE_LABEL.expired}，由到期日自动派生。上方「保险到期提醒」窗口更宽（
              {ALERT_WINDOW_DAYS} 天），是给续保流程留的提前量。
            </div>

            <div className="cell-sub" style={{ marginTop: 6 }}>
              用油口径（月度台账）：一条记录 = 某车某月的加油汇总。本期里程 = 本次里程读数 −
              上期里程读数；平均油耗 = 本期加油量 ÷ 本期里程；<strong>结余(升) = 本期里程 ×
              车辆标准油耗 − 本期加油量</strong>，正数是省油、负数是超支。标准油耗在「车辆管理」里按
              XX 升/公里维护。算不出的（首期、缺里程、里程没涨、车辆未设标准油耗）一律显示「—」，
              不退化成 0 —— 0 看起来像「这车不烧油」。另注：月度汇总把「本月加油量」当成
              「本月消耗量」，期末油箱存量会让单期数字略偏，长期互相抵消。
            </div>

            <div className="cell-sub" style={{ marginTop: 6 }}>
              轮胎寿命口径：只统计类型为「换胎」的记录。<strong>每个轮位各取最近一条覆盖到它的记录</strong>
              当起点（位置「全部」= 同时重置前轮和后轮，「前轮」「后轮」只重置各自那条线）。
              已用里程 = 当前里程 − 起点里程，其中<strong>当前里程</strong>取「维保 ∪ 油料」里日期最晚的那条读数；
              已用时间从起点日期算到今天。里程（磨损）与时间（橡胶老化）是两条独立的尺，哪个先到盯哪个。
              缺起点里程、缺当前里程或里程倒退时显示「—」，不显示 0 或负数。
            </div>
          </>
        )
        if (!IS_APK_LAYOUT) return notes
        return (
          <div className="dash-notes">
            <button
              type="button"
              className="dash-notes-toggle"
              aria-expanded={notesExpanded}
              onClick={() => setNotesExpanded((v) => !v)}
            >
              {notesExpanded ? '收起说明' : '查看口径说明'}
              <span className="site-col-chevron" aria-hidden="true">
                {notesExpanded ? '▾' : '▸'}
              </span>
            </button>
            {notesExpanded ? notes : null}
          </div>
        )
      })()}
    </>
  )
}
