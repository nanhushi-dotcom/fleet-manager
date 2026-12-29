import type { BackupTables } from '../lib/backup'
import type { Vehicle } from '../types'
import { db, describeError, fail, rpc } from './db'

/** 终端用户档案（app_members），由登录流程自动登记 */
export interface Member {
  user_id: string
  email: string | null
  nickname: string | null
  note: string | null
  created_at: string
  last_seen_at: string
}

/** 管理员名单（app_admins） */
export interface AdminEntry {
  user_id: string
  email: string | null
  note: string | null
  created_at: string
}

/** 单个账号的业务数据量，由 admin_tenant_stats() 在服务端聚合 */
export interface TenantStat {
  owner: string
  vehicles: number
  policies: number
  maintenance: number
}

/**
 * 只读用户名单（app_viewers）。
 *
 * 云端没有「管理员直接开账号」的接口（平台明确不支持 admin user mutations），
 * 所以「增加用户」= 按邮箱授权：管理员先把邮箱写进这张表，那个人用同一邮箱自行注册，
 * 登录后自动获得只读身份（判定逻辑在服务端的 is_viewer()，按 JWT 里的邮箱匹配）。
 */
export interface Viewer {
  email: string
  note: string | null
  created_by: string | null
  created_at: string
}

/**
 * 当前账号是否管理员。
 * 走 RPC 调服务端 is_admin()，权限判定不依赖前端状态。
 * 失败一律按「不是管理员」处理，避免网络抖动把普通用户提权。
 */
export async function fetchIsAdmin(): Promise<boolean> {
  try {
    return (await rpc<boolean>('is_admin', {})) === true
  } catch {
    return false
  }
}

/**
 * 当前账号是否为只读用户。
 *
 * 判定在服务端（is_viewer()）做：那里会把管理员排除在外 ——
 * 万一管理员把自己的邮箱也加进了名单，也不会把自己锁成只读。
 *
 * 两个后端都有这个函数（自建侧见 deploy/db/init/001_schema.sql），走同一条路径。
 * 失败仍按「不是只读」处理：宁可界面多给权限，也不能把正常用户误降级成只读；
 * 真正的写限制由服务端 9 条策略里的 NOT is_viewer() 兜底，这里只是界面门禁。
 */
export async function fetchIsViewer(): Promise<boolean> {
  try {
    return (await rpc<boolean>('is_viewer', {})) === true
  } catch {
    return false
  }
}

/**
 * 邮箱一律小写后入库。
 * 表上有 CHECK (email = lower(email))，服务端的 is_viewer() 也按小写比对，
 * 三处口径必须一致，否则会出现「名单里有、登录却不生效」。
 */
export function normalizeViewerEmail(email: string): string {
  return email.trim().toLowerCase()
}

export async function listViewers(): Promise<Viewer[]> {
  const { data, error } = await db
    .from('app_viewers')
    .select('*')
    .order('created_at', { ascending: true })
  if (error) fail(error)
  return (data ?? []) as unknown as Viewer[]
}

/** 只写 email 与 note；created_by 由库里的 DEFAULT auth.uid() 兜，前端不下发任何 id */
export async function addViewer(email: string, note: string | null): Promise<void> {
  const { error } = await db
    .from('app_viewers')
    .insert({ email: normalizeViewerEmail(email), note: note || null })
  if (error) fail(error)
}

export async function removeViewer(email: string): Promise<boolean> {
  const { data, error } = await db.from('app_viewers').delete().eq('email', email).select()
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}

/** app_settings 是公开只读的单行表，登录前也能读，用于决定是否展示注册入口 */
export async function fetchRegistrationOpen(): Promise<boolean> {
  const { data, error } = await db.from('app_settings').select('registration_open').maybeSingle()
  if (error) fail(error)
  const row = data as { registration_open?: boolean } | null
  return row?.registration_open !== false
}

/**
 * 写注册开关（仅管理员）。
 *
 * ⚠️ 两道防线缺一不可：
 * 1. **单行表也必须带主键过滤**（铁律 10）。`app_settings` 只有一行、主键 `id` 恒为 true，
 *    但「无过滤 UPDATE 靠 RLS 收窄」在本项目已经造成过真实的整表覆写事故
 *    （详见下面 `touchMember` 的注释）。写法与同源的 `setVendors` 保持一致。
 * 2. **必须判影响行数**（铁律 5）：非管理员时 RLS 是「静默 0 行」而不是报错，
 *    不判就会把失败当成功 —— 开关在界面上切了、库里没变，刷新又弹回去。
 *
 * @returns 是否真的写进去了；false 表示一行都没改到，调用方据此提示失败、别翻本地开关。
 */
export async function setRegistrationOpen(open: boolean): Promise<boolean> {
  const { data, error } = await db
    .from('app_settings')
    .update({ registration_open: open, updated_at: new Date().toISOString() })
    .eq('id', true)
    .select()
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}

/**
 * 登录时登记/刷新自己的档案。
 * 全程不抛错——档案登记失败不该挡住用户登录。
 *
 * 两个后端都调 touch_member() RPC，函数体内用 auth.uid() 定位本人那一行，
 * 满足「前端永不下发 user_id」这条既有约定。
 *
 * ⚠️ 云端原先走的是「无过滤 UPDATE，声称靠 RLS 自动收窄到本人那一行」——这是**错的**，
 * 且已造成真实数据损坏：
 *   RLS 是 permissive 策略取 OR。普通用户只有 members_self（user_id = auth.uid()），
 *   确实会被收窄；但**管理员额外拥有 members_admin（is_admin() → 全表 ALL）**，
 *   于是管理员每次登录/刷新都会把**所有**成员的 email / nickname / last_seen_at
 *   覆写成管理员自己的值（静默、无报错）。
 *   症状：只读用户名单里明明已注册的人永远显示「待注册」，
 *        且 app_members 里所有人的邮箱都变成管理员邮箱、last_seen_at 完全相同。
 * 现已补上云端 touch_member()（与 deploy/db/init/001_schema.sql 里的自建版逐字一致），
 * 两个后端从此走同一条路径，不再依赖 RLS 的收窄行为。
 */
export async function touchMember(email: string | null, nickname: string | null): Promise<void> {
  try {
    await rpc('touch_member', { p_email: email, p_nickname: nickname })
  } catch (error) {
    console.warn('[app_members] 登记失败：', describeError(error))
  }
}

export async function listMembers(): Promise<Member[]> {
  const { data, error } = await db
    .from('app_members')
    .select('*')
    .order('created_at', { ascending: false })
  if (error) fail(error)
  return (data ?? []) as unknown as Member[]
}

export async function listAdmins(): Promise<AdminEntry[]> {
  const { data, error } = await db
    .from('app_admins')
    .select('*')
    .order('created_at', { ascending: true })
  if (error) fail(error)
  return (data ?? []) as unknown as AdminEntry[]
}

export async function addAdmin(input: {
  user_id: string
  email?: string | null
  note?: string | null
}): Promise<void> {
  const { error } = await db.from('app_admins').insert({ ...input })
  if (error) fail(error)
}

export async function removeAdmin(userId: string): Promise<boolean> {
  const { data, error } = await db.from('app_admins').delete().eq('user_id', userId).select()
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}

export async function setMemberNote(userId: string, note: string | null): Promise<boolean> {
  const { data, error } = await db.from('app_members').update({ note }).eq('user_id', userId).select()
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}

/**
 * 跨账号查看：业务表本身仍是 owner-only 的严格隔离，
 * 只有服务端 admin_tenant_stats() / admin_vehicles_of() 这两个
 * SECURITY DEFINER 函数能跨账号读，且函数内部先校验 is_admin()。
 */
export async function tenantStats(): Promise<TenantStat[]> {
  try {
    return (await rpc<TenantStat[]>('admin_tenant_stats', {})) ?? []
  } catch {
    return []
  }
}

export async function vehiclesOf(ownerId: string): Promise<Vehicle[]> {
  return (await rpc<Vehicle[]>('admin_vehicles_of', { p_owner: ownerId })) ?? []
}

/**
 * 全量备份：由服务端 admin_backup() 一次吐出 **10 张表**（表目见 `lib/backup.ts` 的
 * `BACKUP_TABLE_ORDER`，两份清单必须一致）。
 * 走 SECURITY DEFINER RPC 而不是逐表直查——业务表是严格 owner-only 的，
 * 直查只能拿到管理员自己名下的行，多账号时备份会悄悄缺数据。
 */
export async function fetchBackup(): Promise<BackupTables> {
  return (await rpc<BackupTables>('admin_backup', {})) ?? {}
}

/**
 * 备份卡片「当前行数」：一次往返拿全站 10 张表的真实行数。
 *
 * 为什么不让前端逐表 count：云端业务表是 owner-only 的，直查只能数到自己名下，
 * 多账号时数字会偏小且没人看得出来。取不到就返回空对象 —— 界面照旧显示「—」，
 * 不编造 0。
 */
export async function backupRowCounts(): Promise<Record<string, number>> {
  try {
    const data = await rpc<Record<string, number>>('admin_table_counts', {})
    return data ?? {}
  } catch {
    return {}
  }
}
