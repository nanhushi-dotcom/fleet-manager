/**
 * 平台设置里两份「有序名单」的读写：服务商（`vendors`）与所属站点（`sites`）。
 *
 * 与 `api/admin.ts` 里那对 `fetchRegistrationOpen` / `setRegistrationOpen` 同源
 * （都是 `app_settings` 单行表），但**刻意不合并**：注册开关是登录流程与管理员页在用的，
 * 这两份名单要被**普通用户**的维保页 / 车辆页调用，放在 admin 模块里语义不对、
 * 也容易让人误以为需要管理员身份才能读。
 *
 * 权限（全在服务端，前端这两处只是门禁）：
 * - 读：`settings_read_all` —— anon + authenticated 都可读，所以只读用户、甚至登录页也读得到
 * - 写：`settings_admin_write` —— 仅 `is_admin()`，非管理员会被 RLS 拦成 0 行
 */
import { db, describeError, fail } from './db'
import { normalizeVendors } from '../lib/vendors'
import { normalizeSites } from '../lib/sites'
import { DEFAULT_MAINTENANCE_VENDORS, DEFAULT_VEHICLE_SITES } from '../types'

/**
 * 读服务商名单。
 *
 * 读不到（网络异常 / 列还没迁移 / 库返回怪形状）**不抛错**：一个下拉列表的配置
 * 不该把整个维保页挡掉，回退出厂默认值即可 —— 此时管理员去系统管理页会看到
 * 保存失败，那条线索足够定位问题。
 */
export async function fetchVendors(): Promise<string[]> {
  try {
    const { data, error } = await db.from('app_settings').select('vendors').maybeSingle()
    if (error) throw error
    const row = data as { vendors?: unknown } | null
    return normalizeVendors(row?.vendors, DEFAULT_MAINTENANCE_VENDORS)
  } catch (error) {
    console.warn('[vendors] 读取服务商名单失败，回退出厂默认值：', describeError(error))
    return normalizeVendors(null, DEFAULT_MAINTENANCE_VENDORS)
  }
}

/**
 * 写服务商名单（仅管理员）。
 *
 * 返回是否真的写进去了：服务端 RLS 对非管理员是「静默 0 行」而不是报错
 * （铁律 5：更新/删除必须 `.select()` 后判 `data.length`），
 * 所以调用方**必须**看这个布尔值，别当成永远成功。
 *
 * 落库前统一清洗；清洗后为空会回退成出厂默认 —— 即「管理员清空名单」等于「恢复默认」，
 * 界面上已禁止删到最后一家，这道兜底是给手工改库留的保险。
 */
export async function setVendors(list: readonly string[]): Promise<boolean> {
  const vendors = normalizeVendors(list, DEFAULT_MAINTENANCE_VENDORS)
  const { data, error } = await db
    .from('app_settings')
    // 单行表仍带主键过滤：意图明确，也免去将来若真出现第二行时的静默覆写（铁律 10）
    .update({ vendors, updated_at: new Date().toISOString() })
    .eq('id', true)
    .select()
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}

/**
 * 读「所属站点」名单 —— 与 `fetchVendors` 同源同纪律（`app_settings` 单行表）。
 *
 * 读不到（网络异常 / 列还没迁移 / 库返回怪形状）**不抛错**：车辆页、仪表盘
 * 都要用这份名单渲染下拉与分列，一个配置项不该把整页挡掉，回退出厂默认即可。
 */
export async function fetchSites(): Promise<string[]> {
  try {
    const { data, error } = await db.from('app_settings').select('sites').maybeSingle()
    if (error) throw error
    const row = data as { sites?: unknown } | null
    return normalizeSites(row?.sites, DEFAULT_VEHICLE_SITES)
  } catch (error) {
    console.warn('[sites] 读取站点名单失败，回退出厂默认值：', describeError(error))
    return normalizeSites(null, DEFAULT_VEHICLE_SITES)
  }
}

/**
 * 写「所属站点」名单（仅管理员）—— 与 `setVendors` 同样的返回值纪律：
 * 服务端 RLS 对非管理员是「静默 0 行」，调用方**必须**看这个布尔值。
 * 清洗后为空会回退成出厂默认（给手工改库留的保险）。
 */
export async function setSites(list: readonly string[]): Promise<boolean> {
  const sites = normalizeSites(list, DEFAULT_VEHICLE_SITES)
  const { data, error } = await db
    .from('app_settings')
    // 单行表仍带主键过滤（铁律 10）
    .update({ sites, updated_at: new Date().toISOString() })
    .eq('id', true)
    .select()
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}
