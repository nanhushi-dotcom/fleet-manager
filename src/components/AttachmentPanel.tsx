import { useCallback, useEffect, useRef, useState } from 'react'
import {
  deleteAttachment,
  fetchAttachmentFile,
  listAttachmentMeta,
  listAttachmentsOf,
  uploadAttachment,
} from '../api/attachments'
import { describeError } from '../api/fleet'
import {
  ATTACHMENT_ACCEPT,
  ATTACHMENT_MAX_BYTES,
  IMAGE_MAX_EDGE,
  IMAGE_QUALITY,
  countByTarget,
  fileBadge,
  fmtFileSize,
  fitWithin,
  isImageLike,
  isImageMime,
  needsDownscale,
  replaceExt,
  resolveMime,
  sumBytes,
  type AttachmentMeta,
  type AttachmentTarget,
} from '../lib/attachments'
import { fmtDate } from '../lib/format'
import { useToast } from './ui'

/* ------------------------------------------------------------ 角标刷新通知 */

/**
 * 「附件增删了」的全局广播。
 *
 * 为什么走事件而不是回调：列表里的「附件 (N)」角标由 `useAttachmentCounts`
 * 单独取数，而它和真正增删附件的面板**不共享 state**（面板展开在弹层里、
 * 角标在表格行上）。若改成 `onChanged` 回调，5 个接入了附件的页面都要各自
 * 串一遍「回调 → 刷新 token → 传给 hook」，漏一个页面就漏一处不刷新。
 *
 * 用自定义事件让面板与角标解耦：面板只管在增删成功后广播一次，
 * 所有活着的 `useAttachmentCounts` 收到就重拉 —— 页面零改动。
 */
const ATTACHMENTS_CHANGED = 'fleet:attachments-changed'

function notifyAttachmentsChanged(): void {
  window.dispatchEvent(new Event(ATTACHMENTS_CHANGED))
}

/* ------------------------------------------------------------ 上传前处理 */

interface Prepared {
  fileName: string
  mimeType: string
  bytes: Uint8Array
}

/**
 * Uint8Array → Blob。
 *
 * 不能直接写 `new Blob([bytes])`：TS 的 BlobPart 要的是
 * `ArrayBufferView<ArrayBuffer>`，而 `Uint8Array.buffer` 的类型是
 * `ArrayBufferLike`（可能是 SharedArrayBuffer），类型上不兼容。
 * 运行时完全合法，所以这里显式断一次 —— 比绕道复制一遍字节更直白，
 * 也避免为 5MB 的东西多占一份内存。
 */
function toBlob(bytes: Uint8Array, mimeType: string): Blob {
  return new Blob([bytes as unknown as BlobPart], { type: mimeType })
}

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality))
}

/**
 * 手机拍的照片动辄 4–8MB、4000px 宽，直传会撞上 5MB 上限。
 * 这里在浏览器里先压一遍（长边 ≤1600、JPEG 0.72），实测 100–400KB，
 * 画质对「看清保单号 / 发票金额」完全够。
 *
 * 返回 `null` 表示「别换，用原文件」，覆盖三种情况：
 * 浏览器解不开（HEIC 之类）、压完反而更大、拿不到 canvas 上下文。
 * 三种情况都由调用方落到「上传原文件」，行为一致，不需要区分。
 */
async function downscaleImage(
  bytes: Uint8Array,
  mimeType: string,
  fileName: string,
): Promise<Prepared | null> {
  if (typeof createImageBitmap !== 'function') return null

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(toBlob(bytes, mimeType))
  } catch {
    return null
  }

  try {
    if (!needsDownscale(bitmap.width, bitmap.height, bytes.length)) return null

    const size = fitWithin(bitmap.width, bitmap.height, IMAGE_MAX_EDGE)
    const canvas = document.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0, size.width, size.height)

    const blob = await canvasToBlob(canvas, IMAGE_QUALITY)
    if (!blob) return null

    const out = new Uint8Array(await blob.arrayBuffer())
    // 压完没变小就说明原图已经是高压缩率的小图，重编码只会掉画质
    if (out.length === 0 || out.length >= bytes.length) return null

    // 编码换成了 JPEG，扩展名必须跟着改，否则下载下来的文件名在骗人
    return { fileName: replaceExt(fileName, 'jpg'), mimeType: 'image/jpeg', bytes: out }
  } finally {
    bitmap.close?.()
  }
}

async function prepareFile(file: File): Promise<Prepared> {
  const mimeType = resolveMime(file.type, file.name)
  const original = new Uint8Array(await file.arrayBuffer())

  const candidate = isImageMime(mimeType)
    ? ((await downscaleImage(original, mimeType, file.name)) ?? { fileName: file.name, mimeType, bytes: original })
    : { fileName: file.name, mimeType, bytes: original }

  // PDF 压不了，所以体积校验对它是最后一道关（图片那侧服务端还有 CHECK 兜底）
  if (candidate.bytes.length > ATTACHMENT_MAX_BYTES) {
    throw new Error(
      `文件有 ${fmtFileSize(candidate.bytes.length)}，超过 5MB 上限` +
        (isImageMime(mimeType) ? '（已尝试压缩仍超标）' : '，请先自行压缩'),
    )
  }
  return candidate
}

/* ------------------------------------------------------------ 面板 */

/**
 * 某一条业务记录的附件列表：上传 / 预览 / 下载 / 删除。
 *
 * 刻意**不用弹层做预览**，而是在行内展开 —— 面板本身经常被放在「编辑」弹层里，
 * 再套一层遮罩会出现两层 modal 打架（蒙层叠在一起、关闭顺序错乱）与移动端滚动异常。
 * 行内展开没有这些问题，手机上滚一下就能看。
 *
 * `canEdit=false`（只读账号）时只保留预览与下载：附件表的 SELECT 策略
 * 对只读用户是放行的，写策略则带 NOT is_viewer()。
 */
export function AttachmentPanel({
  target,
  targetId,
  canEdit,
  title = '附件 / 票据',
}: {
  target: AttachmentTarget
  targetId: number
  canEdit: boolean
  title?: string
}) {
  const toast = useToast()
  const [items, setItems] = useState<AttachmentMeta[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [preview, setPreview] = useState<{ id: number; url: string; isImage: boolean } | null>(null)

  const fileInput = useRef<HTMLInputElement | null>(null)
  // blob URL 必须手工回收：不回收的话每预览一张就把整张图的内存占到刷新页面为止
  const urlRef = useRef<string | null>(null)

  const revoke = useCallback(() => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setItems(await listAttachmentsOf(target, targetId))
      setError(null)
    } catch (err) {
      setError(describeError(err))
    } finally {
      setLoading(false)
    }
  }, [target, targetId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 换了一条记录 / 面板卸载，都要把预览收掉并回收内存
  useEffect(() => {
    return () => {
      revoke()
      setPreview(null)
    }
  }, [revoke, target, targetId])

  const collapsePreview = () => {
    revoke()
    setPreview(null)
  }

  const togglePreview = async (item: AttachmentMeta) => {
    if (preview?.id === item.id) {
      collapsePreview()
      return
    }
    setBusyId(item.id)
    setError(null)
    try {
      const file = await fetchAttachmentFile(item.id)
      revoke()
      const url = URL.createObjectURL(toBlob(file.bytes, file.mimeType))
      urlRef.current = url
      setPreview({ id: item.id, url, isImage: isImageLike(file.mimeType, file.fileName) })
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusyId(null)
    }
  }

  const download = async (item: AttachmentMeta) => {
    setBusyId(item.id)
    setError(null)
    try {
      // 已经预览过就直接复用那个 blob URL，省一次几 MB 的往返
      let url: string
      let temporary = false
      if (preview?.id === item.id) {
        url = preview.url
      } else {
        const file = await fetchAttachmentFile(item.id)
        url = URL.createObjectURL(toBlob(file.bytes, file.mimeType))
        temporary = true
      }

      const link = document.createElement('a')
      link.href = url
      link.download = item.file_name
      document.body.appendChild(link)
      link.click()
      link.remove()

      // 只为下载临时建的那个 URL 稍后回收；预览复用的那个归 preview 的生命周期管。
      // 不能立刻回收：部分浏览器要等下载真正开始读流。
      if (temporary) window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      toast.push('已开始下载', 'ok')
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (item: AttachmentMeta) => {
    if (!window.confirm(`确认删除附件「${item.file_name}」？`)) return
    setBusyId(item.id)
    setError(null)
    try {
      const removed = await deleteAttachment(item.id)
      if (!removed) throw new Error('该附件不存在或不属于当前账号，未做任何修改')
      if (preview?.id === item.id) collapsePreview()
      await refresh()
      // 广播给列表角标：不广播的话行上那个「附件 (N)」还是旧数字，
      // 用户会以为上传/删除没生效（要改筛选或刷新页面才更新）。
      notifyAttachmentsChanged()
      toast.push('附件已删除', 'ok')
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusyId(null)
    }
  }

  /**
   * 一次可能选多个文件。**逐个上传、逐个报错**，不因为其中一个超限就整批放弃 ——
   * 手机上一次框选几张照片，失败一张不该让其它几张白等。
   */
  const onPicked = async (list: FileList | null) => {
    if (!list || list.length === 0) return
    const files = Array.from(list)
    setUploading(true)
    setError(null)

    const problems: string[] = []
    let done = 0
    for (const file of files) {
      try {
        const prepared = await prepareFile(file)
        await uploadAttachment({ target, targetId, ...prepared })
        done += 1
      } catch (err) {
        problems.push(`${file.name}：${describeError(err)}`)
      }
    }

    // 清空 input，否则再选同一个文件不会触发 change
    if (fileInput.current) fileInput.current.value = ''
    await refresh()
    setUploading(false)
    if (done > 0) toast.push(`已上传 ${done} 个附件`, 'ok')
    if (problems.length > 0) setError(problems.join('；'))
    // 有成功的就广播一次，让列表行的「附件 (N)」角标立刻跟上
    if (done > 0) notifyAttachmentsChanged()
  }

  return (
    <div className="attach">
      <div className="attach-head">
        <strong>{title}</strong>
        <span className="cell-sub">
          {items.length > 0 ? `${items.length} 个 · 合计 ${fmtFileSize(sumBytes(items))}` : '暂无'}
        </span>
        {canEdit ? (
          <button
            className="btn ghost sm"
            onClick={() => fileInput.current?.click()}
            disabled={uploading}
          >
            {uploading ? '处理中…' : '+ 添加附件'}
          </button>
        ) : null}
        <input
          ref={fileInput}
          type="file"
          accept={ATTACHMENT_ACCEPT}
          multiple
          hidden
          onChange={(event) => void onPicked(event.target.files)}
        />
      </div>

      {error ? <div className="notice error">{error}</div> : null}

      {loading ? (
        <p className="cell-sub">正在读取附件…</p>
      ) : items.length === 0 ? (
        <p className="cell-sub">
          {canEdit
            ? '还没有附件。可上传照片或 PDF，单文件不超过 5MB（图片会自动压缩后上传）。'
            : '还没有附件。'}
        </p>
      ) : (
        <ul className="attach-list">
          {items.map((item) => (
            <li key={item.id}>
              <span className="attach-icon">{fileBadge(item.mime_type, item.file_name)}</span>
              <div className="attach-meta">
                <span className="attach-file" title={item.file_name}>
                  {item.file_name}
                </span>
                <span className="cell-sub">
                  {fmtFileSize(item.size_bytes)} · {fmtDate(item.created_at)}
                </span>
              </div>
              <div className="attach-ops">
                <button
                  className="btn ghost sm"
                  onClick={() => void togglePreview(item)}
                  disabled={busyId === item.id}
                >
                  {preview?.id === item.id ? '收起' : '预览'}
                </button>
                <button
                  className="btn ghost sm"
                  onClick={() => void download(item)}
                  disabled={busyId === item.id}
                >
                  下载
                </button>
                {canEdit ? (
                  <button
                    className="btn ghost sm"
                    onClick={() => void remove(item)}
                    disabled={busyId === item.id}
                  >
                    删除
                  </button>
                ) : null}
              </div>
              {preview?.id === item.id ? (
                <div className="attach-preview">
                  {preview.isImage ? (
                    <img src={preview.url} alt={item.file_name} />
                  ) : (
                    <p className="cell-sub">该格式无法在页面内预览，请点「下载」后查看。</p>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/* ------------------------------------------------------------ 列表角标 */

/**
 * 列表里每行显示「附件 (N)」用。
 *
 * - 只查传进来的这些 id（各页把当前显示的 id 传过来），不做全表扫描
 * - 失败静默当作「没有附件」：角标是装饰性的，不该因为它让整页报错
 * - **带防抖**：搜索结果变化会改 id 列表（维保页尤其明显，边打字边筛），
 *   不防抖就是每敲一个字发一次请求
 * - **附件增删后自动刷新**：监听 `AttachmentPanel` 广播的变更事件（见文件顶部），
 *   不需要宿主页面额外传回调。事件触发的那一轮**跳过防抖**立即重拉 ——
 *   用户刚传完小票关掉弹层，角标应当马上变，而不是再等 300ms。
 */
export function useAttachmentCounts(
  target: AttachmentTarget,
  ids: number[],
  debounceMs = 300,
): Map<number, number> {
  const [counts, setCounts] = useState<Map<number, number>>(new Map())
  /** 收到一次「附件变了」就自增，用它把下面的 effect 顶一次 */
  const [version, setVersion] = useState(0)
  /** 标记「这一轮重跑是被变更事件顶起来的」，用来跳过防抖 */
  const immediateRef = useRef(false)

  // 依赖用拼出来的字符串而不是 ids 数组本身：数组每次渲染都是新引用，
  // 直接进依赖数组会让 effect 每一帧都重跑一遍请求。
  const key = ids.join(',')

  useEffect(() => {
    const onChange = () => {
      immediateRef.current = true
      setVersion((v) => v + 1)
    }
    window.addEventListener(ATTACHMENTS_CHANGED, onChange)
    return () => window.removeEventListener(ATTACHMENTS_CHANGED, onChange)
  }, [])

  useEffect(() => {
    if (!key) {
      setCounts(new Map())
      return
    }
    const immediate = immediateRef.current
    immediateRef.current = false
    let alive = true
    const timer = window.setTimeout(
      () => {
        listAttachmentMeta(
          target,
          key.split(',').map(Number),
        )
          .then((list) => {
            if (alive) setCounts(countByTarget(list, target))
          })
          .catch(() => {
            if (alive) setCounts(new Map())
          })
      },
      immediate ? 0 : debounceMs,
    )
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [target, key, debounceMs, version])

  return counts
}
