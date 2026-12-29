import { useCallback, useMemo, useState } from 'react'
import { Navigate } from 'react-router-dom'
import {
  addAdmin,
  addViewer,
  backupRowCounts,
  fetchBackup,
  fetchRegistrationOpen,
  listAdmins,
  listMembers,
  listViewers,
  normalizeViewerEmail,
  removeAdmin,
  removeViewer,
  setMemberNote,
  setRegistrationOpen,
  tenantStats,
  vehiclesOf,
  type AdminEntry,
  type Member,
  type TenantStat,
  type Viewer,
} from '../api/admin'
import { describeError } from '../api/db'
import { fetchSites, fetchVendors, setSites, setVendors } from '../api/settings'
import { useAuth } from '../auth/AuthContext'
import { isLocalBackend } from '../backend'
import { AuditLogPanel } from '../components/AuditLogPanel'
import { UserAdminPanel } from '../components/UserAdminPanel'
import { EmptyState, Modal, PageHead, Splash, StatusBadge, Td, useToast } from '../components/ui'
import {
  BACKUP_TABLE_LABEL,
  BACKUP_TABLE_ORDER,
  backupFileName,
  buildBackup,
  downloadJson,
} from '../lib/backup'
import { fmtDate, fmtDateTime } from '../lib/format'
import { useLoader } from '../lib/hooks'
import {
  VENDOR_LIST_MAX,
  VENDOR_NAME_MAX,
  addVendor,
  moveVendor,
  removeVendor,
} from '../lib/vendors'
import {
  SITE_LIST_MAX,
  SITE_NAME_MAX,
  addSite,
  moveSite,
  removeSite,
} from '../lib/sites'
import { VEHICLE_STATUS_LABEL, type Vehicle, type VehicleStatus } from '../types'

export function AdminPage() {
  const { user, isAdmin, refreshRegistration } = useAuth()
  const toast = useToast()

  const load = useCallback(async () => {
    // 服务商与站点名单都从 app_settings 读，与部署形态无关，所以放在并行组最前面
    // counts 是备份卡片那张表的行数（服务端一次数全站 10 张表）
    const [settings, stats, vendors, sites, counts] = await Promise.all([
      fetchRegistrationOpen(),
      tenantStats(),
      fetchVendors(),
      fetchSites(),
      backupRowCounts(),
    ])
    // 自建线 2.0 起整套账号管理换了实现：名单在「用户管理」卡片里，
    // 下面三张旧卡片（用户档案 / 只读用户 / 管理员名单）只在云端用 ——
    // 那边没有「管理员建号」这回事，只能按邮箱邀请 + 名单授权。
    // 自建线就别白查这三张表了。
    if (isLocalBackend) {
      return {
        settings,
        stats,
        vendors,
        sites,
        counts,
        members: [] as Member[],
        admins: [] as AdminEntry[],
        viewers: [] as Viewer[],
      }
    }
    const [members, admins, viewers] = await Promise.all([
      listMembers(),
      listAdmins(),
      // 只读用户名单取不到时按空处理，别拖垮整页
      listViewers().catch(() => [] as Viewer[]),
    ])
    return { settings, stats, vendors, sites, counts, members, admins, viewers }
  }, [])

  const { data, loading, error, reload } = useLoader(load)

  // 开关状态本地先行，避免来回跳；null 表示还没手动改过，落回服务端值
  const [openOverride, setOpenOverride] = useState<boolean | null>(null)
  const registrationOpen = openOverride ?? data?.settings ?? true

  const [busy, setBusy] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [drill, setDrill] = useState<Member | null>(null)
  const [drillRows, setDrillRows] = useState<Vehicle[] | null>(null)
  const [noteTarget, setNoteTarget] = useState<Member | null>(null)
  const [noteDraft, setNoteDraft] = useState('')

  // 只读用户卡片：新增邮箱与备注
  const [viewerEmail, setViewerEmail] = useState('')
  const [viewerNote, setViewerNote] = useState('')

  // 服务商卡片：新增用的输入框。名单本身在 data.vendors 里，
  // 每次改动都走一次整页 reload 拿服务端的值（而不是本地改 state）——
  // 管理员操作不频繁，宁可多一次请求，也要保证屏幕上的就是库里的。
  const [vendorDraft, setVendorDraft] = useState('')
  const vendors = data?.vendors ?? []

  // 所属站点卡片：与服务商同款交互（增删 / 上下移，第 1 项是默认值）
  const [siteDraft, setSiteDraft] = useState('')
  const sites = data?.sites ?? []

  const statByOwner = useMemo(() => {
    const map = new Map<string, TenantStat>()
    for (const row of data?.stats ?? []) map.set(row.owner, row)
    return map
  }, [data])

  const totals = useMemo(() => {
    const list = data?.stats ?? []
    return {
      vehicles: list.reduce((sum, row) => sum + Number(row.vehicles ?? 0), 0),
      policies: list.reduce((sum, row) => sum + Number(row.policies ?? 0), 0),
      maintenance: list.reduce((sum, row) => sum + Number(row.maintenance ?? 0), 0),
    }
  }, [data])

  const adminIds = useMemo(
    () => new Set((data?.admins ?? []).map((row) => row.user_id)),
    [data],
  )

  // 邮箱一律小写比对：名单、用户档案、管理员名单三处的写法可能大小写不一
  const emailsOf = (rows: { email: string | null }[]) => {
    const set = new Set<string>()
    for (const row of rows) {
      const email = row.email?.trim().toLowerCase()
      if (email) set.add(email)
    }
    return set
  }
  const memberEmails = useMemo(() => emailsOf(data?.members ?? []), [data])
  const adminEmails = useMemo(() => emailsOf(data?.admins ?? []), [data])

  /**
   * 备份卡片要显示的各表行数。
   *
   * 真源是服务端 `admin_table_counts()`：一次往返数全站 10 张表（云端业务表是
   * owner-only 的，前端逐表 count 只能数到自己名下，多账号时会偏小）。
   *
   * 该函数取不到时（库还没跑迁移 018）退回本页已加载的数据，仍然缺的键一律
   * 「不写」→ 界面显示「—」：显示编造的 0 比显示「不知道」糟得多，
   * 看过的人会以为那张表是空的（2026-11-08 就是这么被误会的：加油记录显示「—」，
   * 被当成备份里没有加油数据，实际一直有）。
   */
  const backupCounts = useMemo<Record<string, number | undefined>>(() => {
    const counts: Record<string, number | undefined> = { ...(data?.counts ?? {}) }
    if (counts.vehicles === undefined) counts.vehicles = totals.vehicles
    if (counts.insurance_policies === undefined) counts.insurance_policies = totals.policies
    if (counts.maintenance_records === undefined) counts.maintenance_records = totals.maintenance
    if (counts.app_settings === undefined) counts.app_settings = data ? 1 : 0
    // 三张平台名单只有云端才从本页加载。自建线 2.0 起角色真源是 app_members.role，
    // 准确数量在「用户管理」卡片的标题上，这里不重复统计、也不假装是 0。
    if (!isLocalBackend) {
      if (counts.app_members === undefined) counts.app_members = (data?.members ?? []).length
      if (counts.app_admins === undefined) counts.app_admins = (data?.admins ?? []).length
      if (counts.app_viewers === undefined) counts.app_viewers = (data?.viewers ?? []).length
    }
    return counts
  }, [totals, data, isLocalBackend])

  const totalBackupRows = useMemo(
    () => Object.values(backupCounts).reduce<number>((sum, n) => sum + (n ?? 0), 0),
    [backupCounts],
  )

  const labelOf = (member: Member) => member.email ?? member.nickname ?? member.user_id

  const toggleRegistration = async () => {
    const next = !registrationOpen
    setBusy(true)
    try {
      // 返回 false = 一行都没改到（非管理员被 RLS 静默拦下）。
      // 不判的话开关会「看起来切了」、刷新又弹回去，且没有任何提示 —— 必须报错。
      const changed = await setRegistrationOpen(next)
      if (!changed) throw new Error('开关未生效：当前账号没有管理员权限，或设置行不存在')
      setOpenOverride(next)
      await refreshRegistration()
      toast.push(next ? '已开放注册' : '已关闭注册，新账号将被拒绝', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const promote = async (member: Member) => {
    setBusy(true)
    try {
      await addAdmin({ user_id: member.user_id, email: member.email, note: member.note })
      await reload()
      toast.push(`${labelOf(member)} 已加入管理员`, 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  /**
   * 取消管理员（「用户档案」与「管理员名单」两处共用同一个动作）。
   *
   * 服务端只认 app_admins 这一张表：删掉那一行，is_admin() 立刻返回 false，
   * 该账号下一次请求就退回普通账号 —— 权限判定全在服务端，前端这层只是门禁。
   * 删除带 `.select()`，拿到的行数才是真的生效凭据（0 行 = 被 RLS 拦掉，不是成功）。
   */
  const demote = async (userId: string, label: string) => {
    if (
      !window.confirm(
        `确认取消「${label}」的管理员身份？\n\n取消后该账号退回普通账号：只看得到自己名下的数据，系统管理也不再对它可见。`,
      )
    ) {
      return
    }
    setBusy(true)
    try {
      const done = await removeAdmin(userId)
      if (!done) throw new Error('未能取消，该账号可能已不在管理员名单中')
      await reload()
      toast.push(`${label} 已取消管理员`, 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  /**
   * 添加只读用户。
   *
   * 平台没有「管理员直接开账号」的接口（官方禁止 admin user mutations），
   * 所以这里做的是**按邮箱授权**：把邮箱写进 app_viewers，对方自己用同一邮箱注册，
   * 登录后服务端的 is_viewer() 按 JWT 里的邮箱匹配，自动获得只读身份。
   */
  const submitViewer = async () => {
    const email = normalizeViewerEmail(viewerEmail)
    if (!email) return
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast.push('邮箱格式看起来不对，请检查后再试', 'error')
      return
    }
    if (adminEmails.has(email)) {
      toast.push('这个邮箱是管理员，管理员本就不受只读限制，不需要添加', 'error')
      return
    }
    if ((data?.viewers ?? []).some((row) => row.email === email)) {
      toast.push('这个邮箱已经在只读名单里了', 'error')
      return
    }
    setBusy(true)
    try {
      await addViewer(email, viewerNote.trim() || null)
      setViewerEmail('')
      setViewerNote('')
      await reload()
      toast.push(`${email} 已加入只读用户`, 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const dropViewer = async (viewer: Viewer) => {
    if (!window.confirm(`确认移除只读用户「${viewer.email}」？移除后该账号不再能查看全站数据。`)) return
    setBusy(true)
    try {
      const done = await removeViewer(viewer.email)
      if (!done) throw new Error('未能移除，该邮箱可能已不在名单中')
      await reload()
      toast.push('已移出只读名单', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const openDrill = async (member: Member) => {
    setDrill(member)
    setDrillRows(null)
    try {
      setDrillRows(await vehiclesOf(member.user_id))
    } catch (err) {
      toast.push(describeError(err), 'error')
      setDrillRows([])
    }
  }

  const saveNote = async () => {
    if (!noteTarget) return
    setBusy(true)
    try {
      const done = await setMemberNote(noteTarget.user_id, noteDraft.trim() || null)
      if (!done) throw new Error('备注未保存，请确认权限')
      await reload()
      setNoteTarget(null)
      toast.push('备注已保存', 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  /**
   * 服务商名单的统一写入口：改动一次就整份覆盖写回（列表是有序的，做增量没意义）。
   *
   * ⚠️ 必须看 `setVendors` 的返回值 —— 服务端 RLS 对非管理员是「静默 0 行」，
   *    不看就会把失败当成成功提示出去（铁律 5）。写完 `reload()` 拿服务端的值，
   *    本地不自己拼状态，屏幕上显示的就是库里的。
   */
  const commitVendors = async (next: string[], message: string): Promise<boolean> => {
    setBusy(true)
    try {
      const done = await setVendors(next)
      if (!done) throw new Error('未能保存，请确认当前账号仍是管理员')
      await reload()
      toast.push(message, 'ok')
      return true
    } catch (err) {
      toast.push(describeError(err), 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  /**
   * 新增一家服务商。
   *
   * 先自己判一遍重复再调 `addVendor`：`addVendor` 对重复输入是「原样返回」的静默行为，
   * 直接调用会提示「已添加」但其实什么都没发生 —— 那种提示比不提示更糟。
   */
  const submitVendor = async () => {
    const name = vendorDraft.trim()
    if (!name) return
    const key = name.toLowerCase()
    if (vendors.some((item) => item.trim().toLowerCase() === key)) {
      toast.push(`「${name}」已经在名单里了`, 'error')
      return
    }
    if (vendors.length >= VENDOR_LIST_MAX) {
      toast.push(`名单最多 ${VENDOR_LIST_MAX} 家，请先删掉不用的`, 'error')
      return
    }
    if (await commitVendors(addVendor(vendors, name), `已添加「${name}」`)) setVendorDraft('')
  }

  /**
   * 移除一家服务商。
   *
   * 只动名单，**不改已有记录**：台账里那些行存的是名字本身，删名单不会追改历史数据，
   * 编辑旧记录时前端会把那个名字临时补进下拉（见 `lib/vendors.ts` 的 `vendorOptions`）。
   * 界面禁止删到最后一家 —— 下拉框整个空掉比留一个用不上的选项糟。
   */
  const dropVendor = async (name: string) => {
    if (
      !window.confirm(
        `确认把「${name}」从服务商名单里移除？\n\n只影响以后新建记录时的下拉选项，已有记录里的这个值不会被改动。`,
      )
    ) {
      return
    }
    await commitVendors(removeVendor(vendors, name), `已移除「${name}」`)
  }

  /** 上移 / 下移：名单第 1 项就是新建维保记录时的默认服务商，顺序有意义 */
  const shiftVendor = async (name: string, delta: number) => {
    await commitVendors(
      moveVendor(vendors, name, delta),
      delta < 0 ? `「${name}」已上移` : `「${name}」已下移`,
    )
  }

  /**
   * 站点名单的统一写入口：与 `commitVendors` 同款（整份覆盖写回 + 看返回值 + reload）。
   */
  const commitSites = async (next: string[], message: string): Promise<boolean> => {
    setBusy(true)
    try {
      const done = await setSites(next)
      if (!done) throw new Error('未能保存，请确认当前账号仍是管理员')
      await reload()
      toast.push(message, 'ok')
      return true
    } catch (err) {
      toast.push(describeError(err), 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  /** 新增一个站点（先自查重复，避免「已添加」的假提示 —— 同 submitVendor） */
  const submitSite = async () => {
    const name = siteDraft.trim()
    if (!name) return
    const key = name.toLowerCase()
    if (sites.some((item) => item.trim().toLowerCase() === key)) {
      toast.push(`「${name}」已经在名单里了`, 'error')
      return
    }
    if (sites.length >= SITE_LIST_MAX) {
      toast.push(`名单最多 ${SITE_LIST_MAX} 个站点，请先删掉不用的`, 'error')
      return
    }
    if (await commitSites(addSite(sites, name), `已添加「${name}」`)) setSiteDraft('')
  }

  /**
   * 移除一个站点：只动名单，**不改已有车辆** —— 车辆的 `site` 列存的是名字本身，
   * 编辑旧车时前端会把那个名字临时补进下拉（见 `lib/sites.ts` 的 `siteOptions`）。
   */
  const dropSite = async (name: string) => {
    if (
      !window.confirm(
        `确认把「${name}」从站点名单里移除？\n\n只影响以后新建车辆时的下拉选项，已有车辆的站点不会被改动。`,
      )
    ) {
      return
    }
    await commitSites(removeSite(sites, name), `已移除「${name}」`)
  }

  /**
   * 上移 / 下移：名单第 1 项是新建车辆的默认站点，
   * 也是仪表盘「车辆状态分布」分列时的第一列，顺序有意义。
   */
  const shiftSite = async (name: string, delta: number) => {
    await commitSites(
      moveSite(sites, name, delta),
      delta < 0 ? `「${name}」已上移` : `「${name}」已下移`,
    )
  }

  // 全量备份：数据由服务端 admin_backup() 一次吐出，前端只负责套壳与下载
  const runBackup = async () => {    setBackingUp(true)
    try {
      const tables = await fetchBackup()
      const total = Object.values(tables).reduce((sum, list) => sum + list.length, 0)
      if (total === 0) {
        toast.push('没有读到可备份的数据，请确认权限', 'error')
        return
      }
      const envelope = buildBackup({
        tables,
        user: user ? { id: user.id, email: user.email } : null,
        origin: location.origin,
      })
      downloadJson(backupFileName(), envelope)
      toast.push(`已导出 ${total} 行 / ${Object.keys(tables).length} 张表`, 'ok')
    } catch (err) {
      toast.push(describeError(err), 'error')
    } finally {
      setBackingUp(false)
    }
  }

  if (!isAdmin) return <Navigate to="/" replace />
  if (loading && !data) return <Splash text="正在加载系统设置…" />

  const members = data?.members ?? []
  const viewers = data?.viewers ?? []

  return (
    <>
      <PageHead
        title="系统管理"
        desc={
          isLocalBackend
            ? '用户管理、操作日志与数据备份（仅管理员可见）'
            : '注册开关、用户档案与管理员名单（仅管理员可见）'
        }
      />

      {error ? <div className="notice error">{error}</div> : null}

      <div className="stat-grid">
        {/* 自建线的账号由管理员开设，不再统计「注册用户」人数 —— 那块数字在
            「用户管理」卡片头上更准（含停用的账号） */}
        {isLocalBackend ? null : (
          <div className="stat">
            <div className="k">注册用户</div>
            <div className="v">
              {members.length}
              <small>人</small>
            </div>
          </div>
        )}
        <div className="stat">
          <div className="k">车辆总数（全站）</div>
          <div className="v">{totals.vehicles}</div>
        </div>
        <div className="stat">
          <div className="k">保单总数（全站）</div>
          <div className="v">{totals.policies}</div>
        </div>
        <div className="stat">
          <div className="k">维保记录（全站）</div>
          <div className="v">{totals.maintenance}</div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>注册开关</h3>
          <button
            className={`switch${registrationOpen ? ' on' : ''}`}
            type="button"
            disabled={busy}
            onClick={() => void toggleRegistration()}
            aria-pressed={registrationOpen}
          >
            <span className="track" aria-hidden />
            <span className="cell-sub">{registrationOpen ? '开放注册' : '已关闭注册'}</span>
          </button>
        </div>
        <div className="card-body">
          {isLocalBackend ? (
            <>
              <div className="cell-sub">
                自建部署的账号由管理员在下方「用户管理」里开设，用户不需要自助注册，
                因此这里<strong>建议保持关闭</strong>。关闭后登录页不再展示注册入口，
                服务端也会拒绝所有自助注册请求；已有账号的登录不受影响。
              </div>
              <div className="cell-sub" style={{ marginTop: 10 }}>
                登录方式：<strong>姓名 + 密码</strong>（系统内部邮箱也可登录，但界面上不使用）。
                本系统不发邮件，所以没有邮箱验证码、没有自助找回密码 ——
                忘记密码由管理员在「用户管理」里重置。
              </div>
            </>
          ) : (
            <>
              <div className="cell-sub">
                关闭后：登录页不再展示注册入口；验证码流程中识别出新邮箱会直接拒绝；
                服务端在入库前还有一道触发器兜底，微信首次授权登录的新用户同样会被挡下。
                已有账号的登录与找回密码不受影响。
              </div>
              <div className="cell-sub" style={{ marginTop: 10 }}>
                登录方式：目前仅开放 <strong>邮箱密码</strong> 与 <strong>邮箱验证码</strong>。
                微信登录已在平台侧关闭 —— 平台不支持把微信身份绑定到已有账号，每次扫码都会新建一个独立用户，
                同一个人的微信登录与邮箱登录会分裂成两个互不相通、各看各数据的账号。
              </div>
            </>
          )}
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>服务商</h3>
          <span className="cell-sub">
            共 {vendors.length} 家 · 第 1 项是新建维保记录的默认值
          </span>
        </div>
        <div className="card-body">
          <div className="notice info" style={{ marginTop: 0 }}>
            这里维护的名单会出现在<strong>保养维修（含换胎）</strong>记录表单的「服务商」下拉里，
            「保养维修」台账与仪表盘共用同一份。以后多一家供应商，在这里加一条即可，
            <strong>不需要改程序、也不需要重新发布</strong>。
            <br />
            名单是<strong>有序</strong>的：第 1 项就是新建记录时默认选中的那家，常用的一家可以「上移」顶上去。
          </div>

          <div className="viewer-form">
            <input
              className="input"
              placeholder="服务商全称，例如：济宁圣德汽车维修服务有限公司"
              maxLength={VENDOR_NAME_MAX}
              value={vendorDraft}
              onChange={(event) => setVendorDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submitVendor()
              }}
            />
            <button
              className="btn"
              type="button"
              disabled={busy || !vendorDraft.trim()}
              onClick={() => void submitVendor()}
            >
              添加服务商
            </button>
          </div>

          {vendors.length === 0 ? (
            <EmptyState text="名单是空的，请先添加一家" />
          ) : (
            <div className="table-wrap table-cards">
              <table>
                <thead>
                  <tr>
                    <th>服务商</th>
                    <th>说明</th>
                    <th className="actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {vendors.map((name, index) => (
                    <tr key={name}>
                      <Td label="服务商" heading>
                        <strong>{name}</strong>
                      </Td>
                      <Td label="说明">
                        {index === 0 ? (
                          <span className="badge ok">默认</span>
                        ) : (
                          <span className="cell-sub">排序第 {index + 1} 位</span>
                        )}
                      </Td>
                      <Td label="操作" className="actions">
                        <div style={{ display: 'inline-flex', gap: 8 }}>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || index === 0}
                          title={index === 0 ? '已经是第一位' : '上移一位（第一位是新建记录的默认值）'}
                          onClick={() => void shiftVendor(name, -1)}
                        >
                          上移
                        </button>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || index === vendors.length - 1}
                          title={index === vendors.length - 1 ? '已经是最后一位' : '下移一位'}
                          onClick={() => void shiftVendor(name, 1)}
                        >
                          下移
                        </button>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || vendors.length <= 1}
                          title={
                            vendors.length <= 1
                              ? '至少要保留一家，否则下拉框会变空'
                              : '只从名单里去掉，不改动已有记录'
                          }
                          onClick={() => void dropVendor(name)}
                        >
                          删除
                        </button>
                        </div>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="cell-sub" style={{ marginTop: 12 }}>
            「删除」只是从下拉名单里去掉，<strong>不会改动已有记录</strong> ——
            老台账里存的就是名称本身，照样显示、照样能统计；编辑那条旧记录时也会临时出现在下拉里，
            免得下拉框变空白、一保存就把原值改掉。
            为保证下拉框始终有选项，最后一家不允许删除。
            <br />
            Excel 导入不受这份名单限制：填了名单外的服务商照样入库（导入的多是历史台账）。
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>所属站点</h3>
          <span className="cell-sub">
            共 {sites.length} 个 · 第 1 项是新建车辆的默认值
          </span>
        </div>
        <div className="card-body">
          <div className="notice info" style={{ marginTop: 0 }}>
            这里维护的名单会出现在<strong>车辆表单</strong>的「所属站点」下拉里，
            仪表盘「车辆状态分布」也按这份名单的顺序<strong>从左到右分列</strong>
            （窄屏则从上到下）。以后院区有变化，在这里加一条即可，
            <strong>不需要改程序、也不需要重新发布</strong>。
            <br />
            名单是<strong>有序</strong>的：第 1 项就是新建车辆时默认选中的站点，
            想让哪列排前面就把它「上移」到第一位。
          </div>

          <div className="viewer-form">
            <input
              className="input"
              placeholder="站点名称，例如：太白湖院区"
              maxLength={SITE_NAME_MAX}
              value={siteDraft}
              onChange={(event) => setSiteDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submitSite()
              }}
            />
            <button
              className="btn"
              type="button"
              disabled={busy || !siteDraft.trim()}
              onClick={() => void submitSite()}
            >
              添加站点
            </button>
          </div>

          {sites.length === 0 ? (
            <EmptyState text="名单是空的，请先添加一个站点" />
          ) : (
            <div className="table-wrap table-cards">
              <table>
                <thead>
                  <tr>
                    <th>站点</th>
                    <th>说明</th>
                    <th className="actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {sites.map((name, index) => (
                    <tr key={name}>
                      <Td label="站点" heading>
                        <strong>{name}</strong>
                      </Td>
                      <Td label="说明">
                        {index === 0 ? (
                          <span className="badge ok">默认</span>
                        ) : (
                          <span className="cell-sub">排序第 {index + 1} 位</span>
                        )}
                      </Td>
                      <Td label="操作" className="actions">
                        <div style={{ display: 'inline-flex', gap: 8 }}>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || index === 0}
                          title={index === 0 ? '已经是第一位' : '上移一位（第一位是新建车辆的默认值，仪表盘排第一列）'}
                          onClick={() => void shiftSite(name, -1)}
                        >
                          上移
                        </button>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || index === sites.length - 1}
                          title={index === sites.length - 1 ? '已经是最后一位' : '下移一位'}
                          onClick={() => void shiftSite(name, 1)}
                        >
                          下移
                        </button>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || sites.length <= 1}
                          title={
                            sites.length <= 1
                              ? '至少要保留一个站点，否则下拉框会变空'
                              : '只从名单里去掉，不改动已有车辆'
                          }
                          onClick={() => void dropSite(name)}
                        >
                          删除
                        </button>
                        </div>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="cell-sub" style={{ marginTop: 12 }}>
            「删除」只是从下拉名单里去掉，<strong>不会改动已有车辆</strong> ——
            车辆上存的就是站点名称本身，照样显示、照样参与仪表盘分列
            （名单外的站点各占一组排在最后）；编辑那辆旧车时它也会临时出现在下拉里，
            免得下拉框变空白、一保存就把原值改掉。
            为保证下拉框始终有选项，最后一个站点不允许删除。
            <br />
            Excel 导入不受这份名单限制：填了名单外的站点照样入库（导入的多是历史台账）。
          </div>
        </div>
      </div>

      {/* 自建线 2.0 起账号管理整个换了实现：管理员在这里建号 / 改角色 / 停用 / 重置密码，
          和下面那三张按邮箱请人的旧卡片是两套模型，只在各自的部署形态里出现 */}
      {isLocalBackend ? <UserAdminPanel /> : null}

      {isLocalBackend ? <AuditLogPanel /> : null}

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>数据备份</h3>
          <span className="cell-sub">导出全站原始数据留底</span>
        </div>
        <div className="card-body">
          <div className="notice info" style={{ marginBottom: 0 }}>
            {isLocalBackend
              ? 'NAS 上的 fleet-backup 容器每天自动做一次全量逻辑备份。这里是在此之外手动补一份的入口 —— 换机器、试迁移、动库之前建议先导一份。'
              : '云服务被暂停时（会员到期或资源点用尽），官方对数据只保留 15 天，逾期永久删除。建议每月至少导出一次，文件存到本地或网盘。'}
          </div>

          <div className="table-wrap" style={{ marginTop: 14 }}>
            <table>
              <thead>
                <tr>
                  <th>数据表</th>
                  <th>说明</th>
                  <th className="num">当前行数</th>
                </tr>
              </thead>
              <tbody>
                {BACKUP_TABLE_ORDER.map((name) => (
                  <tr key={name}>
                    <td>{name}</td>
                    <td className="cell-sub">{BACKUP_TABLE_LABEL[name] ?? '—'}</td>
                    <td className="num">{backupCounts[name] ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="backup-actions">
            <button
              className="btn"
              type="button"
              disabled={busy || backingUp || totalBackupRows === 0}
              onClick={() => void runBackup()}
            >
              {backingUp ? '正在打包…' : '下载全量备份（JSON）'}
            </button>
            <span className="cell-sub">
              本页已统计 {totalBackupRows} 行 · 文件名「车队管理系统_全量备份_日期.json」
            </span>
          </div>

          <div className="cell-sub">
            「当前行数」只统计本页已经加载到的表，显示「—」的表示这里不掌握（导出时以服务端现算为准）。
            导出包里一定是清单上这 {BACKUP_TABLE_ORDER.length} 张表的**全部**行，不会只导界面上显示过的。
          </div>

          <div className="cell-sub">
            {isLocalBackend
              ? '包内含车辆 / 驾驶员 / 保单 / 保养维修 / 加油记录五张业务表的全部字段与全部行（跨账号），' +
                '外加附件清单（只有文件名与大小，不含文件本体），owner_id 记的是「谁录的」。' +
                '登录凭据在 app_users 里，这个包不含密码哈希 —— 迁移时账号要在「用户管理」里重新开。'
              : '包内含五张业务表的全部字段与全部行（跨账号）、附件清单，以及用户档案 / 管理员名单 / ' +
                '只读用户 / 平台设置，按 owner_id 区分归属，可直接回灌，文件里附了逐步的回灌说明。' +
                '登录凭据存放在平台侧，任何导出都取不到 —— 回灌时账号需要重新注册。'}
          </div>
        </div>
      </div>

      {isLocalBackend ? null : (
        <>
      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>用户档案</h3>
          <span className="cell-sub">共 {members.length} 个账号</span>
        </div>
        {members.length === 0 ? (
          <EmptyState text="还没有登记到用户" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th title="账号名上悬停可看到账号 ID">账号</th>
                  <th>注册时间</th>
                  <th>最近活跃</th>
                  <th className="num">车辆</th>
                  <th className="num">保单</th>
                  <th className="num">维保</th>
                  <th>备注</th>
                  <th className="actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {members.map((member) => {
                  const stat = statByOwner.get(member.user_id)
                  const self = member.user_id === user?.id
                  const isAdminRow = adminIds.has(member.user_id)
                  // 副行只留能认人的信息；那串长 id 收进 title，悬停才看得到
                  const tags = [self ? '当前账号' : null, isAdminRow ? '管理员' : '普通账号'].filter(
                    Boolean,
                  )
                  return (
                    <tr key={member.user_id}>
                      <td title={`账号 ID：${member.user_id}`}>
                        <strong>{labelOf(member)}</strong>
                        <div className="cell-sub">{tags.join(' · ')}</div>
                      </td>
                      <td>{fmtDateTime(member.created_at)}</td>
                      <td>{fmtDateTime(member.last_seen_at)}</td>
                      <td className="num">{stat?.vehicles ?? 0}</td>
                      <td className="num">{stat?.policies ?? 0}</td>
                      <td className="num">{stat?.maintenance ?? 0}</td>
                      <td>
                        {member.note ? (
                          member.note
                        ) : (
                          <span className="cell-sub">—</span>
                        )}
                      </td>
                      <td className="actions">
                        <div style={{ display: 'inline-flex', gap: 8 }}>
                          <button
                            className="btn ghost sm"
                            type="button"
                            disabled={busy}
                            onClick={() => void openDrill(member)}
                          >
                            查看车辆
                          </button>
                          <button
                            className="btn ghost sm"
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setNoteTarget(member)
                              setNoteDraft(member.note ?? '')
                            }}
                          >
                            备注
                          </button>
                          {/* 重置密码已挪到「用户管理」卡片（仅自建部署）。
                              云端走平台认证，平台不提供「管理员改他人密码」的能力，
                              所以这里没有该入口。 */}
                          {/*
                            管理员身份做成一个「开 / 关」按钮对：能设上去，就得能撤下来。
                            自己那行不允许撤（撤了可能没人管这个系统），做成禁用态 + 悬停说明，
                            比直接不显示按钮清楚 —— 不显示会被误读成「这功能没做」
                          */}
                          {isAdminRow ? (
                            <button
                              className="btn ghost sm"
                              type="button"
                              disabled={busy || self}
                              title={
                                self
                                  ? '不能取消自己的管理员身份 —— 请先用另一个管理员的账号操作'
                                  : '取消后该账号退回普通账号，只看得到自己名下的数据'
                              }
                              onClick={() => void demote(member.user_id, labelOf(member))}
                            >
                              取消管理员
                            </button>
                          ) : (
                            <button
                              className="btn ghost sm"
                              type="button"
                              disabled={busy}
                              onClick={() => void promote(member)}
                            >
                              设为管理员
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="cell-sub" style={{ padding: '0 18px 16px' }}>
          「设为管理员」与「取消管理员」是同一个开关的两面：取消后该账号立刻退回普通账号
          —— 权限判定在服务端，对方下一次请求就生效，前端这里的「管理员」标记也随之下线。
          自己那一行不能取消，避免把管理员锁在门外。
          <br />
          「查看车辆」可跨账号查看明细（走服务端 DEFINER 函数，业务表本身仍是严格的本人可见）。
          本部署使用云服务认证，平台不提供「管理员重置他人密码」的能力，所以这里没有该入口。
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>只读用户</h3>
          <span className="cell-sub">共 {viewers.length} 个</span>
        </div>
        <div className="card-body">
          <div className="notice info" style={{ marginTop: 0 }}>
            只读用户能查看<strong>车辆、保险与保养维修</strong>的全部数据，但不能新增、修改或删除。
            系统不提供「管理员直接开账号」的接口（不能替别人设密码），所以这里是<strong>按邮箱授权</strong>：
            把对方的邮箱加进名单，他用这个邮箱在登录页自行注册，登录后自动就是只读身份。
          </div>

          {registrationOpen ? null : (
            <div className="notice error" style={{ marginTop: 10 }}>
              当前「注册开关」是<strong>关闭</strong>的，新邮箱注册会被拒绝，对方没法自助开通。
              请先在上面把注册临时打开，等他注册完成后再关掉；已有账号不受影响。
            </div>
          )}

          <div className="viewer-form">
            <input
              className="input"
              type="email"
              placeholder="对方的登录邮箱"
              value={viewerEmail}
              onChange={(event) => setViewerEmail(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submitViewer()
              }}
            />
            <input
              className="input"
              placeholder="备注（可选）"
              value={viewerNote}
              onChange={(event) => setViewerNote(event.target.value)}
            />
            <button
              className="btn"
              type="button"
              disabled={busy || !viewerEmail.trim()}
              onClick={() => void submitViewer()}
            >
              添加只读用户
            </button>
          </div>

          {viewers.length === 0 ? (
            <EmptyState text="还没有添加只读用户" />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>邮箱</th>
                    <th>状态</th>
                    <th>备注</th>
                    <th>加入时间</th>
                    <th className="actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {viewers.map((viewer) => {
                    const registered = memberEmails.has(viewer.email)
                    return (
                      <tr key={viewer.email}>
                        <td>
                          <strong>{viewer.email}</strong>
                        </td>
                        <td>
                          {registered ? (
                            <span className="badge ok">已生效</span>
                          ) : (
                            <span className="badge warn">待注册</span>
                          )}
                        </td>
                        <td className="cell-sub">{viewer.note ?? '—'}</td>
                        <td>{fmtDate(viewer.created_at)}</td>
                        <td className="actions">
                          <button
                            className="btn ghost sm"
                            type="button"
                            disabled={busy}
                            onClick={() => void dropViewer(viewer)}
                          >
                            移除
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="cell-sub" style={{ marginTop: 12 }}>
            「已生效」按用户档案里有没有同邮箱账号判断（对方至少要登录过一次）。
            「待注册」表示邮箱写好了、人还没注册 —— 把登录地址发给他即可。
            移除后该账号会退回成普通账号，仍能登录与改密码，但只看得到自己名下的数据。
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h3>管理员名单</h3>
          <span className="cell-sub">名单内账号拥有全站数据查看与系统管理权限</span>
        </div>
        <div className="card-body">
          {(data?.admins ?? []).length === 0 ? (
            <div className="cell-sub">名单为空。</div>
          ) : (
            <div className="alert-list">
              {(data?.admins ?? []).map((entry) => {
                const self = entry.user_id === user?.id
                return (
                  <div className="alert-item" key={entry.user_id}>
                    <div>
                      <div className="t" title={`账号 ID：${entry.user_id}`}>
                        {entry.email ?? entry.user_id}
                        {self ? (
                          <span className="badge info" style={{ marginLeft: 8 }}>
                            当前账号
                          </span>
                        ) : null}
                      </div>
                      <div className="d">
                        {entry.note ? `${entry.note} · ` : ''}加入于 {fmtDate(entry.created_at)}
                      </div>
                    </div>
                    <button
                      className="btn ghost sm"
                      type="button"
                      disabled={busy || self}
                      title={self ? '不能移除自己，避免把自己锁在门外' : undefined}
                      onClick={() => void demote(entry.user_id, entry.email ?? entry.user_id)}
                    >
                      移出名单
                    </button>
                  </div>
                )
              })}
            </div>
          )}
          <div className="cell-sub" style={{ marginTop: 12 }}>
            为避免把自己锁在门外，当前登录账号不允许在此移除自己；如需变更请用另一个管理员操作。
            同一个动作在「用户档案」每行的「取消管理员」按钮上也能做，两处效果完全一样。
          </div>
        </div>
      </div>
        </>
      )}

      {drill ? (
        <Modal
          title={`${labelOf(drill)} 的车辆`}
          onClose={() => setDrill(null)}
          footer={
            <button className="btn ghost" type="button" onClick={() => setDrill(null)}>
              关闭
            </button>
          }
        >
          {drillRows === null ? (
            <div className="cell-sub">正在加载…</div>
          ) : drillRows.length === 0 ? (
            <div className="cell-sub">该账号暂无车辆数据。</div>
          ) : (
            <div className="alert-list">
              {drillRows.map((row) => (
                <div className="alert-item" key={row.id}>
                  <div>
                    <div className="t">{row.plate_no}</div>
                    <div className="d">
                      {row.model ?? '未填写车型'}
                      {row.purchase_date ? ` · 购置 ${fmtDate(row.purchase_date)}` : ''}
                    </div>
                  </div>
                  <StatusBadge
                    value={row.status}
                    label={VEHICLE_STATUS_LABEL[row.status as VehicleStatus] ?? row.status}
                  />
                </div>
              ))}
            </div>
          )}
        </Modal>
      ) : null}

      {noteTarget ? (
        <Modal
          title={`编辑备注 · ${labelOf(noteTarget)}`}
          onClose={() => setNoteTarget(null)}
          footer={
            <>
              <button className="btn ghost" type="button" onClick={() => setNoteTarget(null)}>
                取消
              </button>
              <button className="btn" type="button" disabled={busy} onClick={() => void saveNote()}>
                保存
              </button>
            </>
          }
        >
          <div className="field">
            <label>备注</label>
            <input
              className="input"
              value={noteDraft}
              onChange={(event) => setNoteDraft(event.target.value)}
              placeholder="例如：本部车队 / 王师傅"
            />
            <span className="hint">仅管理员可见，留空即清除。</span>
          </div>
        </Modal>
      ) : null}
    </>
  )
}
