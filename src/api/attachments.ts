import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_META_COLUMNS,
  bytesToHex,
  fmtFileSize,
  hexToBytes,
  type AttachmentMeta,
  type AttachmentTarget,
} from '../lib/attachments'
import { affected, db, fail, rows } from './db'

const TABLE = 'attachments'

/**
 * 一次 `.in()` 带多少个 id。
 *
 * 过滤条件走 URL 查询串（`target_id=in.(1,2,…)`），id 多了会顶到
 * 网关/浏览器的 URL 长度上限（常见 8KB）。200 个 id 约 800 字符，留足余量。
 */
const ID_CHUNK = 200

/**
 * 按业务表批量取附件**元数据**（不含二进制）。
 *
 * 只取调用方真正在显示的那些 id —— 附件是全站唯一会随使用量持续变大的表，
 * 先全量拉回来再在前端筛，代价会随上传量线性上升，而列表只需要一个条数。
 */
export async function listAttachmentMeta(
  target: AttachmentTarget,
  targetIds: number[],
): Promise<AttachmentMeta[]> {
  const ids = [...new Set(targetIds)].filter((id) => Number.isFinite(id))
  if (ids.length === 0) return []

  const all: AttachmentMeta[] = []
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const batch = await rows<AttachmentMeta>(
      db
        .from(TABLE)
        .select(ATTACHMENT_META_COLUMNS)
        .eq('target_table', target)
        .in('target_id', ids.slice(i, i + ID_CHUNK))
        .order('created_at', { ascending: false }),
    )
    all.push(...batch)
  }
  return all
}

/** 取某一条业务记录的全部附件（同一张表的单行，id 只有一个，不分批） */
export function listAttachmentsOf(target: AttachmentTarget, targetId: number): Promise<AttachmentMeta[]> {
  return listAttachmentMeta(target, [targetId])
}

export interface UploadInput {
  target: AttachmentTarget
  targetId: number
  fileName: string
  mimeType: string
  bytes: Uint8Array
}

/**
 * 上传一个附件。
 *
 * `owner_id` 一律不传：由 DEFAULT auth.uid() 在服务端填充，RLS 会拒绝伪造的归属
 * —— 与五张业务表的写法一致。
 *
 * 目标合法性由服务端的 BEFORE INSERT 触发器把关（目标行必须存在且属于同一账号），
 * 前端这层只是提前把明显的问题挡住，好给出更快的反馈。
 */
export async function uploadAttachment(input: UploadInput): Promise<void> {
  if (input.bytes.length === 0) throw new Error('文件是空的，没有可以上传的内容')
  if (input.bytes.length > ATTACHMENT_MAX_BYTES) {
    throw new Error(`文件 ${fmtFileSize(input.bytes.length)} 超过 5MB 上限，请先压缩再上传`)
  }

  const { error } = await db.from(TABLE).insert({
    target_table: input.target,
    target_id: input.targetId,
    file_name: input.fileName,
    mime_type: input.mimeType,
    size_bytes: input.bytes.length,
    data: bytesToHex(input.bytes),
  })
  if (error) fail(error)
}

export function deleteAttachment(id: number): Promise<boolean> {
  return affected(db.from(TABLE).delete().eq('id', id).select())
}

export interface AttachmentFile {
  fileName: string
  mimeType: string
  bytes: Uint8Array
}

/**
 * 取单个附件的二进制。**只在点开预览/下载时才调**。
 *
 * 列表走 listAttachmentMeta()，那条路刻意不带 data —— 两者分开是这个功能
 * 在手机端还能用的前提。
 *
 * 用 maybeSingle 而不是 single：0 行（已被别人删掉）应当返回「没有」，
 * 而不是让 PostgREST 抛 406（restClient 里对这条专门做了转换）。
 */
export async function fetchAttachmentFile(id: number): Promise<AttachmentFile> {
  const { data, error } = await db
    .from(TABLE)
    .select('file_name,mime_type,data')
    .eq('id', id)
    .maybeSingle()
  if (error) fail(error)
  if (!data) throw new Error('附件不存在或不属于当前账号')

  const raw = data as { file_name?: unknown; mime_type?: unknown; data?: unknown }
  return {
    fileName: String(raw.file_name ?? 'attachment'),
    mimeType: String(raw.mime_type ?? 'application/octet-stream'),
    bytes: hexToBytes(String(raw.data ?? '')),
  }
}
