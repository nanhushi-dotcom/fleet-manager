/**
 * 服务商名单（`app_settings.vendors`）的**纯函数层**：清洗、增删、排序、选项合成。
 *
 * ⚠️ 这里必须是纯函数、且**不 import 任何网络代码** —— 只有这样才能被 esbuild
 *    单独打包跑单测（铁律 8：纯函数放 lib，与库的交互放 api）。
 *    读写库的两个函数在 `api/settings.ts`。
 *
 * 名单的真源是数据库（管理员在「系统管理 → 服务商」里维护），
 * `types.ts` 的 `DEFAULT_MAINTENANCE_VENDORS` 只是**出厂默认 / 兜底**。
 */
import { DEFAULT_MAINTENANCE_VENDORS } from '../types'

/** 单个服务商名的长度上限（与表单输入框的 maxLength 一致） */
export const VENDOR_NAME_MAX = 60

/** 名单长度上限 —— 防手滑把一大段文本粘进来，正常车队远用不到这么多 */
export const VENDOR_LIST_MAX = 50

/** 比较用：去掉首尾空白 + 转小写。中文无大小写，但英文服务商名会撞 */
function keyOf(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * 把库里的值清洗成规整的字符串数组。
 *
 * 库里的值虽由本系统的界面维护，仍按「外部输入」对待 —— 手工改库、旧版本数据、
 * 将来别的入口写入都可能带来意外形状，宁可在这一处收敛：
 * - 不是数组（`null` / 字符串 / 对象 / 数字）→ 空数组
 * - 元素不是字符串 → 丢掉（不 `String()` 强转：`["a", 1]` 里的 1 是脏数据，不是"1"）
 * - 首尾空白 → trim；trim 后为空 → 丢掉
 * - 超长 → 截到 `VENDOR_NAME_MAX`
 * - 重复（忽略大小写）→ **只留第一次出现的位置**（顺序有意义，第 0 项是默认值）
 * - 超过 `VENDOR_LIST_MAX` → 截取前 N 个
 *
 * @param fallback 清洗结果为空时用它兜底。**默认不兜底（返回空数组）**，
 *   由调用方决定要不要给出厂默认 —— 读取时该兜（下拉框不能空白），
 *   写入时不该悄悄替换掉管理员刚清空的列表。
 */
export function normalizeVendors(raw: unknown, fallback: readonly string[] = []): string[] {
  const out: string[] = []
  if (Array.isArray(raw)) {
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const name = item.trim().slice(0, VENDOR_NAME_MAX)
      if (!name) continue
      const key = keyOf(name)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(name)
      if (out.length >= VENDOR_LIST_MAX) break
    }
  }
  if (out.length > 0) return out
  // 兜底值同样要清洗：它来自代码常量，但也可能被写成空串 / 重复项
  const fromFallback = fallback.map((name) => name.trim().slice(0, VENDOR_NAME_MAX))
  return fromFallback
    .filter(
      (name, index) => name && fromFallback.findIndex((x) => keyOf(x) === keyOf(name)) === index,
    )
    .slice(0, VENDOR_LIST_MAX)
}

/**
 * 追加一家服务商。
 * 已存在（忽略大小写与首尾空白）则**原样返回**，不做重复添加 ——
 * 界面上会提示「已在名单里」，但即便提示被忽略，数据也不该被写脏。
 * 名称 trim 后为空、或超长、或名单已达上限时同样原样返回。
 */
export function addVendor(list: readonly string[], name: string): string[] {
  const current = normalizeVendors(list)
  const value = name.trim().slice(0, VENDOR_NAME_MAX)
  if (!value) return current
  if (current.length >= VENDOR_LIST_MAX) return current
  if (current.some((item) => keyOf(item) === keyOf(value))) return current
  return [...current, value]
}

/**
 * 移除一家服务商，不存在则原样返回。
 *
 * ⚠️ **本函数允许删到空数组** —— 「至少留一家」是界面层的约束，
 * 不在这里做：纯函数该老实反映输入，策略留给调用方。
 */
export function removeVendor(list: readonly string[], name: string): string[] {
  const current = normalizeVendors(list)
  const key = keyOf(name)
  return current.filter((item) => keyOf(item) !== key)
}

/**
 * 上移 / 下移一项（`delta = -1` / `+1`）。
 *
 * 越界（已在首位还上移、已在末位还下移）、或目标不在名单里 → 原样返回。
 * 顺序有意义：第 0 项是新建记录时的默认值，「上移」就是把常用那家顶成默认。
 */
export function moveVendor(list: readonly string[], name: string, delta: number): string[] {
  const current = normalizeVendors(list)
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
 * 补当前值这一步是必需的：历史记录里可能存着已被管理员从名单删掉的服务商，
 * 编辑那条旧记录时若不补进去，`<select>` 的 value 匹配不到任何 `<option>`，
 * 浏览器会静默显示成第一项 —— 用户一保存就把原值改掉了（静默数据损坏）。
 * 补在末尾而不是插到首位：免得它抢了「第 0 项 = 默认值」的位置。
 */
export function vendorOptions(list: readonly string[], current?: string | null): string[] {
  const current_ = normalizeVendors(list)
  const value = (current ?? '').trim()
  if (!value) return current_
  if (current_.some((item) => keyOf(item) === keyOf(value))) return current_
  return [...current_, value]
}

/** 新建记录时的默认服务商 = 名单第一项；名单为空则为 `''`（此时表单里也选不出别家） */
export function defaultVendor(list: readonly string[]): string {
  return normalizeVendors(list)[0] ?? ''
}

/** 出厂默认名单（清洗后）—— 供「恢复默认」这类入口使用，也是读取失败时的兜底 */
export function factoryVendors(): string[] {
  return normalizeVendors(DEFAULT_MAINTENANCE_VENDORS)
}
