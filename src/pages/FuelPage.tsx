import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  createFuel,
  deleteFuel,
  describeError,
  listFuel,
  listFuelBaselines,
  listVehicles,
  updateFuel,
  type FuelInput,
} from '../api/fleet'
import { useAuth } from '../auth/AuthContext'
import { AttachmentPanel, useAttachmentCounts } from '../components/AttachmentPanel'
import { IS_APK_LAYOUT } from '../layout'
import {
  Td,
  EmptyState,
  Field,
  Modal,
  PageHead,
  ReadOnlyNotice,
  Splash,
  useToast,
} from '../components/ui'
import { useLoader } from '../lib/hooks'
import {
  fmtDate,
  fmtMoney,
  fmtNumber,
  monthsAgoISO,
  numberOrNull,
  textOrNull,
  todayISO,
} from '../lib/format'
import {
  buildFuelPeriods,
  fmtBalance,
  fmtFuelRate,
  fmtFuelUnitPrice,
  fuelGapReason,
  isOdometerRegression,
  lastOdometerOf,
  odometerWarning,
  perKmToPer100,
} from '../lib/fuel'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import { FUEL_DEFAULT, FUEL_TYPES, type FuelRecord, type Vehicle } from '../types'

/**
 * 默认只从服务端取最近 12 个月。
 *
 * 与维保页同一个理由：一次 `select('*')` 拉全库会让手机端首屏越来越慢。
 * 注意：**合计与导出始终基于「当前范围」的全部记录**，不是当前这一屏 ——
 * 缩小范围只会少看到更早的数据，不会让数字算错。
 *
 * ⚠️ 例外：**平均油耗与结余要按「本期 vs 上期」算**，上期可能落在 12 个月之外。
 *    所以取数时要**额外补取窗口外每车的最近一条**当上期基线（见 load 里的
 *    `listFuelBaselines`），否则每年第一个月会出现「第一期没有上期里程」的假提示，
 *    窗口内最早那一期的结余也算不出来、连带结余合计偏小。
 */
const RECENT_MONTHS = 12

/** 表格一次渲染多少条：按月录入条数不多，100 条足够，仍然保留「显示更多」 */
const PAGE_STEP = 100

interface FormState {
  vehicle_id: string
  fuel_date: string
  fuel_type: string
  liters: string
  amount: string
  odometer_km: string
  note: string
}

const EMPTY_FORM: FormState = {
  vehicle_id: '',
  fuel_date: '',
  fuel_type: FUEL_DEFAULT,
  liters: '',
  amount: '',
  odometer_km: '',
  note: '',
}

function toForm(row: FuelRecord): FormState {
  return {
    vehicle_id: row.vehicle_id === null ? '' : String(row.vehicle_id),
    fuel_date: row.fuel_date ?? '',
    fuel_type: row.fuel_type ?? FUEL_DEFAULT,
    liters: row.liters === null ? '' : String(row.liters),
    amount: row.amount === null ? '' : String(row.amount),
    odometer_km: row.odometer_km === null ? '' : String(row.odometer_km),
    note: row.note ?? '',
  }
}

export function FuelPage() {
  const toast = useToast()
  const { isViewer } = useAuth()

  // 「最近 12 个月 / 全部年份」由服务端过滤（`fuel_date >= since`），不是前端筛
  const [scope, setScope] = useState<'recent' | 'all'>('recent')
  const since = useMemo(() => (scope === 'recent' ? monthsAgoISO(RECENT_MONTHS) : null), [scope])

  const load = useCallback(
    async (): Promise<{
      records: FuelRecord[]
      /** 窗口外每车最近一条，只给分期视图当上期用，不进列表 */
      baselines: FuelRecord[]
      vehicles: Vehicle[]
    }> => {
      // listFuel 内部会分批取完（服务端单次响应有上限，超出部分会被静默丢弃）
      const [records, vehicles] = await Promise.all([listFuel({ since }), listVehicles()])
      // 窗口内最早那一期的「上期」往往落在窗口外 —— 补取每车一条基线。
      // 必须等 records 到手才知道「哪些车需要基线」，所以这步串在中间；
      // 车少、每车一条主键级小查询，代价可以忽略。
      const baselines = since
        ? await listFuelBaselines(
            since,
            records.map((row) => row.vehicle_id).filter((id): id is number => id !== null),
          )
        : []
      return { records, baselines, vehicles }
    },
    [since],
  )
  const { data, loading, error, reload } = useLoader(load)

  const [keyword, setKeyword] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [editing, setEditing] = useState<FuelRecord | null>(null)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  /** 列表里点「附件」打开的那条记录；与 editing 分开，看小票不必进编辑态 */
  const [attachOf, setAttachOf] = useState<FuelRecord | null>(null)

  const vehicles = data?.vehicles ?? []
  const records = useMemo(() => data?.records ?? [], [data])
  const baselines = useMemo(() => data?.baselines ?? [], [data])

  const plateOf = useMemo(() => {
    const map = new Map<number, string>()
    for (const item of vehicles) map.set(item.id, item.plate_no)
    return map
  }, [vehicles])

  const vehicleById = useMemo(() => {
    const map = new Map<number, Vehicle>()
    for (const item of vehicles) map.set(item.id, item)
    return map
  }, [vehicles])

  /**
   * 车辆 → 标准油耗（升/公里）。
   *
   * 结余全靠它。`numeric` 列经云 SDK 可能是字符串，统一 `Number()` 一次；
   * 非正数当成「没设」（0 升/公里算出来的结余毫无意义）。
   */
  const standardOf = useMemo(() => {
    const map = new Map<number, number | null>()
    for (const item of vehicles) {
      const raw = item.standard_fuel === null ? NaN : Number(item.standard_fuel)
      map.set(item.id, Number.isFinite(raw) && raw > 0 ? raw : null)
    }
    return map
  }, [vehicles])

  /**
   * 分期视图：同车按时间排，一条记录 = 一期。
   *
   * ⚠️ **用全量 `records` 算，不是筛选后的 `rows`** ——
   * 本期里程要拿上期比，而筛选（关键字/日期区间）会把上期筛掉，
   * 那样子集里的第一期就会误报「没有上期里程」。
   */
  const periods = useMemo(
    () => buildFuelPeriods(records, standardOf, baselines),
    [records, standardOf, baselines],
  )
  const periodOf = useMemo(() => {
    const map = new Map<number, (typeof periods)[number]>()
    for (const p of periods) map.set(p.recordId, p)
    return map
  }, [periods])

  const rows = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return records.filter((row) => {
      // 时间区间为闭区间；fuel_date 是 YYYY-MM-DD 定长串，字典序即时间序，可直接比较
      if (dateFrom && row.fuel_date < dateFrom) return false
      if (dateTo && row.fuel_date > dateTo) return false
      if (!kw) return true
      const plate = row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '') : ''
      const card = row.vehicle_id ? (vehicleById.get(row.vehicle_id)?.fuel_card_no ?? '') : ''
      return [plate, card, row.fuel_type, row.note]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(kw))
    })
  }, [records, keyword, dateFrom, dateTo, plateOf, vehicleById])

  const rangeInvalid = Boolean(dateFrom && dateTo && dateFrom > dateTo)

  /**
   * ⚠️ `numeric` 经云 SDK 取回来是**字符串**，直接相加会变成字符串拼接。
   * 一律走 `Number(x ?? 0)`（与维保页同一个写法）。
   */
  const totalAmount = useMemo(
    () => rows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0),
    [rows],
  )
  const totalLiters = useMemo(
    () => rows.reduce((sum, row) => sum + Number(row.liters ?? 0), 0),
    [rows],
  )
  /** 当前筛选结果里的结余合计（只累加算得出的期） */
  const totalBalance = useMemo(() => {
    let sum = 0
    let n = 0
    for (const row of rows) {
      const p = periodOf.get(row.id)
      if (p && p.balance !== null) {
        sum += p.balance
        n += 1
      }
    }
    return { sum, n }
  }, [rows, periodOf])

  /**
   * 表格只渲染前 `visible` 条（数据本身是全量的）。
   * 筛选条件一变就回到第一屏 —— 否则「已显示 300 条」的进度会跟新结果错位。
   */
  const [visible, setVisible] = useState(PAGE_STEP)
  useEffect(() => {
    setVisible(PAGE_STEP)
  }, [keyword, dateFrom, dateTo, scope])

  const shown = useMemo(() => rows.slice(0, visible), [rows, visible])

  /* 附件条数只按**屏幕上这些行**取（与维保页同一取舍）：没显示出来的行也不需要角标，
     全量取 id 会在大数据量下变成十几个分批请求。hook 里带了 300ms 防抖。 */
  const attachIds = useMemo(() => shown.map((row) => row.id), [shown])
  const attachCounts = useAttachmentCounts('fuel_records', attachIds)

  // 历史记录里若存着下拉列表外的油种（归一前的旧值），把它补进选项，
  // 免得编辑旧数据时下拉框显示空白
  const fuelTypeOptions: string[] = [...FUEL_TYPES]
  if (form.fuel_type && !fuelTypeOptions.includes(form.fuel_type)) fuelTypeOptions.push(form.fuel_type)

  /**
   * 当前表单选中车辆「上一期」的里程读数，用来：
   *   ① 在里程输入框下面显示对照（上期 86,320 km · 2026-10-01）
   *   ② 判断本期输入是否倒退
   * 编辑态要排除自己那一条，否则编辑老记录时会一直提示「倒退」。
   */
  const previousOdometer = useMemo(() => {
    const id = Number(form.vehicle_id)
    if (!Number.isInteger(id) || id <= 0) return null
    return lastOdometerOf(records, id, editing?.id)
  }, [records, form.vehicle_id, editing])

  const odometerHint = odometerWarning(form.odometer_km, previousOdometer)

  /** 真的倒退了（而不是「没填」）—— 只有这种情况才用警示配色 */
  const odometerRegressed = isOdometerRegression(
    numberOrNull(form.odometer_km),
    previousOdometer?.km ?? null,
  )

  /** 本期选中车辆的标准油耗，表单里实时把「标准应耗 / 结余」算给用户看 */
  const formStandard = useMemo(() => {
    const id = Number(form.vehicle_id)
    if (!Number.isInteger(id) || id <= 0) return null
    return standardOf.get(id) ?? null
  }, [form.vehicle_id, standardOf])

  /** 表单里显示的油卡号：只读，取自车辆档案（记录上不再存副本） */
  const formCardNo = useMemo(() => {
    const id = Number(form.vehicle_id)
    if (!Number.isInteger(id) || id <= 0) return null
    return vehicleById.get(id)?.fuel_card_no ?? null
  }, [form.vehicle_id, vehicleById])

  /** 表单里的实时预览：本期里程 / 平均油耗 / 标准应耗 / 结余 */
  const preview = useMemo(() => {
    const km = numberOrNull(form.odometer_km)
    const liters = numberOrNull(form.liters)
    const distance =
      km !== null && previousOdometer && km > previousOdometer.km ? km - previousOdometer.km : null
    const rate = distance !== null && liters !== null && distance > 0 ? liters / distance : null
    const need = distance !== null && formStandard !== null ? distance * formStandard : null
    const balance = need !== null && liters !== null ? need - liters : null
    return { distance, rate, need, balance }
  }, [form.odometer_km, form.liters, previousOdometer, formStandard])

  /**
   * 同一个「车 + 月份」是否已经有记录了 —— 每月录一次，重复录入多半是手滑。
   * 只做**软提醒**（库里刻意没有唯一约束），不阻断保存。
   */
  const sameMonth = useMemo(() => {
    const id = Number(form.vehicle_id)
    const month = form.fuel_date ? form.fuel_date.slice(0, 7) : ''
    if (!Number.isInteger(id) || id <= 0 || !month) return null
    const hit = records.find(
      (row) => row.vehicle_id === id && row.fuel_date.slice(0, 7) === month && row.id !== editing?.id,
    )
    return hit ?? null
  }, [records, form.vehicle_id, form.fuel_date, editing])

  // 导出当前筛选后的结果，所见即所得
  const exportRows = () => {
    if (rows.length === 0) {
      toast.push('当前没有可导出的记录', 'error')
      return
    }
    downloadXlsx(`月度油料台账_${fileStamp()}.xlsx`, {
      sheetName: '月度油料台账',
      columns: [
        {
          header: '车牌号',
          width: 14,
          value: (row) =>
            row.vehicle_id === null ? '' : (plateOf.get(row.vehicle_id) ?? '车辆已删除'),
        },
        { header: '结算日期', width: 12, value: (row) => row.fuel_date },
        { header: '油种', width: 10, value: (row) => row.fuel_type },
        // 数值列一律标 numberFormat ⇒ 按真数字写。不标的话云 SDK 把 numeric 返成字符串，
        // 会落到文本分支：Excel 里既用不上数字格式、还标「数字存为文本」。
        { header: '当前里程 (km)', width: 14, value: (row) => row.odometer_km, numberFormat: 'integer' },
        { header: '本期里程 (km)', width: 14, value: (row) => periodOf.get(row.id)?.distance ?? null, numberFormat: 'integer' },
        { header: '加油量 (L)', width: 12, value: (row) => row.liters, numberFormat: 'money' },
        { header: '总金额 (元)', width: 14, value: (row) => row.amount, numberFormat: 'money' },
        { header: '平均单价 (元/升)', width: 16, value: (row) => periodOf.get(row.id)?.unitPrice ?? null, numberFormat: 'money' },
        { header: '平均油耗 (升/公里)', width: 18, value: (row) => periodOf.get(row.id)?.ratePerKm ?? null, numberFormat: 'money' },
        { header: '标准油耗 (升/公里)', width: 18, value: (row) => periodOf.get(row.id)?.standardPerKm ?? null, numberFormat: 'money' },
        { header: '结余 (升)', width: 12, value: (row) => periodOf.get(row.id)?.balance ?? null, numberFormat: 'money' },
        {
          header: '油卡号',
          width: 20,
          value: (row) => (row.vehicle_id ? (vehicleById.get(row.vehicle_id)?.fuel_card_no ?? '') : ''),
        },
        { header: '备注', width: 30, value: (row) => row.note },
      ],
      rows,
      notes: [
        '「月度油料台账」按月录入：一条记录 = 一辆车一个月的加油汇总。',
        '本期里程 = 本次里程读数 − 同一辆车上一期的里程读数。',
        '平均油耗 (升/公里) = 本期加油量 ÷ 本期里程；标准油耗取车辆档案里的设置。',
        '结余 (升) = 本期里程 × 标准油耗 − 本期加油量；正数 = 比标准省，负数 = 超支。',
        '「—」表示算不出来（第一期没有上期里程、缺里程、里程没涨、未设标准油耗）。',
        '油卡号取自车辆档案，不是记录上的副本。',
      ],
    })
    toast.push(`已导出 ${rows.length} 条记录`, 'ok')
  }

  const openCreate = () => {
    setEditing(null)
    const first = vehicles[0]
    setForm({
      ...EMPTY_FORM,
      fuel_date: todayISO(),
      vehicle_id: first ? String(first.id) : '',
    })
    setFormError(null)
    setOpen(true)
  }

  // 仪表盘「快捷录入」经 /#/fuel?new=1 跳来：读一次参数就开弹窗，随即清参数。
  // 依赖数组刻意不含 openCreate —— 只想在 URL 参数变化时触发。
  const [params, setParams] = useSearchParams()
  useEffect(() => {
    if (params.get('new') !== '1') return
    setParams({}, { replace: true })
    if (isViewer) return
    openCreate()
  }, [params, setParams, isViewer])

  const openEdit = (row: FuelRecord) => {
    setEditing(row)
    setForm(toForm(row))
    setFormError(null)
    setOpen(true)
  }

  const save = async () => {
    if (!form.vehicle_id) {
      setFormError('请选择车辆')
      return
    }
    // 日期必填 —— 与维保页、与导入路径（`requiredDate`，「有错一条不写」）同一口径。
    // 原先的 `|| todayISO()` 会在用户清空日期后静默按**今天**入库：加油台账的
    // 「本期 vs 上期」全靠日期排，记错一天就可能把两期算反，且用户毫不知情。
    if (!form.fuel_date) {
      setFormError('请选择加油日期')
      return
    }
    // 服务端**刻意没有 CHECK 约束**（自由文本风格），所以这些校验只能在前端做完。
    // 三项都必填：少任何一个，这一期的油耗/结余就废了，而月度台账的价值全在这两个数上。
    const km = numberOrNull(form.odometer_km)
    const liters = numberOrNull(form.liters)
    const amount = numberOrNull(form.amount)
    if (km === null || km <= 0) {
      setFormError('请填当前里程（里程表读数），它是算平均油耗与结余的地基')
      return
    }
    if (liters === null || liters <= 0) {
      setFormError('请填本期加油量（升）')
      return
    }
    if (amount === null || amount < 0) {
      setFormError('请填本期总金额（元）')
      return
    }
    const payload: FuelInput = {
      vehicle_id: Number(form.vehicle_id),
      fuel_date: form.fuel_date,
      fuel_type: form.fuel_type,
      liters,
      amount,
      odometer_km: km,
      note: textOrNull(form.note),
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        const changed = await updateFuel(editing.id, payload)
        if (!changed) throw new Error('该记录不存在或不属于当前账号，未做任何修改')
      } else {
        await createFuel(payload)
      }
      setOpen(false)
      await reload()
      toast.push(editing ? '油料记录已更新' : '油料记录已保存', 'ok')
    } catch (err) {
      setFormError(describeError(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (row: FuelRecord) => {
    const plate = row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆') : '车辆'
    if (!window.confirm(`确认删除 ${plate} 在 ${fmtDate(row.fuel_date)} 的油料记录？`)) return
    try {
      const removed = await deleteFuel(row.id)
      if (!removed) throw new Error('该记录不存在或不属于当前账号')
      await reload()
      toast.push('记录已删除', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    }
  }

  if (loading && !data) return <Splash text="正在加载月度油料台账…" />

  return (
    <>
      <PageHead
        title="油料管理"
        desc="线下纸质记录、每月录入一次：车号 / 日期 / 油种 / 当前里程 / 加油量 / 总金额，平均油耗与结余由系统算"
        actions={
          <>
            {/* 安卓版不带 Excel 导出：手机上本来也没有 Excel 可用，按钮只占位置。
                判定见 src/layout.ts（网页版下载照旧） */}
            {IS_APK_LAYOUT ? null : (
              <button className="btn ghost" onClick={exportRows} disabled={rows.length === 0}>
                导出 Excel
              </button>
            )}
            {isViewer ? null : (
              <button className="btn" onClick={openCreate} disabled={vehicles.length === 0}>
                + 新增记录
              </button>
            )}
          </>
        }
      />

      {error ? <div className="notice error">{error}</div> : null}

      {isViewer ? <ReadOnlyNotice what="全部车辆、驾驶员、保单、保养维修与油料记录" /> : null}

      {!isViewer && vehicles.length === 0 ? (
        <div className="notice error">请先在「车辆管理」中添加车辆，再登记油料记录。</div>
      ) : null}

      <div className="card">
        <div className="card-body">
          <div className="cell-sub" style={{ lineHeight: 1.9 }}>
            <strong>每月录一次</strong>：一条记录 = 一辆车一个月的加油汇总。系统按两期之间的里程差算——
            <br />
            <strong>平均油耗（升/公里）</strong> = 本期加油量 ÷ 本期里程；
            <strong>结余（升）</strong> = 本期里程 × <em>标准油耗</em> − 本期加油量
            （正数 = 比标准省，负数 = 超支）。本期里程 = 本次里程读数 − 上期读数。
            <br />
            标准油耗在<strong>车辆管理</strong>里按「升/公里」设置（如 0.12 = 12 升/百公里）；
            没设的车只显示平均油耗。算不出来的格子显示「—」，不会当成 0。
          </div>
        </div>
      </div>

      <div className="toolbar">
        <input
          className="input"
          placeholder="搜索车牌 / 油卡号 / 油种 / 备注"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <select
          className="select"
          value={scope}
          title="范围越小加载越快；合计与导出始终按当前范围的全部记录计算"
          onChange={(event) => setScope(event.target.value === 'all' ? 'all' : 'recent')}
        >
          <option value="recent">最近 {RECENT_MONTHS} 个月</option>
          <option value="all">全部年份</option>
        </select>
        <span className="cell-sub">时间区间</span>
        <input
          className="input date-field"
          type="date"
          value={dateFrom}
          max={dateTo || undefined}
          onChange={(event) => setDateFrom(event.target.value)}
        />
        <span className="cell-sub">至</span>
        <input
          className="input date-field"
          type="date"
          value={dateTo}
          min={dateFrom || undefined}
          onChange={(event) => setDateTo(event.target.value)}
        />
        {dateFrom || dateTo ? (
          <button
            className="btn ghost sm"
            onClick={() => {
              setDateFrom('')
              setDateTo('')
            }}
          >
            清除区间
          </button>
        ) : null}
        <span className="cell-sub">
          共 {rows.length} 条 · 合计 {fmtMoney(totalAmount)}
          {totalLiters > 0 ? ` · ${fmtNumber(totalLiters, 2)} L` : ''}
          {totalBalance.n > 0
            ? ` · 结余 ${fmtBalance(totalBalance.sum)} L（${totalBalance.n} 期）`
            : ''}
        </span>
      </div>

      {scope === 'recent' ? (
        <div className="cell-sub" style={{ margin: '-6px 0 12px' }}>
          当前只加载了 <strong>{since}</strong> 起的记录
          {rows.length >= PAGE_STEP ? `（屏幕上显示前 ${shown.length} 条）` : ''}。
          合计与导出按<strong>当前范围的全部记录</strong>计算，不是屏幕这一屏；
          要看更早的记录，把上面的范围切到「全部年份」。
        </div>
      ) : null}

      {rangeInvalid ? (
        <div className="notice error">起始日期晚于结束日期，请调整区间。</div>
      ) : null}

      <div className="card">
        {rows.length === 0 ? (
          <EmptyState
            text={
              records.length
                ? '没有匹配的记录'
                : scope === 'recent'
                  ? `最近 ${RECENT_MONTHS} 个月没有油料记录（可把范围切到「全部年份」看看）`
                  : '还没有油料记录'
            }
          />
        ) : (
          <div className="table-wrap table-cards">
            <table>
              <thead>
                <tr>
                  <th>日期</th>
                  <th>车号</th>
                  <th>油种</th>
                  <th className="num">当前里程 (km)</th>
                  <th className="num">本期里程 (km)</th>
                  <th className="num">加油量 (L)</th>
                  <th className="num">总金额 (元)</th>
                  <th className="num">平均单价 (元/升)</th>
                  <th className="num">平均油耗 (升/公里)</th>
                  <th className="num">结余 (L)</th>
                  <th>油卡号</th>
                  <th>附件</th>
                  {isViewer ? null : <th className="actions">操作</th>}
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => {
                  const p = periodOf.get(row.id)
                  const gap = p ? fuelGapReason(p) : null
                  return (
                    <tr key={row.id}>
                      <Td label="日期" heading>{fmtDate(row.fuel_date)}</Td>
                      <Td label="车号">
                        <strong>
                          {row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆已删除') : '—'}
                        </strong>
                      </Td>
                      <Td label="油种">
                        <span className="badge muted">{row.fuel_type}</span>
                      </Td>
                      <Td label="当前里程 (km)" className="num">{fmtNumber(row.odometer_km)}</Td>
                      <Td label="本期里程 (km)" className="num">
                        {p?.distance === null || p === undefined ? '—' : fmtNumber(p.distance)}
                      </Td>
                      <Td label="加油量 (L)" className="num">{fmtNumber(row.liters, 2)}</Td>
                      <Td label="总金额 (元)" className="num">{fmtMoney(row.amount)}</Td>
                      <Td label="平均单价 (元/升)" className="num">
                        {fmtFuelUnitPrice(p?.unitPrice ?? null)}
                      </Td>
                      <Td label="平均油耗 (升/公里)" className="num">
                        {fmtFuelRate(p?.ratePerKm ?? null)}
                        {p?.ratePerKm != null ? (
                          <span className="cell-sub" style={{ marginLeft: 6 }}>
                            ({fmtNumber(perKmToPer100(p.ratePerKm), 1)} L/100km)
                          </span>
                        ) : null}
                      </Td>
                      <Td label="结余 (L)" className="num">
                        {p?.balance === null || p === undefined ? (
                          gap ? (
                            <span className="cell-sub" title={gap}>
                              —
                            </span>
                          ) : (
                            '—'
                          )
                        ) : (
                          <span
                            className={`badge ${p.balance >= 0 ? 'ok' : 'warn'}`}
                            title={`标准应耗 ${fmtNumber(p.standardNeed, 2)} L`}
                          >
                            {fmtBalance(p.balance)}
                          </span>
                        )}
                      </Td>
                      <Td label="油卡号">
                        {row.vehicle_id ? (vehicleById.get(row.vehicle_id)?.fuel_card_no ?? '—') : '—'}
                      </Td>
                      <Td label="附件">
                        <button className="btn ghost sm" onClick={() => setAttachOf(row)}>
                          附件{attachCounts.get(row.id) ? ` (${attachCounts.get(row.id)})` : ''}
                        </button>
                      </Td>
                      {isViewer ? null : (
                        <Td label="操作" className="actions">
                          <button className="btn ghost sm" onClick={() => openEdit(row)}>
                            编辑
                          </button>{' '}
                          <button className="btn ghost sm" onClick={() => void remove(row)}>
                            删除
                          </button>
                        </Td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {/* 数据是全量的，只是没一次性铺到 DOM 里 —— 所以「显示更多」不影响合计与导出 */}
        {rows.length > shown.length ? (
          <div style={{ padding: '14px 18px', textAlign: 'center', borderTop: '1px solid var(--border)' }}>
            <button
              className="btn ghost"
              type="button"
              onClick={() => setVisible((n) => n + PAGE_STEP)}
            >
              显示更多（已显示 {shown.length} / {rows.length} 条）
            </button>
          </div>
        ) : null}
      </div>

      {open && !isViewer ? (
        <Modal
          title={editing ? '编辑油料记录' : '新增月度油料记录'}
          onClose={() => setOpen(false)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setOpen(false)} disabled={saving}>
                取消
              </button>
              <button className="btn" onClick={() => void save()} disabled={saving}>
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          }
        >
          {formError ? <div className="notice error">{formError}</div> : null}
          <div className="form-grid">
            <Field label="车号 *">
              <select
                className="select"
                value={form.vehicle_id}
                onChange={(event) => setForm({ ...form, vehicle_id: event.target.value })}
              >
                {vehicles.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.plate_no}
                    {item.model ? ` · ${item.model}` : ''}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="日期" hint="一般填该月月末">
              <input
                className="input"
                type="date"
                value={form.fuel_date}
                onChange={(event) => setForm({ ...form, fuel_date: event.target.value })}
              />
            </Field>
            <Field label="油种">
              <select
                className="select"
                value={form.fuel_type}
                onChange={(event) => setForm({ ...form, fuel_type: event.target.value })}
              >
                {fuelTypeOptions.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="油卡号" hint="取自车辆档案，在「车辆管理」里改">
              <input
                className="input"
                value={formCardNo ?? ''}
                readOnly
                placeholder="该车未登记油卡号"
              />
            </Field>
            <Field
              label="当前里程 (km) *"
              hint={
                previousOdometer
                  ? `上期 ${fmtNumber(previousOdometer.km)} km（${fmtDate(previousOdometer.date)}）`
                  : '这辆车还没有带里程的记录，本期是第一期'
              }
            >
              <input
                className="input"
                inputMode="decimal"
                value={form.odometer_km}
                onChange={(event) => setForm({ ...form, odometer_km: event.target.value })}
              />
            </Field>
            <Field label="加油量 (L) *" hint="本月合计加油升数">
              <input
                className="input"
                inputMode="decimal"
                value={form.liters}
                onChange={(event) => setForm({ ...form, liters: event.target.value })}
                placeholder="0.00"
              />
            </Field>
            <Field label="总金额 (元) *" hint="本月合计加油金额">
              <input
                className="input"
                inputMode="decimal"
                value={form.amount}
                onChange={(event) => setForm({ ...form, amount: event.target.value })}
                placeholder="0.00"
              />
            </Field>
            <Field label="备注" span>
              <textarea
                className="textarea"
                value={form.note}
                onChange={(event) => setForm({ ...form, note: event.target.value })}
                placeholder="发票号、异常情况等"
              />
            </Field>
          </div>

          {odometerHint ? (
            <div className={`notice ${odometerRegressed ? 'warn' : 'info'}`}>{odometerHint}</div>
          ) : null}

          {sameMonth ? (
            <div className="notice warn">
              {plateOf.get(Number(form.vehicle_id)) ?? '该车'}在 {sameMonth.fuel_date.slice(0, 7)} 已有一条记录
              （{fmtDate(sameMonth.fuel_date)}）。每月一般只录一次，确认不是重复录入？
            </div>
          ) : null}

          {/* 实时预览：让用户在保存前就看到这一期算出来的数 */}
          {preview.rate !== null || preview.balance !== null ? (
            <div className="notice info">
              本期里程 <strong>{fmtNumber(preview.distance, 0)} km</strong>
              {preview.rate !== null ? (
                <>
                  {' '}
                  · 平均油耗 <strong>{fmtFuelRate(preview.rate)}</strong> 升/公里（
                  {fmtNumber(perKmToPer100(preview.rate), 1)} L/100km）
                </>
              ) : null}
              {preview.balance !== null ? (
                <>
                  {' '}
                  · 结余 <strong>{fmtBalance(preview.balance)}</strong> 升（标准应耗{' '}
                  {fmtNumber(preview.need, 2)} 升）
                </>
              ) : formStandard === null ? (
                <> · 该车<strong>未设标准油耗</strong>，算不出结余（车辆管理里可设置）</>
              ) : null}
            </div>
          ) : null}

          {/* 附件要挂在已存在的行上（target_id 需要真实 id），新增态只提示保存后再来 */}
          {editing ? (
            <AttachmentPanel
              target="fuel_records"
              targetId={editing.id}
              canEdit={!isViewer}
              title="加油小票 / 发票"
            />
          ) : (
            <div className="notice info" style={{ marginTop: 14 }}>
              保存后可在「编辑」窗口或列表的「附件」里上传加油小票、发票等。
            </div>
          )}
        </Modal>
      ) : null}

      {attachOf ? (
        <Modal
          title={`${fmtDate(attachOf.fuel_date)} · ${attachOf.fuel_type} · 附件`}
          onClose={() => setAttachOf(null)}
        >
          <AttachmentPanel
            target="fuel_records"
            targetId={attachOf.id}
            canEdit={!isViewer}
            title="加油小票 / 发票"
          />
        </Modal>
      ) : null}
    </>
  )
}
