/**
 * 用户管理（仅自建部署 / NAS 线）。
 *
 * 2.0 起账号不再靠用户自助注册，而是**管理员在这里建号**：
 *   · 从驾驶员名单一键建号 —— 一个驾驶员一个账号，角色固定「录入员」；
 *   · 手工建号 —— 给车队长、只读账号这类没有驾驶员档案的人用。
 *
 * ⚠️ 所有写操作都走 fleet-auth（service_role），**不是**前端直连数据库：
 *    `app_users` 对登录用户是 REVOKE ALL（行里有密码哈希），
 *    `app_members.role` 又被 guard 触发器锁着 —— 带 JWT 的连接改 role / active / driver_id 会被直接拒。
 *    界面上把按钮点灰只是体验层，真正的校验在服务端，包括「不能停用自己」
 *    「不能取消自己的管理员身份」这两条自我保护（前端与服务端各写一遍，两边都拦）。
 */

import { useCallback, useMemo, useState } from 'react'
import { useAuth, type CreatedUser } from '../auth/AuthContext'
import type { ManagedUser, PendingDriver } from '../auth/localAuth'
import { fmtDate, fmtDateTime } from '../lib/format'
import { useLoader } from '../lib/hooks'
import { ROLES, ROLE_HINT, ROLE_LABEL, ROLE_TONE, type Role } from '../types'
import { EmptyState, Modal, Td, useToast } from './ui'

/** 初始密码由服务端环境变量 INITIAL_PASSWORD 决定，不在前端硬编码 */

/**
 * 「待建号的驾驶员」每页几条。
 *
 * 这里是**客户端分页**（数据一次全取回来，`listPendingDrivers()` 只有几十条的规模），
 * 与操作日志的服务端 `range` 分页不是一回事 —— 那边日志会无限增长，这边不会。
 * 5 条是用户指定的：一屏能看全，不至于为了找一个人翻很久。
 */
const PENDING_PAGE_SIZE = 5

interface CreateDraft {
  name: string
  role: Role
  driverId: string
  password: string
}

export function UserAdminPanel() {
  const { user, listUsers, createUser, updateUser, listPendingDrivers, adminResetPassword } = useAuth()
  const toast = useToast()

  // 两个接口都只认管理员；任一失败就让整块报错，不各自兜底 ——
  // 只加载了一半的用户管理页比一个明确的错误更难排查
  const load = useCallback(async () => {
    const [users, drivers] = await Promise.all([listUsers(), listPendingDrivers()])
    return { users, drivers }
  }, [listUsers, listPendingDrivers])

  const { data, loading, error, reload } = useLoader(load)

  const [busy, setBusy] = useState(false)
  const [createSeed, setCreateSeed] = useState<PendingDriver | null | undefined>(undefined)
  const [editTarget, setEditTarget] = useState<ManagedUser | null>(null)
  const [pwdTarget, setPwdTarget] = useState<ManagedUser | null>(null)
  const [created, setCreated] = useState<CreatedUser | null>(null)
  /** 「待建号的驾驶员」当前页码，从 1 开始 */
  const [pendingPage, setPendingPage] = useState(1)

  const users = data?.users ?? []
  const drivers = data?.drivers ?? []

  const nameByDriver = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of drivers) map.set(row.id, row.name)
    return map
  }, [drivers])

  /** 还没建过号的驾驶员 —— 卡片里那张「待建号」清单用它 */
  const pending = useMemo(() => drivers.filter((row) => !row.account_user_id), [drivers])

  /**
   * 分页切出来的这一屏。
   *
   * ⚠️ 页码在这里**夹紧**，不写 `useEffect` 去 `setPendingPage` ——
   * 建号成功后会 `reload()`，`pending` 少一个人，正停在第 3 页就可能越界变成空白页。
   * 用派生值夹紧可以在一帧内就落到有效页，不会先渲染一屏空白再纠正。
   * （翻页按钮用夹紧后的页码做基准，所以越界后按「上一页」也一定能动。）
   */
  const pendingPages = Math.max(1, Math.ceil(pending.length / PENDING_PAGE_SIZE))
  const pendingPageSafe = Math.min(pendingPage, pendingPages)
  const pendingRows = pending.slice(
    (pendingPageSafe - 1) * PENDING_PAGE_SIZE,
    pendingPageSafe * PENDING_PAGE_SIZE,
  )

  /**
   * 建号 / 改号时可选的驾驶员：还没账号的，外加「当前这个账号自己已经关联的那个」。
   * 不把自己已关联的排除掉，编辑弹层里那一项就会显示成空白。
   */
  const linkableDrivers = useCallback(
    (selfDriverId: string | null) =>
      drivers.filter((row) => !row.account_user_id || row.id === selfDriverId),
    [drivers],
  )

  /** 统一的 busy + 错误提示包一层，省得每个动作各写一遍 */
  const run = async (task: () => Promise<void>) => {
    setBusy(true)
    try {
      await task()
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '操作失败，请稍后重试', 'error')
    } finally {
      setBusy(false)
    }
  }

  // ------------------------------------------------------------------ 建号

  const submitCreate = (draft: CreateDraft) =>
    run(async () => {
      const name = draft.name.trim()
      if (!name) {
        toast.push('请填写姓名', 'error')
        return
      }
      if (draft.password && draft.password.length < 6) {
        toast.push('自定义密码至少 6 位', 'error')
        return
      }
      const result = await createUser({
        displayName: name,
        role: draft.role,
        driverId: draft.driverId || null,
        password: draft.password || undefined,
      })
      setCreateSeed(undefined)
      // 建号结果单独开一个弹层：初始密码要留给管理员线下转告本人，
      // 走 toast 的话 3.6 秒就消失，等于没告诉
      setCreated(result)
      await reload()
    })

  // ------------------------------------------------------------------ 改号

  const saveEdit = (target: ManagedUser, draft: { name: string; role: Role; driverId: string }) =>
    run(async () => {
      const name = draft.name.trim()
      if (!name) {
        toast.push('姓名不能为空', 'error')
        return
      }
      const nextDriverId = draft.driverId || null
      // 只把真正变了的字段送上去：服务端按「有没有这个 key」判断要不要改，
      // 全量送会让每条改动都淹在一堆无意义的字段里（审计日志也会多出一堆噪声）
      const patch = {
        displayName: name === target.display_name ? undefined : name,
        role: draft.role === target.role ? undefined : draft.role,
        driverId: nextDriverId === (target.driver_id ?? null) ? undefined : nextDriverId,
      }
      if (Object.values(patch).every((value) => value === undefined)) {
        setEditTarget(null)
        return
      }
      await updateUser({ userId: target.id, ...patch })
      setEditTarget(null)
      await reload()
      toast.push(`已更新「${name}」`, 'ok')
    })

  const toggleActive = (target: ManagedUser) =>
    run(async () => {
      const next = !target.active
      if (
        !window.confirm(
          next
            ? `确认重新启用「${target.display_name}」？\n\n启用后该账号立刻可以登录。`
            : `确认停用「${target.display_name}」？\n\n停用后该账号无法登录（刷新令牌即刻作废，已登录的设备也会被服务端拒绝），但他录过的数据与审计痕迹全部保留。`,
        )
      ) {
        return
      }
      await updateUser({ userId: target.id, active: next })
      await reload()
      toast.push(next ? `已启用「${target.display_name}」` : `已停用「${target.display_name}」`, 'ok')
    })

  const submitReset = (target: ManagedUser, password: string) =>
    run(async () => {
      if (password.length < 6) {
        toast.push('新密码至少 6 位', 'error')
        return
      }
      await adminResetPassword(target.id, password)
      setPwdTarget(null)
      await reload()
      toast.push(`已重置「${target.display_name}」的密码，对方所有设备都需重新登录`, 'ok')
    })

  return (
    <>
      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>用户管理</h3>
          <span className="cell-sub">
            共 {users.length} 个账号 · 待建号驾驶员 {pending.length} 人
          </span>
        </div>

        <div className="card-body">
          {error ? <div className="notice error" style={{ marginTop: 0 }}>{error}</div> : null}

          <div className="notice info" style={{ marginTop: 0 }}>
            账号由管理员在这里开设，用户不自助注册。新账号拿到的是<strong>初始密码</strong>，
            本人<strong>首次登录会被强制改成自己的密码</strong>；在改完之前，系统拒绝他写入任何数据（读不受影响）。
          </div>

          <div className="role-legend">
            {ROLES.map((role) => (
              <div className="role-legend-item" key={role}>
                <span className={`badge ${ROLE_TONE[role]}`}>{ROLE_LABEL[role]}</span>
                <span className="cell-sub">{ROLE_HINT[role]}</span>
              </div>
            ))}
          </div>

          <div className="backup-actions">
            <button className="btn" type="button" disabled={busy} onClick={() => setCreateSeed(null)}>
              新建账号
            </button>
            <span className="cell-sub">没有驾驶员档案的人（车队长、只读账号）用这里开</span>
          </div>
        </div>

        {pending.length ? (
          <div className="card-body" style={{ paddingTop: 0 }}>
            <h4 className="sub-title">
              待建号的驾驶员（{pending.length}）
              {pendingPages > 1 ? (
                <span className="cell-sub" style={{ marginLeft: 8, fontWeight: 'normal' }}>
                  第 {pendingPageSafe}/{pendingPages} 页 · 每页 {PENDING_PAGE_SIZE} 人
                </span>
              ) : null}
            </h4>
            <div className="alert-list">
              {pendingRows.map((driver) => (
                <div className="alert-item" key={driver.id}>
                  <div>
                    <div className="t">{driver.name}</div>
                    <div className="d">
                      {driver.license_type || '未填准驾车型'}
                      {driver.hire_date ? ` · 入职 ${fmtDate(driver.hire_date)}` : ''}
                    </div>
                  </div>
                  <button
                    className="btn sm"
                    type="button"
                    disabled={busy}
                    onClick={() => setCreateSeed(driver)}
                  >
                    一键建号
                  </button>
                </div>
              ))}
            </div>

            {/* 只有一页时整条页脚都不渲染 —— 一个「上一页/下一页」都点不动的横条纯属噪音 */}
            {pendingPages > 1 ? (
              <div className="audit-more">
                <button
                  className="btn ghost"
                  type="button"
                  disabled={pendingPageSafe <= 1}
                  onClick={() => setPendingPage(pendingPageSafe - 1)}
                >
                  上一页
                </button>
                <span className="cell-sub">
                  共 {pending.length} 人 · 第 {(pendingPageSafe - 1) * PENDING_PAGE_SIZE + 1}–
                  {(pendingPageSafe - 1) * PENDING_PAGE_SIZE + pendingRows.length} 人 · 第{' '}
                  {pendingPageSafe}/{pendingPages} 页
                </span>
                <button
                  className="btn ghost"
                  type="button"
                  disabled={pendingPageSafe >= pendingPages}
                  onClick={() => setPendingPage(pendingPageSafe + 1)}
                >
                  下一页
                </button>
              </div>
            ) : null}

            <div className="cell-sub" style={{ marginTop: 10 }}>
              从驾驶员建的账号固定是<strong>录入员</strong>：能看全站数据、能录自己的记录，
              但改不了删不了别人录的，也没有系统管理入口。
            </div>
          </div>
        ) : null}

        {loading && !data ? (
          <div className="card-body">
            <div className="cell-sub">正在加载账号…</div>
          </div>
        ) : users.length === 0 ? (
          <EmptyState text="还没有账号" />
        ) : (
          <div className="table-wrap table-cards">
            <table>
              <thead>
                <tr>
                  <th>姓名</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>关联驾驶员</th>
                  <th>最近登录</th>
                  <th className="actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((row) => {
                  const self = row.id === user?.id
                  const driverName = row.driver_id ? nameByDriver.get(row.driver_id) : null
                  const tags = [self ? '当前账号' : null, row.must_change_password ? '初始密码未改' : null]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <tr key={row.id}>
                      <Td label="姓名" heading>
                        <strong>{row.display_name}</strong>
                        <div className="cell-sub">{tags || `账号 ID ${row.id}`}</div>
                      </Td>
                      <Td label="角色">
                        <span className={`badge ${ROLE_TONE[row.role]}`}>{ROLE_LABEL[row.role]}</span>
                      </Td>
                      <Td label="状态">
                        {row.active ? (
                          <span className="badge ok">启用</span>
                        ) : (
                          <span className="badge muted">已停用</span>
                        )}
                      </Td>
                      <Td label="关联驾驶员">{driverName ?? <span className="cell-sub">—</span>}</Td>
                      <Td label="最近登录">
                        {row.last_seen_at ? fmtDateTime(row.last_seen_at) : <span className="cell-sub">从未登录</span>}
                      </Td>
                      <Td label="操作" className="actions">
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy}
                          onClick={() => setEditTarget(row)}
                        >
                          编辑
                        </button>{' '}
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy}
                          onClick={() => setPwdTarget(row)}
                        >
                          重置密码
                        </button>{' '}
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy || self}
                          title={self ? '不能停用自己的账号' : undefined}
                          onClick={() => void toggleActive(row)}
                        >
                          {row.active ? '停用' : '启用'}
                        </button>
                      </Td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="cell-sub" style={{ padding: '0 18px 16px' }}>
          角色改动<strong>立刻生效</strong>：判定全在服务端（is_admin / is_viewer 都读 app_members.role），
          对方刷新页面即是新权限，不用等登录过期。停用会同时作废他的登录令牌。
          <br />
          自己那一行既不能停用、也不能把自己降级 —— 避免把管理员锁在门外；服务端还会再拦一道。
        </div>
      </div>

      {createSeed !== undefined ? (
        <CreateUserModal
          seed={createSeed}
          drivers={linkableDrivers(null)}
          busy={busy}
          onClose={() => setCreateSeed(undefined)}
          onSubmit={(draft) => void submitCreate(draft)}
        />
      ) : null}

      {editTarget ? (
        <EditUserModal
          target={editTarget}
          drivers={linkableDrivers(editTarget.driver_id)}
          self={editTarget.id === user?.id}
          busy={busy}
          onClose={() => setEditTarget(null)}
          onSubmit={(draft) => void saveEdit(editTarget, draft)}
        />
      ) : null}

      {pwdTarget ? (
        <PasswordModal
          target={pwdTarget}
          busy={busy}
          onClose={() => setPwdTarget(null)}
          onSubmit={(password) => void submitReset(pwdTarget, password)}
        />
      ) : null}

      {created ? (
        <Modal
          title="账号已创建"
          onClose={() => setCreated(null)}
          footer={
            <button className="btn" type="button" onClick={() => setCreated(null)}>
              知道了
            </button>
          }
        >
          <div className="notice ok" style={{ marginTop: 0 }}>
            把<strong>姓名</strong>和<strong>初始密码</strong>当面或打电话告诉本人。他首次登录时系统会要求
            改成自己的密码，改完初始密码就作废了。
          </div>
          <div className="field">
            <label>登录姓名</label>
            <input className="input" value={created.user.display_name} readOnly />
          </div>
          <div className="field">
            <label>初始密码</label>
            <input className="input" value={created.initialPassword ?? ''} readOnly />
            <span className="hint">本人首次登录必须修改，改完即失效。</span>
          </div>
          <div className="field">
            <label>账号标识</label>
            <input className="input" value={created.user.email ?? '—'} readOnly />
            <span className="hint">系统内部用的标识，本人用姓名登录即可，这行不用告诉他。</span>
          </div>
        </Modal>
      ) : null}
    </>
  )
}

/* ------------------------------------------------------------------ 建号弹层 */

function CreateUserModal({
  seed,
  drivers,
  busy,
  onClose,
  onSubmit,
}: {
  /** 从某个驾驶员一键建号时带进来；手工建号传 null */
  seed: PendingDriver | null
  drivers: PendingDriver[]
  busy: boolean
  onClose: () => void
  onSubmit: (draft: CreateDraft) => void
}) {
  const [name, setName] = useState(seed?.name ?? '')
  const [driverId, setDriverId] = useState(seed?.id ?? '')
  const [role, setRole] = useState<Role>('editor')
  const [password, setPassword] = useState('')

  // 绑了驾驶员的账号只能是录入员 —— 与 fleet-auth 的校验同一口径。
  // 角色框因此锁死并说明原因，而不是让用户选完再被服务端拒回来。
  const lockedToEditor = driverId !== ''

  return (
    <Modal
      title={seed ? `为 ${seed.name} 建号` : '新建账号'}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose}>
            取消
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => onSubmit({ name, role, driverId, password })}
          >
            创建
          </button>
        </>
      }
    >
      <div className="field">
        <label>姓名</label>
        <input
          className="input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="登录时输入的姓名，如：张三"
        />
        <span className="hint">重名会自动加序号（张三 → 张三1），不会覆盖已有的账号。</span>
      </div>

      {seed ? null : (
        <div className="field">
          <label>关联驾驶员</label>
          <select
            className="select"
            value={driverId}
            onChange={(event) => {
              const next = event.target.value
              setDriverId(next)
              // 选了驾驶员就锁成录入员，顺手把角色拉回来
              if (next) setRole('editor')
            }}
          >
            <option value="">不关联（如：车队长、只读账号）</option>
            {drivers.map((driver) => (
              <option key={driver.id} value={driver.id}>
                {driver.name}
              </option>
            ))}
          </select>
          <span className="hint">关联后可在驾驶员列表里看到他的账号状态，且一个驾驶员只能有一个账号。</span>
        </div>
      )}

      <div className="field">
        <label>角色</label>
        <select
          className="select"
          value={role}
          disabled={lockedToEditor}
          onChange={(event) => setRole(event.target.value as Role)}
        >
          {ROLES.map((item) => (
            <option key={item} value={item}>
              {ROLE_LABEL[item]}
            </option>
          ))}
        </select>
        <span className="hint">
          {lockedToEditor ? '从驾驶员建的账号固定为录入员。' : ROLE_HINT[role]}
        </span>
      </div>

      <div className="field">
        <label>初始密码</label>
        <input
          className="input"
          type="text"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="留空则使用服务端配置的初始密码（INITIAL_PASSWORD）"
        />
        <span className="hint">本人首次登录会被强制修改，所以这里用默认值就够了。</span>
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------------ 编辑弹层 */

function EditUserModal({
  target,
  drivers,
  self,
  busy,
  onClose,
  onSubmit,
}: {
  target: ManagedUser
  drivers: PendingDriver[]
  /** 是不是当前登录的这个账号 —— 自己的角色不允许改（服务端也拦） */
  self: boolean
  busy: boolean
  onClose: () => void
  onSubmit: (draft: { name: string; role: Role; driverId: string }) => void
}) {
  const [name, setName] = useState(target.display_name)
  const [role, setRole] = useState<Role>(target.role)
  const [driverId, setDriverId] = useState(target.driver_id ?? '')

  const lockedToEditor = driverId !== ''

  return (
    <Modal
      title={`编辑账号 · ${target.display_name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose}>
            取消
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => onSubmit({ name, role, driverId })}
          >
            保存
          </button>
        </>
      }
    >
      <div className="field">
        <label>姓名</label>
        <input
          className="input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="登录时输入的姓名"
        />
        <span className="hint">
          改姓名<strong>不影响登录</strong>：他是用姓名登录的，改完要一并告诉他新名字。
        </span>
      </div>

      <div className="field">
        <label>角色</label>
        <select
          className="select"
          value={role}
          // 自己那一行锁死角色：服务端拒绝「取消自己的管理员身份」
          disabled={self || lockedToEditor}
          onChange={(event) => setRole(event.target.value as Role)}
        >
          {ROLES.map((item) => (
            <option key={item} value={item}>
              {ROLE_LABEL[item]}
            </option>
          ))}
        </select>
        <span className="hint">
          {self
            ? '不能修改自己的角色 —— 请用另一个管理员的账号来调整。'
            : lockedToEditor
              ? '绑定了驾驶员的账号固定为录入员。'
              : ROLE_HINT[role]}
        </span>
      </div>

      <div className="field">
        <label>关联驾驶员</label>
        <select className="select" value={driverId} onChange={(event) => setDriverId(event.target.value)}>
          <option value="">不关联</option>
          {drivers.map((driver) => (
            <option key={driver.id} value={driver.id}>
              {driver.name}
            </option>
          ))}
        </select>
        <span className="hint">一个驾驶员只能对应一个账号；有人已关联的驾驶员不在这个列表里。</span>
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------------ 重置密码弹层 */

function PasswordModal({
  target,
  busy,
  onClose,
  onSubmit,
}: {
  target: ManagedUser
  busy: boolean
  onClose: () => void
  onSubmit: (password: string) => void
}) {
  const [draft, setDraft] = useState('')
  const [confirm, setConfirm] = useState('')
  const mismatch = confirm.length > 0 && draft !== confirm

  return (
    <Modal
      title={`重置密码 · ${target.display_name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose}>
            取消
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy || draft.length < 6 || draft !== confirm}
            onClick={() => onSubmit(draft)}
          >
            确认重置
          </button>
        </>
      }
    >
      <div className="notice warn" style={{ marginTop: 0 }}>
        这是自建部署「忘记密码」的兜底手段 —— 本系统不发邮件，用户无法自助找回。
        重置后该账号在<strong>所有设备</strong>上的登录都会失效，需要把新密码当面告知本人；
        他下次登录还会被要求改一次。
      </div>
      <div className="field">
        <label>账号</label>
        <input className="input" value={target.display_name} readOnly />
      </div>
      <div className="field">
        <label>新密码</label>
        <input
          className="input"
          type="text"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="留空使用服务端初始密码，或指定一次性临时密码"
        />
      </div>
      <div className="field">
        <label>确认新密码</label>
        <input
          className="input"
          type="text"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          placeholder="再输一次"
        />
        {/* 密码是管理员要口头转告的，所以这里用明文输入框而不是 type="password" */}
        <span className="hint err">
          {mismatch ? '两次输入的密码不一致' : '密码 6–200 位。明文显示是为了方便核对后再告知本人。'}
        </span>
      </div>
    </Modal>
  )
}
