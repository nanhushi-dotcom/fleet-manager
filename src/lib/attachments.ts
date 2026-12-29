/**
 * 附件 / 票据的**纯逻辑**（零 React、零 fetch）。
 *
 * 放这里的理由与 lib/format.ts、lib/stats.ts 相同：纯函数才能用
 * `esbuild --bundle --format=cjs` 打包出来直接跑断言。留在页面组件里的
 * 十六进制转换只能靠肉眼，而它恰恰是这一块最容易写错、错了又最难看出来的地方。
 *
 * 三处口径与数据库侧**严格对应**（改一处必须同步另两处）：
 *   1. 支持挂附件的**五张**表 —— 库里的 attachments_target_table_check
 *      + attachments_check_target() 里的白名单（⚠️ 这两处各有一份，
 *      少改一处就是「小票传不上去」，见 deploy/db/migrations/009_fuel.sql §4）
 *   2. 5MB 上限 —— 库里的 attachments_size_check
 *   3. bytea 的 JSON 形状 —— PostgREST 输出 `\x` 前缀的十六进制字符串
 */

/** 能挂附件的五张业务表。顺序与库里 CHECK 约束的枚举一致 */
export const ATTACHMENT_TARGETS = [
  'vehicles',
  'insurance_policies',
  'maintenance_records',
  'drivers',
  'fuel_records',
] as const

export type AttachmentTarget = (typeof ATTACHMENT_TARGETS)[number]

export const ATTACHMENT_TARGET_LABEL: Record<AttachmentTarget, string> = {
  vehicles: '车辆',
  insurance_policies: '保单',
  maintenance_records: '维保记录',
  drivers: '驾驶员',
  fuel_records: '加油记录',
}

/** 单文件上限，与库里 attachments_size_check 保持一致 */
export const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024

/** 图片超过这个体积、或长边超过 IMAGE_MAX_EDGE，就在浏览器里先压一遍再上传 */
export const IMAGE_TARGET_BYTES = 1_500_000
export const IMAGE_MAX_EDGE = 1600
export const IMAGE_QUALITY = 0.72

/** 文件选择框的 accept：照片与 PDF 覆盖了「保单扫描件 / 发票 / 行驶证 / 驾驶证」四类 */
export const ATTACHMENT_ACCEPT = 'image/*,application/pdf'

export interface AttachmentMeta {
  id: number
  owner_id: string
  target_table: string
  target_id: number
  file_name: string
  mime_type: string
  size_bytes: number
  created_at: string
}

/**
 * 列表查询只用这几列 —— **绝不 `select('*')`**。
 *
 * `attachments.data` 是 bytea，一张手机照片就是几 MB。列表里 `select('*')`
 * 会把每一行的图片本体都拉回浏览器（体积 × 行数），手机上必然崩。
 * 二进制只在点开预览/下载时单独取一行（见 api/attachments.ts 的 fetchAttachmentFile）。
 */
export const ATTACHMENT_META_COLUMNS =
  'id,owner_id,target_table,target_id,file_name,mime_type,size_bytes,created_at'

export function isAttachmentTarget(value: string): value is AttachmentTarget {
  return (ATTACHMENT_TARGETS as readonly string[]).includes(value)
}

/* ------------------------------------------------------------ bytea ↔ 字节 */

/**
 * 字节 → PostgREST 认的 bytea 字面量。
 *
 * 形状是 `\x` + 小写十六进制（PostgreSQL 的 hex 输出格式），**不是 base64**。
 * 返回值开头的反斜杠是真实字符，不是转义 —— 它在 SQL 里是 bytea 的类型前缀。
 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '\\x'
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

/**
 * 反过来：把服务端给的字符串还原成字节。
 *
 * 认两种形状 ——
 *   - `\x…`：十六进制，PostgREST 的实际输出（也是唯一在用的那条路）
 *   - 其它：base64（个别 PostgREST/Supabase 版本会这么编码，留着兜底）
 *
 * 判别是可靠的：base64 字母表里没有反斜杠（`\`），不会误判。
 */
export function hexToBytes(value: string): Uint8Array {
  if (value.startsWith('\\x')) {
    const hex = value.slice(2)
    const count = Math.floor(hex.length / 2)
    const out = new Uint8Array(count)
    for (let i = 0; i < count; i += 1) {
      const byte = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      if (Number.isNaN(byte)) throw new Error('附件内容解析失败（十六进制格式不正确）')
      out[i] = byte
    }
    return out
  }

  let binary: string
  try {
    binary = atob(value)
  } catch {
    throw new Error('附件内容解析失败（无法识别的编码）')
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

/* ------------------------------------------------------------ 体积与类型 */

/**
 * 体积格式化。0 与异常值显示「—」而不是「0 B」——
 * 显示成 0 会让人以为文件是空的，那是历史脏数据而不是真的空文件。
 */
export function fmtFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return kb < 100 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function isImageMime(mime: string): boolean {
  return /^image\//i.test(mime)
}

/** 按扩展名猜 mime。有些设备（尤其安卓相机）给的是空 mime，不兜底就预览不出来 */
export function guessMime(fileName: string): string {
  const ext = fileName.toLowerCase().split('.').pop() ?? ''
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
    case 'webp':
      return 'image/webp'
    case 'heic':
      return 'image/heic'
    case 'gif':
      return 'image/gif'
    case 'pdf':
      return 'application/pdf'
    default:
      return 'application/octet-stream'
  }
}

/** 上传前把空 mime 补上，免得库里攒一堆空 mime 让预览失效 */
export function resolveMime(mime: string, fileName: string): string {
  return mime && mime !== 'application/octet-stream' ? mime : guessMime(fileName)
}

export function isImageLike(mime: string, fileName: string): boolean {
  return isImageMime(mime) || isImageMime(guessMime(fileName))
}

/** 列表左侧那个小方块里写的字：图片「图」/ PDF「PDF」/ 其它取扩展名 */
export function fileBadge(mime: string, fileName: string): string {
  if (isImageLike(mime, fileName)) return '图'
  if (/pdf/i.test(mime) || /\.pdf$/i.test(fileName)) return 'PDF'
  const ext = fileName.split('.').pop()
  return ext && ext !== fileName ? ext.slice(0, 3).toUpperCase() : '文件'
}

/** 把 .heic 换成 .jpg 这类，压缩后文件名要与实际编码一致 */
export function replaceExt(fileName: string, ext: string): string {
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  return `${base}.${ext}`
}

/* ------------------------------------------------------------ 图片缩放尺寸 */

/**
 * 等比缩放到长边不超过 maxEdge。本来就够小就原样返回（只取整）。
 *
 * 单独抽出来是因为它是唯一能在 Node 里直接断言的图片逻辑：
 * 真正的压缩要走 canvas/createImageBitmap，只有浏览器里跑得起来。
 */
export function fitWithin(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  if (!(width > 0) || !(height > 0) || !(maxEdge > 0)) return { width: 0, height: 0 }
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return { width: Math.round(width), height: Math.round(height) }
  const scale = maxEdge / longest
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** 需不需要压：长边超标或体积超标，二者之一就压 */
export function needsDownscale(width: number, height: number, bytes: number): boolean {
  return Math.max(width, height) > IMAGE_MAX_EDGE || bytes > IMAGE_TARGET_BYTES
}

/* ------------------------------------------------------------ 列表聚合 */

/** `target_table#target_id` → 列表里定位某个业务行的附件 */
export function targetKey(targetTable: string, targetId: number): string {
  return `${targetTable}#${targetId}`
}

/**
 * 附件条数按业务行聚合，供列表角标用。
 * 只统计指定的一张业务表（元数据查询本来就按 target_table 过滤过）。
 */
export function countByTarget(rows: AttachmentMeta[], targetTable: string): Map<number, number> {
  const out = new Map<number, number>()
  for (const row of rows) {
    if (row.target_table !== targetTable) continue
    out.set(row.target_id, (out.get(row.target_id) ?? 0) + 1)
  }
  return out
}

/** 合计体积，面板头部显示「共 N 个 · 合计 X」 */
export function sumBytes(rows: AttachmentMeta[]): number {
  return rows.reduce((total, row) => total + (Number(row.size_bytes) || 0), 0)
}
