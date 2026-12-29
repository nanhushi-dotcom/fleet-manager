import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  createInsurance,
  createInsurances,
  deleteInsurance,
  describeError,
  listInsurance,
  listVehicles,
  updateInsurance,
  type InsuranceInput,
} from '../api/fleet'
import { useAuth } from '../auth/AuthContext'
import { AttachmentPanel, useAttachmentCounts } from '../components/AttachmentPanel'
import { ImportDialog, downloadImportTemplate } from '../components/ImportDialog'
import { IS_APK_LAYOUT } from '../layout'
import {
  Td,
  EmptyState,
  Field,
  Modal,
  PageHead,
  ReadOnlyNotice,
  Splash,
  StatusBadge,
  useToast,
} from '../components/ui'
import { useLoader } from '../lib/hooks'
import { daysUntil, fmtDate, fmtMoney, numberOrNull, textOrNull } from '../lib/format'
import { insuranceImportTemplate, type ImportSpec } from '../lib/import-specs'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import {
  INSURANCE_KINDS,
  INSURANCE_STATE_LABEL,
  INSURANCE_WARN_DAYS,
  insuranceState,
  type InsurancePolicy,
  type Vehicle,
} from '../types'

interface FormState {
  vehicle_id: string
  kind: string
  insurer: string
  policy_no: string
  start_date: string
  expiry_date: string
  premium: string
  contact: string
  note: string
}

const EMPTY_FORM: FormState = {
  vehicle_id: '',
  kind: '交强险',
  insurer: '',
  policy_no: '',
  start_date: '',
  expiry_date: '',
  premium: '',
  contact: '',
  note: '',
}

function toForm(row: InsurancePolicy): FormState {
  return {
    vehicle_id: row.vehicle_id === null ? '' : String(row.vehicle_id),
    kind: row.kind ?? '交强险',
    insurer: row.insurer ?? '',
    policy_no: row.policy_no ?? '',
    start_date: row.start_date ?? '',
    expiry_date: row.expiry_date ?? '',
    premium: row.premium === null ? '' : String(row.premium),
    contact: row.contact ?? '',
    note: row.note ?? '',
  }
}

export function InsurancePage() {
  const toast = useToast()
  const { isViewer } = useAuth()
  const load = useCallback(
    async (): Promise<{ policies: InsurancePolicy[]; vehicles: Vehicle[] }> => {
      const [policies, vehicles] = await Promise.all([listInsurance(), listVehicles()])
      return { policies, vehicles }
    },
    [],
  )
  const { data, loading, error, reload } = useLoader(load)

  const [keyword, setKeyword] = useState('')
  const [stateFilter, setStateFilter] = useState('all')
  const [editing, setEditing] = useState<InsurancePolicy | null>(null)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  /** 列表里点「附件」打开的那条保单；与 editing 分开，看扫描件不必进编辑态 */
  const [attachOf, setAttachOf] = useState<InsurancePolicy | null>(null)

  const vehicles = data?.vehicles ?? []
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

  /** 列规格来自 lib/import-specs；车牌 → 车辆的映射由页面提供，这里只补写入函数 */
  const importSpec = useMemo<ImportSpec<InsuranceInput>>(
    () => ({
      ...insuranceImportTemplate(vehicleByPlate),
      bulk: createInsurances,
      single: createInsurance,
      // 跳过整行相同的重复数据用（现拉一次全量，不依赖页面上已加载的那份）
      existing: listInsurance,
    }),
    [vehicleByPlate],
  )

  // 每条保单带出剩余天数与派生状态，避免在渲染里反复算
  const decorated = useMemo(
    () =>
      (data?.policies ?? []).map((row) => {
        const days = daysUntil(row.expiry_date)
        return { row, days, state: insuranceState(days) }
      }),
    [data],
  )

  // 附件条数按未筛选的保单取（用筛选后的 rows 会让每次敲搜索框都重发请求）
  const attachIds = useMemo(() => (data?.policies ?? []).map((row) => row.id), [data])
  const attachCounts = useAttachmentCounts('insurance_policies', attachIds)

  const rows = useMemo(() => {
    let list = decorated
    if (stateFilter !== 'all') list = list.filter((item) => item.state === stateFilter)
    const kw = keyword.trim().toLowerCase()
    if (!kw) return list
    return list.filter((item) => {
      const plate = item.row.vehicle_id ? (plateOf.get(item.row.vehicle_id) ?? '') : ''
      return [plate, item.row.kind, item.row.insurer, item.row.policy_no, item.row.contact, item.row.note]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(kw))
    })
  }, [decorated, keyword, stateFilter, plateOf])

  const summary = useMemo(() => {
    const total = rows.reduce((sum, item) => sum + Number(item.row.premium ?? 0), 0)
    return {
      count: rows.length,
      expiring: rows.filter((item) => item.state === 'expiring').length,
      expired: rows.filter((item) => item.state === 'expired').length,
      total,
    }
  }, [rows])

  // 历史记录里若存着已下线的险种，把它补进选项，免得编辑旧数据时下拉框显示空白
  const kindOptions: string[] = [...INSURANCE_KINDS]
  if (form.kind && !kindOptions.includes(form.kind)) kindOptions.push(form.kind)

  const openCreate = () => {
    setEditing(null)
    setForm({ ...EMPTY_FORM, vehicle_id: vehicles[0] ? String(vehicles[0].id) : '' })
    setFormError(null)
    setOpen(true)
  }

  // 仪表盘「快捷录入」经 /#/insurance?new=1 跳来：读一次参数就开弹窗，随即清参数。
  // 依赖数组刻意不含 openCreate —— 只想在 URL 参数变化时触发，而不是每次渲染都跑。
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
      toast.push('当前没有可导出的保单', 'error')
      return
    }
    downloadXlsx(`保单台账_${fileStamp()}.xlsx`, {
      sheetName: '保单台账',
      columns: [
        {
          header: '车牌号',
          width: 14,
          value: (item) =>
            item.row.vehicle_id === null ? '' : (plateOf.get(item.row.vehicle_id) ?? '车辆已删除'),
        },
        { header: '险种', width: 14, value: (item) => item.row.kind },
        { header: '保险公司', width: 20, value: (item) => item.row.insurer },
        // 保单号常见长数字串，必须保持文本，否则 Excel 会转成科学计数法
        { header: '保单号', width: 26, value: (item) => item.row.policy_no },
        { header: '起保日', width: 12, value: (item) => item.row.start_date },
        { header: '到期日', width: 12, value: (item) => item.row.expiry_date },
        { header: '剩余天数', width: 10, value: (item) => item.days, numberFormat: 'integer' },
        { header: '状态', width: 12, value: (item) => INSURANCE_STATE_LABEL[item.state] },
        { header: '保费 (元)', width: 12, value: (item) => item.row.premium, numberFormat: 'money' },
        { header: '联系人 / 电话', width: 20, value: (item) => item.row.contact },
        { header: '备注', width: 30, value: (item) => item.row.note },
      ],
      rows,
    })
    toast.push(`已导出 ${rows.length} 张保单`, 'ok')
  }

  const openEdit = (row: InsurancePolicy) => {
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
    if (!form.expiry_date) {
      setFormError('到期日期必填')
      return
    }
    const payload: InsuranceInput = {
      vehicle_id: Number(form.vehicle_id),
      kind: form.kind,
      insurer: textOrNull(form.insurer),
      policy_no: textOrNull(form.policy_no),
      start_date: textOrNull(form.start_date),
      expiry_date: form.expiry_date,
      premium: numberOrNull(form.premium),
      contact: textOrNull(form.contact),
      note: textOrNull(form.note),
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        const changed = await updateInsurance(editing.id, payload)
        if (!changed) throw new Error('该保单不存在或不属于当前账号，未做任何修改')
      } else {
        await createInsurance(payload)
      }
      setOpen(false)
      await reload()
      toast.push(editing ? '保单已更新' : '保单已登记', 'ok')
    } catch (err) {
      setFormError(describeError(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (row: InsurancePolicy) => {
    const plate = row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆') : '车辆'
    if (!window.confirm(`确认删除 ${plate} 的「${row.kind}」保单？`)) return
    try {
      const removed = await deleteInsurance(row.id)
      if (!removed) throw new Error('该保单不存在或不属于当前账号')
      await reload()
      toast.push('保单已删除', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    }
  }

  if (loading && !data) return <Splash text="正在加载保单…" />

  return (
    <>
      <PageHead
        title="保险管理"
        desc="按车辆登记各险种保单，到期前 30 天自动提醒"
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
                + 新增保单
              </button>
            )}
          </>
        }
      />

      {error ? <div className="notice error">{error}</div> : null}

      {isViewer ? <ReadOnlyNotice what="全部车辆、驾驶员、保单与保养维修记录" /> : null}

      {!isViewer && vehicles.length === 0 ? (
        <div className="notice error">请先在「车辆管理」中添加车辆，再登记保单。</div>
      ) : null}

      <div className="toolbar">
        <input
          className="input"
          placeholder="搜索车牌 / 险种 / 保险公司 / 保单号"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <select
          className="select"
          style={{ maxWidth: 150 }}
          value={stateFilter}
          onChange={(event) => setStateFilter(event.target.value)}
        >
          <option value="all">全部状态</option>
          <option value="active">有效</option>
          <option value="expiring">即将到期</option>
          <option value="expired">已过期</option>
        </select>
        <span className="cell-sub">
          共 {summary.count} 张 · 即将到期 {summary.expiring} · 已过期 {summary.expired} · 保费合计{' '}
          {fmtMoney(summary.total)}
        </span>
      </div>

      <div className="card">
        {rows.length === 0 ? (
          <EmptyState
            text={
              data?.policies.length
                ? '没有匹配的保单'
                : isViewer
                  ? '还没有保单'
                  : '还没有保单，先登记第一张吧'
            }
          />
        ) : (
          <div className="table-wrap table-cards">
            <table>
              <thead>
                <tr>
                  <th>车辆</th>
                  <th>险种</th>
                  <th>保险公司</th>
                  <th>保单号</th>
                  <th>起保日</th>
                  <th>到期日</th>
                  <th>状态</th>
                  <th className="num">保费</th>
                  <th>附件</th>
                  <th>备注</th>
                  {isViewer ? null : <th className="actions">操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ row, days, state }) => (
                  <tr key={row.id}>
                    <Td label="车辆" heading>
                      <strong>{row.vehicle_id ? (plateOf.get(row.vehicle_id) ?? '车辆已删除') : '—'}</strong>
                    </Td>
                    <Td label="险种">
                      <span className="badge muted">{row.kind}</span>
                    </Td>
                    <Td label="保险公司">
                      {row.insurer ?? '—'}
                      {row.contact ? <div className="cell-sub">{row.contact}</div> : null}
                    </Td>
                    <Td label="保单号" className="cell-sub">{row.policy_no ?? '—'}</Td>
                    <Td label="起保日">{fmtDate(row.start_date)}</Td>
                    <Td label="到期日">
                      {fmtDate(row.expiry_date)}
                      {days !== null ? (
                        <div className="cell-sub">
                          {days < 0 ? `已过期 ${-days} 天` : `剩 ${days} 天`}
                        </div>
                      ) : null}
                    </Td>
                    <Td label="状态">
                      <StatusBadge value={state} label={INSURANCE_STATE_LABEL[state]} />
                    </Td>
                    <Td label="保费" className="num">{fmtMoney(row.premium)}</Td>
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {open && !isViewer ? (
        <Modal
          title={editing ? '编辑保单' : '新增保单'}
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
            <Field label="险种">
              <select
                className="select"
                value={form.kind}
                onChange={(event) => setForm({ ...form, kind: event.target.value })}
              >
                {kindOptions.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="保险公司">
              <input
                className="input"
                value={form.insurer}
                onChange={(event) => setForm({ ...form, insurer: event.target.value })}
                placeholder="人保 / 平安 / 太平洋"
              />
            </Field>
            <Field label="保单号">
              <input
                className="input"
                value={form.policy_no}
                onChange={(event) => setForm({ ...form, policy_no: event.target.value })}
              />
            </Field>
            <Field label="起保日期">
              <input
                className="input"
                type="date"
                value={form.start_date}
                onChange={(event) => setForm({ ...form, start_date: event.target.value })}
              />
            </Field>
            <Field label="到期日期 *" hint={`距到期不足 ${INSURANCE_WARN_DAYS} 天会在列表和仪表盘标红提醒`}>
              <input
                className="input"
                type="date"
                value={form.expiry_date}
                onChange={(event) => setForm({ ...form, expiry_date: event.target.value })}
              />
            </Field>
            <Field label="保费 (元)">
              <input
                className="input"
                inputMode="decimal"
                value={form.premium}
                onChange={(event) => setForm({ ...form, premium: event.target.value })}
                placeholder="0.00"
              />
            </Field>
            <Field label="联系人 / 电话">
              <input
                className="input"
                value={form.contact}
                onChange={(event) => setForm({ ...form, contact: event.target.value })}
              />
            </Field>
            <Field label="备注" span>
              <textarea
                className="textarea"
                value={form.note}
                onChange={(event) => setForm({ ...form, note: event.target.value })}
                placeholder="免赔额、险种条款要点等"
              />
            </Field>
          </div>
          {/* 附件要挂在已存在的行上（target_id 需要真实 id），新增态只提示保存后再来 */}
          {editing ? (
            <AttachmentPanel
              target="insurance_policies"
              targetId={editing.id}
              canEdit={!isViewer}
              title="保单扫描件"
            />
          ) : (
            <div className="notice info" style={{ marginTop: 14 }}>
              保存后可在「编辑」窗口或列表的「附件」里上传保单扫描件。
            </div>
          )}
        </Modal>
      ) : null}

      {attachOf ? (
        <Modal
          title={`${attachOf.kind}${attachOf.insurer ? ` · ${attachOf.insurer}` : ''} · 附件`}
          onClose={() => setAttachOf(null)}
        >
          <AttachmentPanel
            target="insurance_policies"
            targetId={attachOf.id}
            canEdit={!isViewer}
            title="保单扫描件"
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
