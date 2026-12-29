import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  createMaintenance,
  createMaintenances,
  deleteMaintenance,
  describeError,
  listMaintenance,
  listVehicles,
  updateMaintenance,
  type MaintenanceInput,
} from '../api/fleet'
import { fetchVendors } from '../api/settings'
import { useAuth } from '../auth/AuthContext'
import { AttachmentPanel, useAttachmentCounts } from '../components/AttachmentPanel'
import { ImportDialog, downloadImportTemplate } from '../components/ImportDialog'
import { IS_APK_LAYOUT } from '../layout'
import {
  Td,
  EmptyState,
  Field,
  KindBadge,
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
import { maintenanceImportTemplate, type ImportSpec } from '../lib/import-specs'
import { fmtTireCell, tireCountForPosition, tireCountOf } from '../lib/tires'
// `vendorOptions` 以别名引入：本文件里同名局部变量负责「本轮表单实际要渲染的选项」
import { defaultVendor, vendorOptions as buildVendorOptions } from '../lib/vendors'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import {
  DEFAULT_MAINTENANCE_VENDORS,
  MAINTENANCE_KINDS,
  TIRE_KIND,
  TIRE_POSITION_DEFAULT,
  TIRE_POSITIONS,
  type MaintenanceRecord,
  type Vehicle,
} from '../types'

/**
 * 默认只从服务端取最近 12 个月。
 *
 * 维保记录是五张业务表里最会按年无限增长的（一个月几十条很正常），
 * 一次 `select('*')` 拉全库会让手机端首屏越来越慢。
 * 注意：**合计与导出始终基于「当前范围」的全部记录**，不是当前这一屏 ——
 * 所以缩小范围只会少看到更早的数据，不会让数字算错。
 */
const RECENT_MONTHS = 12

/** 表格一次渲染多少条：手机上几百行 DOM 会明显拖慢滚动，先给一屏多一点 */
const PAGE_STEP = 100

interface FormState {
  vehicle_id: string
  kind: string
  service_date: string
  odometer_km: string
  cost: string
  vendor: string
  handler: string
  /**
   * 轮胎位置：只在类型 =「换胎」时显示与保存（见 save 里的清理）。
   *
   * ⚠️ 这里**没有** `tire_count` —— 条数完全由轮位派生（前/后轮 = 2、全部 = 4，
   * 见 `lib/tires.ts` 的 `tireCountForPosition`）。做成独立字段迟早会和位置对不上，
   * 所以界面上只读显示、保存时现算。
   */
  tire_position: string
  note: string
}

/**
 * 空白表单。`vendor` 这里先给出厂默认值，**真正打开弹窗时会被名单第一项覆盖**
 * （见 `openCreate`）—— 名单由管理员在系统管理里维护，模块加载时还读不到。
 */
const EMPTY_FORM: FormState = {
  vehicle_id: '',
  kind: '保养',
  service_date: '',
  odometer_km: '',
  cost: '',
  vendor: DEFAULT_MAINTENANCE_VENDORS[0],
  handler: '',
  tire_position: TIRE_POSITION_DEFAULT,
  note: '',
}

/**
 * 把一条记录填进表单。
 *
 * `fallbackVendor` 是名单里的第一家：编辑一条**没填过服务商**的旧记录时，
 * 下拉框总得有个落点（原来是硬编码常量的第一项，现在名单可配，所以由调用方传进来）。
 */
function toForm(row: MaintenanceRecord, fallbackVendor: string): FormState {
  return {
    vehicle_id: row.vehicle_id === null ? '' : String(row.vehicle_id),
    kind: row.kind ?? '保养',
    service_date: row.service_date ?? '',
    odometer_km: row.odometer_km === null ? '' : String(row.odometer_km),
    cost: row.cost === null ? '' : String(row.cost),
    vendor: row.vendor ?? fallbackVendor,
    handler: row.handler ?? '',
    // 非换胎的行库里可能留着历史值（类型改过），照样读出来，保存时按新类型决定是否落库
    tire_position: row.tire_position ?? TIRE_POSITION_DEFAULT,
    note: row.note ?? '',
  }
}

export function MaintenancePage() {
  const toast = useToast()
  const { isViewer } = useAuth()

  // 「最近 12 个月 / 全部年份」由服务端过滤（`service_date >= since`），不是前端筛
  const [scope, setScope] = useState<'recent' | 'all'>('recent')
  const since = useMemo(() => (scope === 'recent' ? monthsAgoISO(RECENT_MONTHS) : null), [scope])

  const load = useCallback(
    async (): Promise<{
      records: MaintenanceRecord[]
      vehicles: Vehicle[]
      vendors: string[]
    }> => {
      // listMaintenance 内部会分批取完（服务端单次响应有上限，超出部分会被静默丢弃）
      // 服务商名单跟着一起取：它存在 app_settings 里，谁都能读，顺路并行、不额外排队。
      // 管理员改完名单后，本页重新加载（或刷新）即可看到新选项。
      const [records, vehicles, vendors] = await Promise.all([
        listMaintenance({ since }),
        listVehicles(),
        fetchVendors(),
      ])
      return { records, vehicles, vendors }
    },
    [since],
  )
  const { data, loading, error, reload } = useLoader(load)

  const [keyword, setKeyword] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [editing, setEditing] = useState<MaintenanceRecord | null>(null)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  /** 列表里点「附件」打开的那条记录；与 editing 分开，看发票不必进编辑态 */
  const [attachOf, setAttachOf] = useState<MaintenanceRecord | null>(null)

  // ⚠️ 必须 useMemo 固定引用：`openCreate` 依赖 `vehicles`，而 `data?.vehicles ?? []`
  //    在 data 未到位时每次渲染都产出新数组（新引用）⇒ useCallback 的依赖每帧都变、
  //    稳定化白做，下面那个「等数据再开弹窗」的 effect 会反复重跑。
  const vehicles = useMemo(() => data?.vehicles ?? [], [data])
  /** 服务商名单：`fetchVendors` 内部已兜底，这里必然是「至少出厂默认那一项」 */
  const vendors = useMemo(() => data?.vendors ?? [], [data])
  const vendorDefault = useMemo(() => defaultVendor(vendors), [vendors])
  const plateOf = useMemo(() => {
    const map = new Map<number, string>()
    for (const item of vehicles) map.set(item.id, item.plate_no)
    return map
  }, [vehicles])

  // 导入时靠车牌号反查车辆 id（用户填的是车牌，不是主键）
  const vehicleByPlate = useMemo(() => {
    const map = new Map<string, Vehicle>()
    for (const item of vehicles) map.set(item.plate_no.trim(), item)
    return map
  }, [vehicles])

  /**
   * 列规格来自 lib/import-specs；车牌 → 车辆的映射由页面提供，这里只补写入函数。
   * 「日期」在规格里是必填 —— 这是历史台账，静默按导入当天记账会让里程与保养周期的推算全错。
   */
  const importSpec = useMemo<ImportSpec<MaintenanceInput>>(
    () => ({
      ...maintenanceImportTemplate(vehicleByPlate),
      bulk: createMaintenances,
      single: createMaintenance,
      // ⚠️ 必须**不带 since**（全量）：本页默认只加载最近 12 个月，
      // 拿手上那份去比对会把 12 个月前的重复行当成新数据写进去
      existing: () => listMaintenance(),
    }),
    [vehicleByPlate],
  )

  const rows = useMemo(() => {
    const list = data?.records ?? []
    const kw = keyword.trim().toLowerCase()
    return list.filter((row) => {
      // 时间区间为闭区间；service_date 是 YYYY-MM-DD 定长串，字典序即时间序，可直接比较
      if (dateFrom && row.service_date < dateFrom) return false
      if (dateTo && row.service_date > dateTo) return false
      if (!kw) return true
      const plate = row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '') : ''
      return [plate, row.kind, row.vendor, row.handler, row.tire_position, row.note]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(kw))
    })
  }, [data, keyword, dateFrom, dateTo, plateOf])

  const rangeInvalid = Boolean(dateFrom && dateTo && dateFrom > dateTo)

  const totalCost = useMemo(
    () => rows.reduce((sum, row) => sum + Number(row.cost ?? 0), 0),
    [rows],
  )

  /**
   * 表格只渲染前 `visible` 条（数据本身是全量的）。
   *
   * 筛选条件一变就回到第一屏 —— 否则「已显示 300 条」的进度会跟新结果错位，
   * 用户会以为筛选没生效。
   */
  const [visible, setVisible] = useState(PAGE_STEP)
  useEffect(() => {
    setVisible(PAGE_STEP)
  }, [keyword, dateFrom, dateTo, scope])

  const shown = useMemo(() => rows.slice(0, visible), [rows, visible])

  /* 附件条数只按**屏幕上这些行**取：维保是全站唯一可能上几千条的表，
     全量取 id 会变成十几个分批请求；而且没显示出来的行也不需要角标。
     筛选变化会改 id 列表，所以 hook 里带了 300ms 防抖。 */
  const attachIds = useMemo(() => shown.map((row) => row.id), [shown])
  const attachCounts = useAttachmentCounts('maintenance_records', attachIds)

  /* 服务商下拉：名单来自 app_settings（管理员在「系统管理 → 服务商」维护），
     再补上「本条记录里存着的那个值」——历史记录可能存着已被移出名单的服务商，
     不补的话 <select> 匹配不到 option 会静默显示第一项，一保存就把原值改掉。 */
  const vendorSelectOptions = buildVendorOptions(vendors, form.vendor)

  // 轮胎位置同理（库里同样没有 CHECK 约束）
  const tirePositionOptions: string[] = [...TIRE_POSITIONS]
  if (form.tire_position && !tirePositionOptions.includes(form.tire_position)) {
    tirePositionOptions.push(form.tire_position)
  }

  // 导出当前筛选后的结果，所见即所得
  const exportRows = () => {
    if (rows.length === 0) {
      toast.push('当前没有可导出的记录', 'error')
      return
    }
    downloadXlsx(`保养维修台账_${fileStamp()}.xlsx`, {
      sheetName: '保养维修',
      columns: [
        { header: '日期', width: 12, value: (row) => row.service_date },
        {
          header: '车牌号',
          width: 14,
          value: (row) =>
            row.vehicle_id === null ? '' : (plateOf.get(row.vehicle_id) ?? '车辆已删除'),
        },
        { header: '类型', width: 8, value: (row) => row.kind },
        // 与导入模板的列名一致（「导出 → 改一改 → 导回来」走得通）。
        // 两列在非换胎行留空 —— 空单元格比「—」更适合 Excel（不污染数值/筛选）。
        // 数量走 tireCountOf：库里没填就按位置补，与列表显示、表单三处保持同一个数
        { header: '轮胎位置', width: 12, value: (row) => (row.kind === TIRE_KIND ? (row.tire_position ?? TIRE_POSITION_DEFAULT) : '') },
        { header: '轮胎数量', width: 10, value: (row) => tireCountOf(row), numberFormat: 'integer' },
        { header: '里程 (km)', width: 12, value: (row) => row.odometer_km, numberFormat: 'integer' },
        { header: '费用 (元)', width: 12, value: (row) => row.cost, numberFormat: 'money' },
        { header: '服务商', width: 22, value: (row) => row.vendor },
        { header: '经办人', width: 12, value: (row) => row.handler },
        { header: '项目', width: 30, value: (row) => row.note },
      ],
      rows,
    })
    toast.push(`已导出 ${rows.length} 条记录`, 'ok')
  }

  const openCreate = useCallback(() => {
    setEditing(null)
    setForm({
      ...EMPTY_FORM,
      service_date: todayISO(),
      vehicle_id: vehicles[0] ? String(vehicles[0].id) : '',
      // 默认服务商 = 名单第一项（管理员在系统管理里「上移」即可改默认）
      vendor: vendorDefault,
    })
    setFormError(null)
    setOpen(true)
  }, [vehicles, vendorDefault])

  // 仪表盘「快捷录入」经 /#/maintenance?new=1 跳来：读一次参数就开弹窗，随即清参数。
  const [params, setParams] = useSearchParams()
  useEffect(() => {
    if (params.get('new') !== '1') return
    if (isViewer) {
      setParams({}, { replace: true })
      return
    }
    // ⚠️ **必须等 data 到位**（即服务商名单到手）再清参数、再开弹窗。
    //    页面是「全新挂载」进来的：data === null 时 vendors = [] ⇒ vendorDefault = ''
    //    ⇒ 表单以空服务商打开，而 <select value=""> 匹配不到任何 option 时浏览器会
    //    **静默显示第一项** —— 用户看着已选好、直接保存，库里服务商却是空的。
    //    （这正是当年 VehiclesPage 车辆下拉那个「显示与写库不一致」的坑，换了个入口。）
    if (!data) return
    setParams({}, { replace: true })
    openCreate()
  }, [params, setParams, isViewer, data, openCreate])

  const openEdit = (row: MaintenanceRecord) => {
    setEditing(row)
    setForm(toForm(row, vendorDefault))
    setFormError(null)
    setOpen(true)
  }

  const save = async () => {
    if (!form.vehicle_id) {
      setFormError('请选择车辆')
      return
    }
    // 日期必填 —— 与导入路径（`requiredDate`，「有错一条不写」）保持同一口径。
    // 原先这里是 `form.service_date || todayISO()`，清空后静默按**今天**入库：
    // 用户不知情，还会把保养周期的推算整体带偏。
    if (!form.service_date) {
      setFormError('请选择日期')
      return
    }
    const isTire = form.kind === TIRE_KIND
    const payload: MaintenanceInput = {
      vehicle_id: Number(form.vehicle_id),
      kind: form.kind,
      service_date: form.service_date,
      odometer_km: numberOrNull(form.odometer_km),
      cost: numberOrNull(form.cost),
      vendor: textOrNull(form.vendor),
      handler: textOrNull(form.handler),
      // ⚠️ 非换胎必须显式送 null：类型从「换胎」改回「保养」时，如果这里还带着旧的
      // 轮胎位置，寿命计算就会把一条保养记录当成轮胎起点，静默算错。
      tire_position: isTire ? form.tire_position || TIRE_POSITION_DEFAULT : null,
      // 条数**不来自表单**（界面上是只读的），现按轮位算：前/后轮 = 2、全部 = 4
      tire_count: isTire ? tireCountForPosition(form.tire_position) : null,
      note: textOrNull(form.note),
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        const changed = await updateMaintenance(editing.id, payload)
        if (!changed) throw new Error('该记录不存在或不属于当前账号，未做任何修改')
      } else {
        await createMaintenance(payload)
      }
      setOpen(false)
      await reload()
      toast.push(editing ? '维保记录已更新' : '维保记录已保存', 'ok')
    } catch (err) {
      setFormError(describeError(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (row: MaintenanceRecord) => {
    const plate = row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆') : '车辆'
    if (!window.confirm(`确认删除 ${plate} 在 ${fmtDate(row.service_date)} 的${row.kind}记录？`)) return
    try {
      const removed = await deleteMaintenance(row.id)
      if (!removed) throw new Error('该记录不存在或不属于当前账号')
      await reload()
      toast.push('记录已删除', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    }
  }

  if (loading && !data) return <Splash text="正在加载维保台账…" />

  return (
    <>
      <PageHead
        title="保养维修"
        desc="归集车辆的保养、维修、年检、事故与换胎费用"
        actions={
          <>
            {/* 安卓版不带 Excel 导入 / 模板 / 导出：手机上本来也没有 Excel 可用，
                这几个按钮只占位置。判定见 src/layout.ts（网页版下载照旧） */}
            {isViewer || IS_APK_LAYOUT ? null : (
              <>
                <button
                  className="btn ghost"
                  onClick={() => setImportOpen(true)}
                  disabled={vehicles.length === 0}
                >
                  导入 Excel
                </button>
                <button className="btn ghost" onClick={() => downloadImportTemplate(importSpec)}>
                  下载模板 Excel
                </button>
              </>
            )}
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

      {isViewer ? <ReadOnlyNotice what="全部车辆、驾驶员、保单与保养维修记录" /> : null}

      {!isViewer && vehicles.length === 0 ? (
        <div className="notice error">请先在「车辆管理」中添加车辆，再登记维保记录。</div>
      ) : null}

      <div className="toolbar">
        <input
          className="input"
          placeholder="搜索车牌 / 类型 / 服务商 / 经办人"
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
          共 {rows.length} 条 · 合计 {fmtMoney(totalCost)}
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
              data?.records.length
                ? '没有匹配的记录'
                : scope === 'recent'
                  ? `最近 ${RECENT_MONTHS} 个月没有维保记录（可把范围切到「全部年份」看看）`
                  : '还没有维保记录'
            }
          />
        ) : (
          <div className="table-wrap table-cards wide-table">
            <table>
              <thead>
                <tr>
                  <th>日期</th>
                  <th>车辆</th>
                  <th>类型</th>
                  <th>轮胎</th>
                  <th className="num">里程 (km)</th>
                  <th className="num">费用</th>
                  <th>服务商</th>
                  <th>经办人</th>
                  <th>项目</th>
                  <th className="col-attach">附件</th>
                  {isViewer ? null : <th className="actions">操作</th>}
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => (
                  <tr key={row.id}>
                    <Td label="日期" heading>{fmtDate(row.service_date)}</Td>
                    <Td label="车辆">
                      <strong>{row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆已删除') : '—'}</strong>
                    </Td>
                    <Td label="类型">
                      <KindBadge kind={row.kind} />
                    </Td>
                    <Td label="轮胎">{fmtTireCell(row)}</Td>
                    <Td label="里程 (km)" className="num">{fmtNumber(row.odometer_km)}</Td>
                    <Td label="费用" className="num">{fmtMoney(row.cost)}</Td>
                    <Td label="服务商" className="col-vendor" title={row.vendor ?? undefined}>
                      {row.vendor ?? '—'}
                    </Td>
                    {/* 经办人姓名最多 3 字，列宽给 3em 足够；title 兜住超长值 */}
                    <Td label="经办人" className="col-handler" title={row.handler ?? undefined}>
                      {row.handler ?? '—'}
                    </Td>
                    {/* 项目列尽量宽：把其它列省下的宽度都给它，title 看全文 */}
                    <Td label="项目" className="cell-sub col-note" title={row.note ?? undefined}>
                      {row.note ?? '—'}
                    </Td>
                    {/* 附件列只留「附件 + 数量」几个字符，去掉括号空格 */}
                    <Td label="附件" className="col-attach">
                      <button className="btn ghost sm" title="查看附件" onClick={() => setAttachOf(row)}>
                        附件{attachCounts.get(row.id) ? attachCounts.get(row.id) : ''}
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
                ))}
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
          title={editing ? '编辑维保记录' : '新增维保记录'}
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
            <Field label="车辆 *">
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
            <Field label="类型">
              <select
                className="select"
                value={form.kind}
                onChange={(event) => setForm({ ...form, kind: event.target.value })}
              >
                {MAINTENANCE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
            </Field>
            {/* 只在「换胎」时出现。位置跟着类型走，切走就收起；值仍留在表单里
                （切回来不用重填），保存时由 save() 决定落不落库。 */}
            {form.kind === TIRE_KIND ? (
              <>
                <Field label="轮胎位置">
                  <select
                    className="select"
                    value={form.tire_position}
                    onChange={(event) => setForm({ ...form, tire_position: event.target.value })}
                  >
                    {/* 库里没 CHECK，历史值可能不在选项里 —— 补进去，免得编辑老数据时变成空白 */}
                    {tirePositionOptions.map((position) => (
                      <option key={position} value={position}>
                        {position}
                      </option>
                    ))}
                  </select>
                </Field>
                {/* 条数**由轮位决定**，只读（同「油卡号」取自车辆档案的做法）。
                    用户 2026-10-14：「前轮后轮自动填 2 且不让修改，全部自动填 4 且不让更改」 */}
                <Field label="轮胎数量 (条)" hint="按轮胎位置自动确定：前轮 / 后轮 = 2 条，全部 = 4 条">
                  <input
                    className="input"
                    value={String(tireCountForPosition(form.tire_position))}
                    readOnly
                  />
                </Field>
              </>
            ) : null}
            <Field label="日期" hint="必填">
              <input
                className="input"
                type="date"
                value={form.service_date}
                onChange={(event) => setForm({ ...form, service_date: event.target.value })}
              />
            </Field>
            <Field label="当时里程 (km)">
              <input
                className="input"
                inputMode="decimal"
                value={form.odometer_km}
                onChange={(event) => setForm({ ...form, odometer_km: event.target.value })}
              />
            </Field>
            <Field label="费用 (元)">
              <input
                className="input"
                inputMode="decimal"
                value={form.cost}
                onChange={(event) => setForm({ ...form, cost: event.target.value })}
                placeholder="0.00"
              />
            </Field>
            <Field label="服务商" hint="名单由管理员在「系统管理 → 服务商」里维护">
              <select
                className="select"
                value={form.vendor}
                onChange={(event) => setForm({ ...form, vendor: event.target.value })}
              >
                {/* 当前值不在名单里（含冷启动时名单还没到）时先给一个空占位项：
                    `<select value="">` 匹配不到任何 option 时浏览器会**静默显示第一项**，
                    用户看着已选好、直接保存，库里服务商却是空的。 */}
                {form.vendor ? null : <option value="">请选择服务商</option>}
                {vendorSelectOptions.map((vendor) => (
                  <option key={vendor} value={vendor}>
                    {vendor}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="经办人">
              <input
                className="input"
                value={form.handler}
                onChange={(event) => setForm({ ...form, handler: event.target.value })}
                placeholder="送修 / 验收人"
              />
            </Field>
            {/* 界面叫「项目」，库里仍是 maintenance_records.note —— 只改显示名，不动列名 */}
            <Field label="项目" span>
              <textarea
                className="textarea"
                value={form.note}
                onChange={(event) => setForm({ ...form, note: event.target.value })}
                placeholder="更换项目、发票号等"
              />
            </Field>
          </div>
          {/* 附件要挂在已存在的行上（target_id 需要真实 id），新增态只提示保存后再来 */}
          {editing ? (
            <AttachmentPanel
              target="maintenance_records"
              targetId={editing.id}
              canEdit={!isViewer}
              title="维修发票 / 结算单"
            />
          ) : (
            <div className="notice info" style={{ marginTop: 14 }}>
              保存后可在「编辑」窗口或列表的「附件」里上传发票、结算单等。
            </div>
          )}
        </Modal>
      ) : null}

      {attachOf ? (
        <Modal
          title={`${fmtDate(attachOf.service_date)} · ${attachOf.kind} · 附件`}
          onClose={() => setAttachOf(null)}
        >
          <AttachmentPanel
            target="maintenance_records"
            targetId={attachOf.id}
            canEdit={!isViewer}
            title="维修发票 / 结算单"
          />
        </Modal>
      ) : null}

      {/* 安卓版不挂载导入弹窗（触发按钮也没有）：Rollup 能把 ImportDialog 这个
          组件连同整段导出/导入的 JSX 摇掉。
          ⚠️ 但**模板定义本身摇不掉** —— 上面那个 `importSpec` 的 useMemo 是无条件执行的，
          所以 `lib/import-specs` 里的表头字符串照样会进 APK（约几百字节的死重量）。
          核验 APK 时别把「轮胎位置 / 轮胎数量」列为「必须为 0」（见 apk-check-240.mjs）。 */}
      {importOpen && !isViewer && !IS_APK_LAYOUT ? (
        <ImportDialog
          spec={importSpec}
          onClose={() => setImportOpen(false)}
          onDone={() => void reload()}
        />
      ) : null}
    </>
  )
}
