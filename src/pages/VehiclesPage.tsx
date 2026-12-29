import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  createVehicle,
  createVehicles,
  deleteVehicle,
  describeError,
  listInsurance,
  listMaintenance,
  listVehicles,
  updateVehicle,
  type VehicleInput,
} from '../api/fleet'
import { useAuth } from '../auth/AuthContext'
import { AttachmentPanel, useAttachmentCounts } from '../components/AttachmentPanel'
import { ImportDialog, downloadImportTemplate } from '../components/ImportDialog'
import { IS_APK_LAYOUT } from '../layout'
import {
  Td,
  Field,
  EmptyState,
  Modal,
  PageHead,
  ReadOnlyNotice,
  SiteBadge,
  Splash,
  StatusBadge,
  useToast,
} from '../components/ui'
import { useLoader } from '../lib/hooks'
import { daysUntil, fmtDate, fmtNumber, fmtTenure, numberOrNull, textOrNull } from '../lib/format'
import { perKmToPer100 } from '../lib/fuel'
import { vehicleImportTemplate, type ImportSpec } from '../lib/import-specs'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import {
  INSURANCE_STATE_LABEL,
  insuranceState,
  VEHICLE_STATUS_LABEL,
  type InsurancePolicy,
  type InsuranceState,
  type MaintenanceRecord,
  type Vehicle,
  type VehicleStatus,
} from '../types'
import { fetchSites } from '../api/settings'
import { defaultSite, siteOptions as buildSiteOptions } from '../lib/sites'

interface FormState {
  plate_no: string
  model: string
  site: string
  status: string
  purchase_date: string
  fuel_card_no: string
  standard_fuel: string
  note: string
}

const EMPTY_FORM: FormState = {
  plate_no: '',
  model: '',
  // 新增表单的默认站点在 openCreate() 里按名单第 1 项填（名单是运行时配置）
  site: '',
  status: '正常',
  purchase_date: '',
  fuel_card_no: '',
  standard_fuel: '',
  note: '',
}

function toForm(row: Vehicle, fallbackSite: string): FormState {
  return {
    plate_no: row.plate_no ?? '',
    model: row.model ?? '',
    // 站点列是 NOT NULL + 默认值，兜底只为防御直接改库造成的越界值
    site: row.site || fallbackSite,
    status: row.status ?? '正常',
    purchase_date: row.purchase_date ?? '',
    fuel_card_no: row.fuel_card_no ?? '',
    standard_fuel: row.standard_fuel === null ? '' : String(row.standard_fuel),
    note: row.note ?? '',
  }
}

/** 每辆车聚合出的保险概况：保单数 + 最近一张的到期日、剩余天数与派生状态 */
interface InsuranceBrief {
  count: number
  expiry: string | null
  days: number | null
  state: InsuranceState
}

/** 取每辆车最近一次保养记录的日期与当时里程（列表「最后保养日期 / 总里程」两列的数据来源） */
function latestMaintenanceOf(records: MaintenanceRecord[]): Map<number, MaintenanceRecord> {
  const map = new Map<number, MaintenanceRecord>()
  for (const row of records) {
    if (row.vehicle_id === null) continue
    const prev = map.get(row.vehicle_id)
    // 不依赖查询顺序，显式比日期更稳；同一天取 id 更大的那条
    if (!prev || row.service_date > prev.service_date || (row.service_date === prev.service_date && row.id > prev.id)) {
      map.set(row.vehicle_id, row)
    }
  }
  return map
}

export function VehiclesPage() {
  const toast = useToast()
  // 只读账号：服务端 RLS 已经挡死写操作，这里只是不把按钮摆出来
  const { isViewer } = useAuth()
  const load = useCallback(
    async (): Promise<{
      vehicles: Vehicle[]
      policies: InsurancePolicy[]
      maintenance: MaintenanceRecord[]
      sites: string[]
    }> => {
      // 站点名单（app_settings.sites）与业务数据并行取；读失败在 fetchSites
      // 内部回退出厂默认，不会拖垮整页
      const [vehicles, policies, maintenance, sites] = await Promise.all([
        listVehicles(),
        listInsurance(),
        listMaintenance(),
        fetchSites(),
      ])
      return { vehicles, policies, maintenance, sites }
    },
    [],
  )
  const { data, loading, error, reload } = useLoader(load)

  const [keyword, setKeyword] = useState('')
  const [editing, setEditing] = useState<Vehicle | null>(null)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  /** 列表里点「附件」打开的那条记录；与 editing 分开，看附件不必进编辑态 */
  const [attachOf, setAttachOf] = useState<Vehicle | null>(null)

  /** 列规格来自 lib/import-specs（与模板、单测同一份定义），这里只补写入函数与已有数据 */
  const importSpec = useMemo<ImportSpec<VehicleInput>>(
    () => ({
      ...vehicleImportTemplate(),
      bulk: createVehicles,
      single: createVehicle,
      // 跳过整行相同的重复数据用；车辆页手上的 data.vehicles 本就是全量，
      // 仍走一次现拉：导入是低频操作，宁可多一次请求也不依赖「页面上刚好加载全了」
      existing: listVehicles,
    }),
    [],
  )

  const rows = useMemo(() => {
    const list = data?.vehicles ?? []
    const kw = keyword.trim().toLowerCase()
    if (!kw) return list
    return list.filter((row) =>
      [row.plate_no, row.model, row.site, row.fuel_card_no, row.note]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(kw)),
    )
  }, [data, keyword])

  // 站点下拉选项 = 管理员配置的名单（app_settings.sites）+ 当前值（若不在名单里）。
  // 补当前值是防御直接改库造成的越界值：不补的话 <select> 渲染成空白，
  // 一保存就把原值改掉了（服务商那次踩过；lib/sites.ts 的 siteOptions 已封装）
  const sites = useMemo(() => data?.sites ?? [], [data])
  const siteOptions = useMemo(
    () => buildSiteOptions(sites, form.site),
    [sites, form.site],
  )

  const insuranceByVehicle = useMemo(() => {
    const map = new Map<number, InsuranceBrief>()
    for (const policy of data?.policies ?? []) {
      if (policy.vehicle_id === null) continue
      const days = daysUntil(policy.expiry_date)
      const prev = map.get(policy.vehicle_id)
      if (!prev) {
        map.set(policy.vehicle_id, {
          count: 1,
          expiry: policy.expiry_date,
          days,
          state: insuranceState(days),
        })
        continue
      }
      prev.count += 1
      // 只保留最近到期的一张作为该车的保险概览
      if (days !== null && (prev.days === null || days < prev.days)) {
        prev.expiry = policy.expiry_date
        prev.days = days
        prev.state = insuranceState(days)
      }
    }
    return map
  }, [data])

  // 每辆车最近一次保养：列表「最后保养日期」「总里程」两列自动取这里
  const lastMaintenance = useMemo(
    () => latestMaintenanceOf(data?.maintenance ?? []),
    [data],
  )

  // 附件条数按未筛选的车辆列表取（用筛选后的 rows 会让每次敲搜索框都重发请求）
  const attachIds = useMemo(() => (data?.vehicles ?? []).map((row) => row.id), [data])
  const attachCounts = useAttachmentCounts('vehicles', attachIds)

  const openCreate = () => {
    setEditing(null)
    // 默认站点 = 名单第 1 项（管理员在系统管理里「上移」即可改默认，与服务商同款）
    setForm({ ...EMPTY_FORM, site: defaultSite(sites) })
    setFormError(null)
    setOpen(true)
  }

  /*
   * 仪表盘「快捷录入」通过 /#/vehicles?new=1 跳过来，这里读一次参数就打开新增弹窗，
   * 然后立刻清掉参数 —— 否则用户关掉弹窗再刷新，会莫名其妙又弹出来。
   * 依赖数组刻意不含 openCreate：只想在 URL 参数变化时触发。
   */
  const [params, setParams] = useSearchParams()
  useEffect(() => {
    if (params.get('new') !== '1') return
    setParams({}, { replace: true })
    if (isViewer) return
    openCreate()
  }, [params, setParams, isViewer])

  // 导出当前筛选后的结果，所见即所得
  const exportRows = () => {
    if (rows.length === 0) {
      toast.push('当前没有可导出的车辆', 'error')
      return
    }
    downloadXlsx(`车辆台账_${fileStamp()}.xlsx`, {
      sheetName: '车辆台账',
      columns: [
        { header: '车牌号', width: 16, value: (row) => row.plate_no },
        { header: '车型', width: 20, value: (row) => row.model },
        { header: '油卡号', width: 20, value: (row) => row.fuel_card_no },
        // 单位是升/公里（0.12 = 12 升/百公里）；标 numberFormat ⇒ 按真数字写
        {
          header: '标准油耗 (升/公里)',
          width: 18,
          value: (row) => row.standard_fuel,
          numberFormat: 'money',
        },
        { header: '所属站点', width: 12, value: (row) => row.site },
        { header: '购置日期', width: 12, value: (row) => row.purchase_date },
        { header: '年限', width: 12, value: (row) => fmtTenure(row.purchase_date) },
        {
          header: '状态',
          width: 10,
          value: (row) => VEHICLE_STATUS_LABEL[row.status as VehicleStatus] ?? row.status,
        },
        {
          header: '最后保养日期',
          width: 14,
          value: (row) => lastMaintenance.get(row.id)?.service_date ?? '',
        },
        {
          header: '总里程 (km)',
          width: 12,
          value: (row) => lastMaintenance.get(row.id)?.odometer_km ?? null,
          numberFormat: 'integer',
        },
        {
          header: '保单数',
          width: 10,
          value: (row) => insuranceByVehicle.get(row.id)?.count ?? 0,
          numberFormat: 'integer',
        },
        {
          header: '保险状态',
          width: 12,
          value: (row) => {
            const brief = insuranceByVehicle.get(row.id)
            return brief ? INSURANCE_STATE_LABEL[brief.state] : '未投保'
          },
        },
        {
          header: '最近到期日',
          width: 14,
          value: (row) => insuranceByVehicle.get(row.id)?.expiry ?? '',
        },
        { header: '备注', width: 30, value: (row) => row.note },
      ],
      rows,
    })
    toast.push(`已导出 ${rows.length} 辆车`, 'ok')
  }

  const openEdit = (row: Vehicle) => {
    setEditing(row)
    setForm(toForm(row, defaultSite(sites)))
    setFormError(null)
    setOpen(true)
  }

  const save = async () => {
    if (!form.plate_no.trim()) {
      setFormError('车牌号必填')
      return
    }
    const payload: VehicleInput = {
      plate_no: form.plate_no.trim(),
      model: textOrNull(form.model),
      site: form.site,
      status: form.status,
      purchase_date: textOrNull(form.purchase_date),
      fuel_card_no: textOrNull(form.fuel_card_no),
      standard_fuel: numberOrNull(form.standard_fuel),
      note: textOrNull(form.note),
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        const changed = await updateVehicle(editing.id, payload)
        if (!changed) throw new Error('该车辆不存在或不属于当前账号，未做任何修改')
      } else {
        await createVehicle(payload)
      }
      setOpen(false)
      await reload()
      toast.push(editing ? '车辆信息已更新' : '车辆已添加', 'ok')
    } catch (err) {
      setFormError(describeError(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (row: Vehicle) => {
    if (!window.confirm(`确认删除车辆「${row.plate_no}」？同车的保单与保养记录会一并删除。`)) return
    try {
      const removed = await deleteVehicle(row.id)
      if (!removed) throw new Error('该车辆不存在或不属于当前账号')
      await reload()
      toast.push('车辆已删除', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    }
  }

  if (loading && !data) return <Splash text="正在加载车辆档案…" />

  return (
    <>
      <PageHead
        title="车辆管理"
        desc="登记车队车辆档案并跟踪状态；保险到期情况见「保险管理」，里程以保养记录为准"
        actions={
          <>
            {/* 安卓版不带 Excel 导入 / 模板 / 导出：手机上本来也没有 Excel 可用，
                这几个按钮只占位置。判定见 src/layout.ts（网页版下载照旧） */}
            {isViewer || IS_APK_LAYOUT ? null : (
              <>
                <button className="btn ghost" onClick={() => setImportOpen(true)}>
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
              <button className="btn" onClick={openCreate}>
                + 新增车辆
              </button>
            )}
          </>
        }
      />

      {error ? <div className="notice error">{error}</div> : null}

      {isViewer ? <ReadOnlyNotice what="全部车辆、驾驶员、保单与保养维修记录" /> : null}

      <div className="toolbar">
        <input
          className="input"
          placeholder="搜索车牌 / 车型 / 站点 / 备注"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <span className="cell-sub">共 {rows.length} 辆</span>
      </div>

      <div className="card">
        {rows.length === 0 ? (
          <EmptyState
            text={
              (data?.vehicles.length ?? 0) > 0
                ? '没有匹配的车辆'
                : isViewer
                  ? '还没有车辆'
                  : '还没有车辆，先添加第一辆吧'
            }
          />
        ) : (
          <div className="table-wrap table-cards">
            <table>
              <thead>
                <tr>
                  <th>车牌号</th>
                  <th>车型</th>
                  <th>所属站点</th>
                  <th className="num">年限</th>
                  <th>状态</th>
                  <th>最后保养日期</th>
                  <th className="num">总里程</th>
                  <th>保险</th>
                  <th>附件</th>
                  <th>备注</th>
                  {isViewer ? null : <th className="actions">操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const brief = insuranceByVehicle.get(row.id)
                  const last = lastMaintenance.get(row.id)
                  return (
                    <tr key={row.id}>
                      <Td label="车牌号" heading>
                        <strong>{row.plate_no}</strong>
                        {/* 油卡号挂在车牌下面而不是单开一列：车牌已经是卡片标题，
                            多一列会让本来就有 11 列的表在手机上更挤 */}
                        {row.fuel_card_no ? (
                          <div className="cell-sub">油卡 {row.fuel_card_no}</div>
                        ) : null}
                        {/* 标准油耗也挂在这里（同理：多一列会让 11 列的表在手机上更挤） */}
                        {row.standard_fuel !== null && Number(row.standard_fuel) > 0 ? (
                          <div className="cell-sub">
                            标准油耗 {fmtNumber(Number(row.standard_fuel), 3)} 升/公里
                          </div>
                        ) : null}
                      </Td>
                      <Td label="车型">{row.model ?? '—'}</Td>
                      <Td label="所属站点">
                        <SiteBadge site={row.site} />
                      </Td>
                      <Td label="年限" className="num">{fmtTenure(row.purchase_date)}</Td>
                      <Td label="状态">
                        <StatusBadge value={row.status} label={VEHICLE_STATUS_LABEL[row.status as VehicleStatus] ?? row.status} />
                      </Td>
                      <Td label="最后保养日期">{last ? fmtDate(last.service_date) : '—'}</Td>
                      <Td label="总里程" className="num">
                        {last && last.odometer_km !== null ? `${fmtNumber(last.odometer_km)} km` : '—'}
                      </Td>
                      <Td label="保险">
                        {brief ? (
                          <>
                            <StatusBadge value={brief.state} label={INSURANCE_STATE_LABEL[brief.state]} />
                            <div className="cell-sub">
                              {brief.count} 张
                              {brief.days !== null
                                ? brief.days < 0
                                  ? ` · 最近逾期 ${-brief.days} 天`
                                  : ` · 最近 ${brief.days} 天后到期`
                                : ''}
                            </div>
                          </>
                        ) : (
                          <span className="badge danger">未投保</span>
                        )}
                      </Td>
                      <Td label="附件">
                        <button className="btn ghost sm" onClick={() => setAttachOf(row)}>
                          附件{attachCounts.get(row.id) ? ` (${attachCounts.get(row.id)})` : ''}
                        </button>
                      </Td>
                      <Td label="备注" className="cell-sub">{row.note ?? '—'}</Td>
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
      </div>

      {open && !isViewer ? (
        <Modal
          title={editing ? `编辑车辆 · ${editing.plate_no}` : '新增车辆'}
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
            <Field label="车牌号 *">
              <input
                className="input"
                value={form.plate_no}
                onChange={(event) => setForm({ ...form, plate_no: event.target.value })}
                placeholder="鲁H·12345"
              />
            </Field>
            <Field label="车型">
              <input
                className="input"
                value={form.model}
                onChange={(event) => setForm({ ...form, model: event.target.value })}
                placeholder="江铃全顺"
              />
            </Field>
            <Field label="所属站点">
              <select
                className="select"
                value={form.site}
                onChange={(event) => setForm({ ...form, site: event.target.value })}
              >
                {siteOptions.map((site) => (
                  <option key={site} value={site}>
                    {site}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="状态">
              <select
                className="select"
                value={form.status}
                onChange={(event) => setForm({ ...form, status: event.target.value })}
              >
                {Object.entries(VEHICLE_STATUS_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="购置日期">
              <input
                className="input"
                type="date"
                value={form.purchase_date}
                onChange={(event) => setForm({ ...form, purchase_date: event.target.value })}
              />
            </Field>
            {/* 一车一卡 ⇒ 卡号挂在车辆上；油料页只读它（不再往每条记录上抄一份） */}
            <Field label="油卡号" hint="没有办卡就留空">
              <input
                className="input"
                value={form.fuel_card_no}
                onChange={(event) => setForm({ ...form, fuel_card_no: event.target.value })}
                placeholder="如：1000 0000 0000 0000"
              />
            </Field>
            {/* 标准油耗是月度油料「结余」的唯一依据：结余 = 本期里程 × 这个数 − 本期加油量。
                单位按用户要求用**升/公里**，同时把等价的百公里值显示出来，免得每次心算 */}
            <Field
              label="标准油耗 (升/公里)"
              hint={
                numberOrNull(form.standard_fuel) !== null
                  ? `≈ ${fmtNumber(perKmToPer100(numberOrNull(form.standard_fuel)), 1)} 升/百公里`
                  : '如 0.12（= 12 升/百公里）；留空则油料页不显示结余'
              }
            >
              <input
                className="input"
                inputMode="decimal"
                value={form.standard_fuel}
                onChange={(event) => setForm({ ...form, standard_fuel: event.target.value })}
                placeholder="0.12"
              />
            </Field>
            <Field label="备注" span>
              <textarea
                className="textarea"
                value={form.note}
                onChange={(event) => setForm({ ...form, note: event.target.value })}
                placeholder="车况、责任人等补充信息"
              />
            </Field>
          </div>
          {/* 附件要挂在已存在的行上（target_id 需要真实 id），新增态只提示保存后再来 */}
          {editing ? (
            <AttachmentPanel
              target="vehicles"
              targetId={editing.id}
              canEdit={!isViewer}
              title="行驶证 / 车辆照片"
            />
          ) : (
            <div className="notice info" style={{ marginTop: 14 }}>
              保存后可在「编辑」窗口或列表的「附件」里上传行驶证、车辆照片等。
            </div>
          )}
        </Modal>
      ) : null}

      {attachOf ? (
        <Modal title={`${attachOf.plate_no} · 附件`} onClose={() => setAttachOf(null)}>
          <AttachmentPanel
            target="vehicles"
            targetId={attachOf.id}
            canEdit={!isViewer}
            title="行驶证 / 车辆照片"
          />
        </Modal>
      ) : null}

      {/* 安卓版不挂载导入弹窗（触发按钮也没有）：Rollup 能把整个组件摇掉，
          连模板生成那套代码都不进 APK */}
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
