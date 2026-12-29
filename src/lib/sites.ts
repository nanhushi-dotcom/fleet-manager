/**
 * 所属站点名单（`app_settings.sites`）的**纯函数层**：清洗、增删、排序、选项合成。
 *
 * 与 `lib/vendors.ts`（服务商）同一套做法、同一套纪律：
 * ⚠️ 这里必须是纯函数、且**不 import 任何网络代码** —— 只有这样才能被 esbuild
 *    单独打包跑单测（铁律 8：纯函数放 lib，与库的交互放 api）。
 *    读写库的两个函数在 `api/settings.ts`。
 *
 * 名单的真源是数据库（管理员在「系统管理 → 所属站点」里维护），
 * `types.ts` 的 `DEFAULT_VEHICLE_SITES` 只是**出厂默认 / 兜底**。
 */
import { DEFAULT_VEHICLE_SITES } from '../types'

/** 单个站点名的长度上限（与表单输入框的 maxLength 一致） */
export const SITE_NAME_MAX = 30

/** 名单长度上限 —— 站点比服务商少得多，正常单位三五个封顶 */
export const SITE_LIST_MAX = 20

/** 比较用：去掉首尾空白 + 转小写。中文无大小写，但站点名里可能混英文缩写 */
function keyOf(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * 把库里的值清洗成规整的字符串数组（清洗规则与服务商一致，见 lib/vendors.ts）。
 *
 * @param fallback 清洗结果为空时用它兜底。**默认不兜底（返回空数组）**，
 *   由调用方决定要不要给出厂默认 —— 读取时该兜（下拉框不能空白），
 *   写入时不该悄悄替换掉管理员刚清空的列表。
 */
export function normalizeSites(raw: unknown, fallback: readonly string[] = []): string[] {
  const out: string[] = []
  if (Array.isArray(raw)) {
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const name = item.trim().slice(0, SITE_NAME_MAX)
      if (!name) continue
      const key = keyOf(name)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(name)
      if (out.length >= SITE_LIST_MAX) break
    }
  }
  if (out.length > 0) return out
  // 兜底值同样要清洗：它来自代码常量，但也可能被写成空串 / 重复项
  const fromFallback = fallback.map((name) => name.trim().slice(0, SITE_NAME_MAX))
  return fromFallback
    .filter(
      (name, index) => name && fromFallback.findIndex((x) => keyOf(x) === keyOf(name)) === index,
    )
    .slice(0, SITE_LIST_MAX)
}

/**
 * 追加一个站点。已存在（忽略大小写与首尾空白）则**原样返回**，不做重复添加 ——
 * 界面上会提示「已在名单里」，但即便提示被忽略，数据也不该被写脏。
 */
export function addSite(list: readonly string[], name: string): string[] {
  const current = normalizeSites(list)
  const value = name.trim().slice(0, SITE_NAME_MAX)
  if (!value) return current
  if (current.length >= SITE_LIST_MAX) return current
  if (current.some((item) => keyOf(item) === keyOf(value))) return current
  return [...current, value]
}

/**
 * 移除一个站点，不存在则原样返回。
 *
 * ⚠️ **本函数允许删到空数组** —— 「至少留一个」是界面层的约束，不在这里做。
 * 与服务商同样的语义：只动名单，不改已有车辆的 `site` 值。
 */
export function removeSite(list: readonly string[], name: string): string[] {
  const current = normalizeSites(list)
  const key = keyOf(name)
  return current.filter((item) => keyOf(item) !== key)
}

/**
 * 上移 / 下移一项（`delta = -1` / `+1`）。
 *
 * 顺序有两层意义：第 0 项是新建车辆的默认站点；仪表盘「车辆状态分布」
 * 也按这个顺序分列（第 0 项在最左，窄屏在最上）。
 */
export function moveSite(list: readonly string[], name: string, delta: number): string[] {
  const current = normalizeSites(list)
  const key = keyOf(name)
  const from = current.findIndex((item) => keyOf(item) === key)
  if (from < 0) return current
  const to = from + delta
  if (to < 0 || to >= current.length) return current
  const next = [...current]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

/**
 * 生成下拉框的选项列表 = **配置的名单** + **当前值（若不在名单里）**。
 *
 * 补当前值这一步是必需的：历史车辆里可能存着已被管理员从名单删掉的站点，
 * 编辑那辆旧车时若不补进去，`<select>` 的 value 匹配不到任何 `<option>`，
 * 浏览器会静默显示成第一项 —— 用户一保存就把原值改掉了（静默数据损坏）。
 * 补在末尾而不是插到首位：免得它抢了「第 0 项 = 默认值」的位置。
 */
export function siteOptions(list: readonly string[], current?: string | null): string[] {
  const current_ = normalizeSites(list)
  const value = (current ?? '').trim()
  if (!value) return current_
  if (current_.some((item) => keyOf(item) === keyOf(value))) return current_
  return [...current_, value]
}

/** 新建车辆时的默认站点 = 名单第一项；名单为空则为 `''` */
export function defaultSite(list: readonly string[]): string {
  return normalizeSites(list)[0] ?? ''
}

/** 出厂默认名单（清洗后）—— 供「恢复默认」这类入口使用，也是读取失败时的兜底 */
export function factorySites(): string[] {
  return normalizeSites(DEFAULT_VEHICLE_SITES)
}
