/**
 * APK 自更新：启动时比对版本 → 从 NAS 下载 → 拉起系统安装器。
 *
 * 只在安卓壳（APK）里有意义 —— 网页版 `canSelfUpdate` 恒为 false，
 * 所以这套逻辑在浏览器里是死代码，不会去请求 version.json。
 *
 * 两处刻意的设计：
 *
 * 1. **版本清单也走原生取**（plugin.fetchText），不用 window.fetch。
 *    APK 里 WebView 的 origin 是 https://localhost，而更新源在 NAS 域名上，
 *    属于跨域；/rest/ 和 /auth/ 能跨域是因为 PostgREST 与 fleet-auth 自己带了
 *    CORS 头，而 version.json 是 nginx 返回的静态文件，没有这层保障。
 *    走原生 HTTP 就没有同源策略这回事，少一个随时会断裂的依赖。
 *
 * 2. **任何一步失败都只是「更新不了」，绝不抛给上层**。
 *    调用方（UpdateGate）全部 catch 掉静默处理：更新是锦上添花，
 *    不能让网络不通的早晨把整个应用卡在启动页。
 */
import type { PluginListenerHandle } from '@capacitor/core'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { API_BASE } from '../backend'

/** NAS 上由 scripts/publish-apk.mjs 生成的版本清单 */
export interface UpdateManifest {
  versionCode: number
  versionName: string
  /** 相对路径（推荐，换域名不用改）或绝对地址 */
  url: string
  size?: number
  sha256?: string
  /** 更新说明，来自 README 版本历史表，一行为一条 */
  notes?: string[]
  releasedAt?: string
}

export interface UpdateInfo extends UpdateManifest {
  /** 已补成绝对地址、可直接交给原生下载的 URL */
  downloadUrl: string
  /** 本机当前版本，用于展示「1.3.0 → 1.4.0」 */
  currentVersionName: string
}

export interface UpdateProgress {
  received: number
  total: number
  /** 0–100；服务端没给 Content-Length 时为 -1 */
  percent: number
}

/** 更新历史里的单个版本 */
export interface ChangelogEntry {
  versionCode: number
  versionName: string
  /** 发布日期。README 表里没有日期列，只有「从这套机制上线之后」发的版本才有 */
  releasedAt?: string
  notes: string[]
}

export interface UpdateHistory {
  versions: ChangelogEntry[]
}

export interface LocalVersion {
  versionCode: number
  versionName: string
}

/** 「检查更新」按钮的三种结果 */
export type CheckResult =
  | { kind: 'update'; info: UpdateInfo }
  | { kind: 'latest'; currentVersionName: string }
  | { kind: 'unsupported' }

interface FleetUpdaterPlugin {
  getVersion(): Promise<{ versionCode: number; versionName: string }>
  canInstall(): Promise<{ allowed: boolean }>
  openInstallSettings(): Promise<void>
  fetchText(options: { url: string }): Promise<{ text: string }>
  downloadAndInstall(options: {
    url: string
    fileName: string
    sha256?: string
    size?: number
  }): Promise<{ path: string; size: number }>
  addListener(
    eventName: 'progress',
    listener: (event: UpdateProgress) => void,
  ): Promise<PluginListenerHandle>
}

/** 与 android/.../FleetUpdaterPlugin.java 的 @CapacitorPlugin(name=...) 必须一致 */
const FleetUpdater = registerPlugin<FleetUpdaterPlugin>('FleetUpdater')

/** 只有原生壳谈得上自更新 */
export const canSelfUpdate = Capacitor.isNativePlatform()

/** 版本清单地址。API_BASE 在 APK 构建里是 NAS 域名，网页版是空串 */
export function manifestUrl(): string {
  return `${API_BASE}/apk/version.json`
}

/** 更新历史地址（App「检查更新」页显示的日志，由 publish-apk.mjs 累积生成） */
export function historyUrl(): string {
  return `${API_BASE}/apk/history.json`
}

/**
 * 版本号 → versionCode，与 build-apk.mjs / publish-apk.mjs 同一套换算：
 * 主×10000 + 次×100 + 修订。前端也需要它是为了在 history.json 缺
 * versionCode 时能兜底算出来，不至于因为服务端少一个字段就整页不显示。
 */
export function versionCodeOfName(name: string): number | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(name)
  if (!m) return null
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])
}

/**
 * 解析并校验版本清单。抽成纯函数是为了能脱离原生环境跑单测，
 * 同时把「清单被写坏了」这种情况挡在下载之前。
 */
export function parseManifest(raw: string): UpdateManifest {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('版本清单不是合法 JSON')
  }
  if (!data || typeof data !== 'object') throw new Error('版本清单格式不对')
  const m = data as Partial<UpdateManifest>
  if (typeof m.versionCode !== 'number' || !Number.isFinite(m.versionCode)) {
    throw new Error('版本清单缺少 versionCode')
  }
  if (typeof m.url !== 'string' || m.url.length === 0) {
    throw new Error('版本清单缺少下载地址')
  }
  return {
    versionCode: m.versionCode,
    versionName: typeof m.versionName === 'string' ? m.versionName : String(m.versionCode),
    url: m.url,
    size: typeof m.size === 'number' ? m.size : undefined,
    sha256: typeof m.sha256 === 'string' ? m.sha256 : undefined,
    notes: Array.isArray(m.notes) ? m.notes.filter((n): n is string => typeof n === 'string') : undefined,
    releasedAt: typeof m.releasedAt === 'string' ? m.releasedAt : undefined,
  }
}

/**
 * 「站点根地址」，用来把清单里的相对路径补成绝对地址。
 *
 * ⚠️ `API_BASE` 在**网页版是空串**（同源相对路径，故意的，换域名不用改代码）。
 * 只拿它拼，相对路径会原样返回 —— 当 `<a href>` 用没问题（浏览器会按当前站点
 * 解析），但**二维码是用这个字符串编码出来的**，扫出来就是 `/apk/latest.apk`，
 * 手机上没有任何「当前站点」可参照，必然打不开（2026-10-20 踩过）。
 * 所以 `API_BASE` 为空时必须退回 `window.location.origin`（含协议与端口）。
 *
 * 入参只为单测能构造「API_BASE 为空」这一分支，生产代码一律用默认值。
 */
export function siteOrigin(apiBase: string = API_BASE): string {
  const base = apiBase.replace(/\/+$/, '')
  if (base) return base
  if (typeof window !== 'undefined' && window.location) {
    return window.location.origin.replace(/\/+$/, '')
  }
  // 无 window 的环境（单测、SSR）：保持旧行为，交给调用方判断
  return ''
}

/** 相对路径补成绝对地址；已经是 http(s) 的原样返回 */
export function toAbsoluteUrl(url: string, apiBase: string = API_BASE): string {
  if (/^https?:\/\//i.test(url)) return url
  const base = siteOrigin(apiBase)
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`
}

/** 把历史上的一条记录规整成可用的形状；实在不成形的整条丢掉，而不是抛错 */
function normaliseEntry(raw: unknown): ChangelogEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const it = raw as Partial<ChangelogEntry>
  if (typeof it.versionName !== 'string' || it.versionName.length === 0) return null
  // 版本号必须成形（主.次.修订）。整个「检查更新」界面都是围绕版本号组织的，
  // 名字不成形的条目摆上去只会显示成一行乱码，而且没法保证 React key 唯一。
  // 发布脚本生成的历史永远是成形版本号，所以这条约束不会误伤正常数据。
  const derived = versionCodeOfName(it.versionName)
  if (derived === null) return null
  // 服务端给了 versionCode 就以它为准（它才是安装包里的真值），
  // 没给才用版本号推算 —— 为的是「少一个字段也不至于整段日志不显示」
  const versionCode =
    typeof it.versionCode === 'number' && Number.isFinite(it.versionCode) ? it.versionCode : derived
  return {
    versionCode,
    versionName: it.versionName,
    releasedAt: typeof it.releasedAt === 'string' && it.releasedAt ? it.releasedAt : undefined,
    notes: Array.isArray(it.notes) ? it.notes.filter((n): n is string => typeof n === 'string') : [],
  }
}

/**
 * 解析更新历史。同样是纯函数。
 *
 * **刻意做成「能救多少救多少」**：这是给用户看的日志，服务端某一条写坏了
 * 只该丢掉那一条，不能让整个「检查更新」页面白屏 —— 用户会以为应用坏了。
 */
export function parseHistory(raw: string): UpdateHistory {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('更新历史不是合法 JSON')
  }
  if (!data || typeof data !== 'object') throw new Error('更新历史格式不对')
  const list = (data as { versions?: unknown }).versions
  const versions: ChangelogEntry[] = []
  if (Array.isArray(list)) {
    for (const item of list) {
      const entry = normaliseEntry(item)
      if (entry) versions.push(entry)
    }
  }
  // 服务端已经排好序；这里再排一次是为了防「有人手工改过文件」时顺序错乱，
  // 「最近一次更新」永远取得到第一条
  versions.sort((a, b) => b.versionCode - a.versionCode)
  // 去重：同一个版本被写了两遍会让 React key 重复、并把「当前版本」标两次。
  // 保留第一个（排序后即 versionCode 最大 / 最先出现的那个）
  const seen = new Set<number>()
  const unique: ChangelogEntry[] = []
  for (const v of versions) {
    if (seen.has(v.versionCode)) continue
    seen.add(v.versionCode)
    unique.push(v)
  }
  return { versions: unique }
}

/**
 * 拉版本清单。
 *
 * 两套取法，因为两个环境的跨域条件完全不同：
 *   - 安卓壳：走原生 fetchText（WebView 的 origin 是 https://localhost，属跨域）
 *   - 浏览器：走普通 fetch，同源相对路径（API_BASE 为空串），没有任何 CORS 问题
 *
 * 失败**要抛**，由调用方决定怎么展示 —— 网页版的「软件更新」卡片要能说清
 * 「是取不到版本信息」，而不是静默显示空白。
 */
export async function fetchManifest(): Promise<UpdateManifest> {
  // 带时间戳：清单是很小的文件，宁可每次都真拉一次，也不要被任何一层缓存
  // 卡在旧版本上导致永远收不到更新
  const url = `${manifestUrl()}?t=${Date.now()}`
  if (canSelfUpdate) {
    const { text } = await FleetUpdater.fetchText({ url })
    return parseManifest(text)
  }
  const res = await fetch(url, { cache: 'no-store' })
  if (!res.ok) throw new Error(`版本清单请求失败（HTTP ${res.status}）`)
  return parseManifest(await res.text())
}

/**
 * 检查更新，并把三种结果区分开。
 *
 * 与 checkUpdate 的差别：这里**不吞错**（拉不到清单就抛，让主动点按钮的
 * 用户看到原因），而且区分「已是最新」与「非原生环境」——启动闸门那边
 * 两者都当无事发生，但用户主动点按钮时必须给个明确答复。
 */
export async function checkForUpdate(): Promise<CheckResult> {
  if (!canSelfUpdate) return { kind: 'unsupported' }

  const local = await FleetUpdater.getVersion()
  const manifest = await fetchManifest()

  if (manifest.versionCode <= local.versionCode) {
    return { kind: 'latest', currentVersionName: local.versionName }
  }

  const downloadUrl = toAbsoluteUrl(manifest.url)
  if (!/^https?:\/\//i.test(downloadUrl)) throw new Error('下载地址无效')

  return { kind: 'update', info: { ...manifest, downloadUrl, currentVersionName: local.versionName } }
}

/**
 * 检查更新。返回 null 表示「已是最新」。抛错的情况交给调用方决定 ——
 * UpdateGate 一律静默吞掉。
 */
export async function checkUpdate(): Promise<UpdateInfo | null> {
  if (!canSelfUpdate) return null
  const result = await checkForUpdate()
  return result.kind === 'update' ? result.info : null
}

/** 读本机版本。网页版没有原生插件，返回 null */
export async function getLocalVersion(): Promise<LocalVersion | null> {
  if (!canSelfUpdate) return null
  try {
    return await FleetUpdater.getVersion()
  } catch {
    return null
  }
}

/**
 * 拉更新历史。任何失败都返回 null —— 调用方按「暂时看不到日志」处理，
 * 而不是报错：日志是锦上添花，不该拖累「能不能更新」这个主功能。
 */
export async function fetchHistory(): Promise<UpdateHistory | null> {
  try {
    const url = `${historyUrl()}?t=${Date.now()}`
    if (canSelfUpdate) {
      const { text } = await FleetUpdater.fetchText({ url })
      return parseHistory(text)
    }
    // 网页版同源取（见 fetchManifest 的说明）
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return null
    return parseHistory(await res.text())
  } catch {
    return null
  }
}

/** 本机是否已允许「安装未知应用」 */
export async function canInstall(): Promise<boolean> {
  if (!canSelfUpdate) return false
  const { allowed } = await FleetUpdater.canInstall()
  return allowed
}

/** 跳系统授权页 */
export async function openInstallSettings(): Promise<void> {
  if (!canSelfUpdate) return
  await FleetUpdater.openInstallSettings()
}

/**
 * 下载并拉起安装器。
 * 注意：安装界面弹出后，覆盖安装会杀掉本应用进程 —— 这一步之后
 * 前端不会再有机会执行任何代码，所以进度回调必须在此之前全部走完。
 */
export async function downloadAndInstall(
  info: UpdateInfo,
  onProgress: (p: UpdateProgress) => void,
): Promise<void> {
  let handle: PluginListenerHandle | null = null
  try {
    handle = await FleetUpdater.addListener('progress', onProgress)
    await FleetUpdater.downloadAndInstall({
      url: info.downloadUrl,
      fileName: `fleet-${info.versionName}.apk`,
      sha256: info.sha256,
      size: info.size,
    })
  } finally {
    if (handle) await handle.remove()
  }
}

/** 字节数转给人看的字符串 */
export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '未知大小'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}
