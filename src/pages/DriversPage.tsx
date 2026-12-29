import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  createDriver,
  createDrivers,
  deleteDriver,
  describeError,
  listDrivers,
  updateDriver,
  type DriverInput,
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
import { dateToMonth, daysUntil, fmtDate, fmtElapsed, fmtYearMonth, monthToDate, textOrNull } from '../lib/format'
import { driverImportTemplate, type ImportSpec } from '../lib/import-specs'
import { downloadXlsx, fileStamp } from '../lib/xlsx'
import {
  DRIVER_LICENSE_TYPES,
  EXPIRY_STATE_LABEL,
  LICENSE_WARN_DAYS,
  licenseDaysLabel,
  licenseState,
  type Driver,
} from '../types'

interface FormState {
  name: string
  /** `<input type="month">` 的 `YYYY-MM`；入库前由 monthToDate() 补成 `YYYY-MM-01` */
  birth_month: string
  license_type: string
  /** 到期日 `YYYY-MM-DD`；勾选长期后忽略，入库为 null */
  license_expiry: string
  /** 勾选 = 长期有效，license_expiry 存 null */
  license_longterm: boolean
  /** `<input type="date">` 的 `YYYY-MM-DD`，与库里的 date 列同格式，直接透传 */
  hire_date: string
  note: string
}

const EMPTY_FORM: FormState = {
  name: '',
  birth_month: '',
  license_type: DRIVER_LICENSE_TYPES[0],
  license_expiry: '',
  license_longterm: false,
  hire_date: '',
  note: '',
}

function toForm(row: Driver): FormState {
  return {
    name: row.name,
    birth_month: dateToMonth(row.birth_month),
    license_type: row.license_type || DRIVER_LICENSE_TYPES[0],
    license_expiry: row.license_expiry ?? '',
    license_longterm: row.license_expiry === null,
    hire_date: row.hire_date ?? '',
    note: row.note ?? '',
  }
}

export function DriversPage() {
  const toast = useToast()
  const { isViewer } = useAuth()
  const load = useCallback(() => listDrivers(), [])
  const { data, loading, error, reload } = useLoader(load)

  const [keyword, setKeyword] = useState('')
  const [stateFilter, setStateFilter] = useState('all')
  const [editing, setEditing] = useState<Driver | null>(null)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  /** 列表里点「附件」打开的那条记录；与 editing 分开，看附件不必进编辑态 */
  const [attachOf, setAttachOf] = useState<Driver | null>(null)

  /** 列规格来自 lib/import-specs（与模板、单测同一份定义），这里只补写入函数 */
  const importSpec = useMemo<ImportSpec<DriverInput>>(
    () => ({
      ...driverImportTemplate(),
      bulk: createDrivers,
      single: createDriver,
      // 跳过整行相同的重复数据用（现拉一次全量，不依赖页面上已加载的那份）
      existing: listDrivers,
    }),
    [],
  )

  // 每人带出剩余天数与派生状态，避免在渲染里反复算
  const decorated = useMemo(
    () =>
      (data ?? []).map((row) => {
        const days = daysUntil(row.license_expiry)
        return { row, days, state: licenseState(days) }
      }),
    [data],
  )

  const rows = useMemo(() => {
    let list = decorated
    if (stateFilter !== 'all') list = list.filter((item) => item.state === stateFilter)
    const kw = keyword.trim().toLowerCase()
    if (!kw) return list
    return list.filter((item) =>
      [item.row.name, item.row.license_type, item.row.note]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(kw)),
    )
  }, [decorated, keyword, stateFilter])

  const summary = useMemo(
    () => ({
      count: rows.length,
      expiring: rows.filter((item) => item.state === 'expiring').length,
      expired: rows.filter((item) => item.state === 'expired').length,
    }),
    [rows],
  )

  // 附件条数按**未筛选**的 data 取：用筛选后的 rows 会让每次敲搜索框都重发一次请求
  const attachIds = useMemo(() => (data ?? []).map((row) => row.id), [data])
  const attachCounts = useAttachmentCounts('drivers', attachIds)

  // 历史数据里若存着已下线的准驾车型，补进选项，免得编辑旧记录时下拉框显示空白
  const licenseOptions: string[] = [...DRIVER_LICENSE_TYPES]
  if (form.license_type && !licenseOptions.includes(form.license_type)) {
    licenseOptions.push(form.license_type)
  }

  const openCreate = () => {
    setEditing(null)
    setForm(EMPTY_FORM)
    setFormError(null)
    setOpen(true)
  }

  // 仪表盘「快捷录入」经 /#/drivers?new=1 跳来：读一次参数就开弹窗，随即清参数。
  // 依赖数组刻意不含 openCreate —— 只想在 URL 参数变化时触发。
  const [params, setParams] = useSearchParams()
  useEffect(() => {
    if (params.get('new') !== '1') return
    setParams({}, { replace: true })
    if (isViewer) return
    openCreate()
  }, [params, setParams, isViewer])

  const openEdit = (row: Driver) => {
    setEditing(row)
    setForm(toForm(row))
    setFormError(null)
    setOpen(true)
  }

  // 导出当前筛选后的结果，所见即所得
  const exportRows = () => {
    if (rows.length === 0) {
      toast.push('当前没有可导出的驾驶员', 'error')
      return
    }
    downloadXlsx(`驾驶员台账_${fileStamp()}.xlsx`, {
      sheetName: '驾驶员台账',
      columns: [
        { header: '姓名', width: 14, value: (item) => item.row.name },
        // 出生年月可能为空，空就写空单元格，不写「—」
        {
          header: '出生年月',
          width: 14,
          value: (item) => (item.row.birth_month ? fmtYearMonth(item.row.birth_month) : ''),
        },
        // 派生列紧挨着源列，方便逐行核对（车辆管理那边「购置日期 / 年限」也是这么排的）
        { header: '年龄', width: 14, value: (item) => fmtElapsed(item.row.birth_month) },
        { header: '准驾车型', width: 12, value: (item) => item.row.license_type },
        { header: '入职日期', width: 14, value: (item) => item.row.hire_date },
        { header: '入职时长', width: 14, value: (item) => fmtElapsed(item.row.hire_date) },
        { header: '驾驶证到期日', width: 14, value: (item) => item.row.license_expiry ?? '长期' },
        { header: '剩余天数', width: 10, value: (item) => item.days, numberFormat: 'integer' },
        { header: '状态', width: 12, value: (item) => EXPIRY_STATE_LABEL[item.state] },
        { header: '备注', width: 30, value: (item) => item.row.note },
      ],
      rows,
    })
    toast.push(`已导出 ${rows.length} 名驾驶员`, 'ok')
  }

  const save = async () => {
    if (!form.name.trim()) {
      setFormError('请填写姓名')
      return
    }
    if (!form.license_longterm && !form.license_expiry) {
      setFormError('请填写驾驶证到期时间，或勾选「长期」')
      return
    }
    // 选填，但填了就必须是合法的年月
    const birthMonth = form.birth_month ? monthToDate(form.birth_month) : null
    if (form.birth_month && !birthMonth) {
      setFormError('出生年月格式应为「年-月」')
      return
    }
    const payload: DriverInput = {
      name: form.name.trim(),
      birth_month: birthMonth,
      license_type: form.license_type,
      license_expiry: form.license_longterm ? null : form.license_expiry,
      hire_date: textOrNull(form.hire_date),
      note: textOrNull(form.note),
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        const changed = await updateDriver(editing.id, payload)
        if (!changed) throw new Error('该驾驶员不存在或不属于当前账号，未做任何修改')
      } else {
        await createDriver(payload)
      }
      setOpen(false)
      await reload()
      toast.push(editing ? '驾驶员已更新' : '驾驶员已登记', 'ok')
    } catch (err) {
      setFormError(describeError(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (row: Driver) => {
    if (!window.confirm(`确认删除驾驶员「${row.name}」？`)) return
    try {
      const removed = await deleteDriver(row.id)
      if (!removed) throw new Error('该驾驶员不存在或不属于当前账号')
      await reload()
      toast.push('驾驶员已删除', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    }
  }

  if (loading && !data) return <Splash text="正在加载驾驶员…" />

  return (
    <>
      <PageHead
        title="驾驶员管理"
        desc="登记驾驶员档案与驾驶证有效期（可标注「长期」），到期前 30 天自动提醒换证"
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
                + 新增驾驶员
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
          placeholder="搜索姓名 / 准驾车型 / 备注"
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
          共 {summary.count} 人 · 即将到期 {summary.expiring} · 已过期 {summary.expired}
        </span>
      </div>

      <div className="card">
        {rows.length === 0 ? (
          <EmptyState
            text={
              data?.length
                ? '没有匹配的驾驶员'
                : isViewer
                  ? '还没有驾驶员'
                  : '还没有驾驶员，先登记第一位吧'
            }
          />
        ) : (
          <div className="table-wrap table-cards">
            <table>
              <thead>
                <tr>
                  <th>姓名</th>
                  <th>年龄</th>
                  <th>准驾车型</th>
                  <th>入职时间</th>
                  <th>驾驶证到期</th>
                  <th>状态</th>
                  <th>附件</th>
                  <th>备注</th>
                  {isViewer ? null : <th className="actions">操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ row, days, state }) => (
                  <tr key={row.id}>
                    <Td label="姓名" heading>
                      <strong>{row.name}</strong>
                    </Td>
                    <Td label="年龄">{fmtElapsed(row.birth_month)}</Td>
                    <Td label="准驾车型">
                      <span className="badge muted">{row.license_type}</span>
                    </Td>
                    <Td label="入职时间">
                      {fmtElapsed(row.hire_date)}
                      {/* 入职时间是可编辑字段，派生出的工龄下面挂一行原始日期，
                          否则想核对具体是哪天入职还得点开编辑 */}
                      {row.hire_date ? <div className="cell-sub">{fmtDate(row.hire_date)}</div> : null}
                    </Td>
                    <Td label="驾驶证到期">
                      {row.license_expiry ? (
                        <>
                          {fmtDate(row.license_expiry)}
                          {days !== null ? <div className="cell-sub">{licenseDaysLabel(days)}</div> : null}
                        </>
                      ) : (
                        <>
                          <span className="badge muted">长期</span>
                          <div className="cell-sub">长期有效，不参与到期提醒</div>
                        </>
                      )}
                    </Td>
                    <Td label="状态">
                      <StatusBadge value={state} label={EXPIRY_STATE_LABEL[state]} />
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {open && !isViewer ? (
        <Modal
          title={editing ? '编辑驾驶员' : '新增驾驶员'}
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
            <Field label="姓名 *">
              <input
                className="input"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="与驾驶证一致"
              />
            </Field>
            <Field label="出生年月">
              <input
                className="input"
                type="month"
                value={form.birth_month}
                onChange={(event) => setForm({ ...form, birth_month: event.target.value })}
              />
            </Field>
            <Field label="入职时间">
              <input
                className="input"
                type="date"
                value={form.hire_date}
                onChange={(event) => setForm({ ...form, hire_date: event.target.value })}
              />
            </Field>
            <Field label="准驾车型">
              <select
                className="select"
                value={form.license_type}
                onChange={(event) => setForm({ ...form, license_type: event.target.value })}
              >
                {licenseOptions.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label="驾驶证到期时间"
              hint={`距到期不足 ${LICENSE_WARN_DAYS} 天会标黄提醒；勾选「长期」后该证不参与提醒`}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <input
                  className="input"
                  type="date"
                  value={form.license_expiry}
                  disabled={form.license_longterm}
                  onChange={(event) => setForm({ ...form, license_expiry: event.target.value })}
                />
                <label
                  style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', cursor: 'pointer' }}
                >
                  <input
                    type="checkbox"
                    checked={form.license_longterm}
                    onChange={(event) => setForm({ ...form, license_longterm: event.target.checked })}
                  />
                  长期
                </label>
              </div>
            </Field>
            <Field label="备注" span>
              <textarea
                className="textarea"
                value={form.note}
                onChange={(event) => setForm({ ...form, note: event.target.value })}
                placeholder="从业资格证号、准驾限制、联系方式等"
              />
            </Field>
          </div>
          {/* 附件要挂在已存在的行上（attachments.target_id 需要真实 id），
              所以新增态不显示面板，只提示保存后再来 —— 免得让人以为功能没做完 */}
          {editing ? (
            <AttachmentPanel
              target="drivers"
              targetId={editing.id}
              canEdit={!isViewer}
              title="驾驶证照片"
            />
          ) : (
            <div className="notice info" style={{ marginTop: 14 }}>
              保存后可在「编辑」窗口或列表的「附件」里上传驾驶证照片。
            </div>
          )}
        </Modal>
      ) : null}

      {attachOf ? (
        <Modal title={`${attachOf.name} · 附件`} onClose={() => setAttachOf(null)}>
          <AttachmentPanel
            target="drivers"
            targetId={attachOf.id}
            canEdit={!isViewer}
            title="驾驶证照片"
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
