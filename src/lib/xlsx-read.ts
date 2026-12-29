/**
 * 极简 XLSX 读取：手写 ZIP 解包 + OOXML 解析，不引入任何第三方依赖。
 *
 * 为什么不用 SheetJS 读：npm 上的 `xlsx` 停在 0.18.5，带两个 high 级漏洞且官方已不给修复版本，
 * 而那两个漏洞恰好就在**解析外来文件**这条路径上 —— 导入功能正好是它最危险的使用场景。
 * 我们自己只需要「把第一张表读成二维字符串数组」这一件事，写下来不到 300 行。
 *
 * 解压走浏览器原生的 `DecompressionStream('deflate-raw')`（Node 18+ 也有，因此单测能直接跑）：
 * Excel / WPS 保存的 xlsx 内部的 XML 都是 deflate 压缩的，不自建 inflate 实现。
 *
 * 只处理导出产物与 Excel/WPS 常见产出：共享字符串表、inlineStr、内联富文本 <r>。
 * 不认识的东西（图表、图片、批注）一律忽略 —— 读表只关心单元格文本。
 */

const decoder = new TextDecoder('utf-8')

/* ------------------------------------------------------------------ ZIP */

interface ZipEntryMeta {
  name: string
  method: number
  compressedSize: number
  localOffset: number
}

/** 从尾部往前找「中央目录结束记录」（EOCD）。尾部可能挂着最长 65535 字节的注释 */
function findEocd(view: DataView, length: number): number {
  const lowest = Math.max(0, length - 22 - 0xffff)
  for (let i = length - 22; i >= lowest; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) return i
  }
  return -1
}

/** 读出中央目录里的全部条目元信息（不读数据，数据按需再取） */
function readCentralDirectory(bytes: Uint8Array, view: DataView): Map<string, ZipEntryMeta> {
  const eocd = findEocd(view, bytes.length)
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（未找到 ZIP 结尾记录），请确认文件没有被改名或损坏')

  const count = view.getUint16(eocd + 10, true)
  let ptr = view.getUint32(eocd + 16, true)
  const map = new Map<string, ZipEntryMeta>()

  for (let i = 0; i < count; i += 1) {
    if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) break
    const method = view.getUint16(ptr + 10, true)
    const compressedSize = view.getUint32(ptr + 20, true)
    const nameLen = view.getUint16(ptr + 28, true)
    const extraLen = view.getUint16(ptr + 30, true)
    const commentLen = view.getUint16(ptr + 32, true)
    const localOffset = view.getUint32(ptr + 42, true)
    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen))
    // ZIP64 的占位值：这几种文件我们碰不到，碰到了要说清楚而不是算出乱七八糟的偏移
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 格式的 xlsx，请用 Excel 另存为普通 xlsx 后重试')
    }
    map.set(name, { name, method, compressedSize, localOffset })
    ptr += 46 + nameLen + extraLen + commentLen
  }
  return map
}

/** 用原生 DecompressionStream 解 raw deflate（method 8）；method 0 是 STORE，原样返回 */
async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持解压 xlsx，请改用 Chrome / Edge / Firefox 的新版本')
  }
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function readEntry(bytes: Uint8Array, view: DataView, meta: ZipEntryMeta): Promise<string> {
  const localOffset = meta.localOffset
  if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
    throw new Error('xlsx 内部结构异常（本地文件头损坏）')
  }
  // 本地头里的名称/扩展字段长度可能与中央目录不同，必须以本地头为准
  const nameLen = view.getUint16(localOffset + 26, true)
  const extraLen = view.getUint16(localOffset + 28, true)
  const start = localOffset + 30 + nameLen + extraLen
  const raw = bytes.subarray(start, start + meta.compressedSize)
  if (meta.method === 0) return decoder.decode(raw)
  if (meta.method === 8) return decoder.decode(await inflateRaw(raw))
  throw new Error(`xlsx 内部使用了不支持的压缩方式（method ${meta.method}）`)
}

/* ------------------------------------------------------------------ XML */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

function decodeEntities(text: string): string {
  return text.replace(/&(#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.charAt(0) === '#') {
      const code =
        body.charAt(1) === 'x' || body.charAt(1) === 'X'
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10)
      // fromCodePoint 对越界值会抛异常，这里退回原文而不是让整份文件解析失败
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body] ?? whole
  })
}

/** 抓取标签属性。只认双引号，Excel 产出的 XML 一律是双引号 */
function parseAttrs(source: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g
  let m = re.exec(source)
  while (m) {
    out[m[1]] = decodeEntities(m[2])
    m = re.exec(source)
  }
  return out
}

/** `B3` → 1（0 起算的列号）；取不到字母返回 -1 */
function columnIndexOf(ref: string): number {
  const m = /^([A-Za-z]+)/.exec(ref)
  if (!m) return -1
  let n = 0
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/**
 * 共享字符串表。一个 `<si>` 里的文字可能被拆进多个 `<t>`（富文本 `<r>`），必须拼起来，
 * 否则「部分加粗的备注」读进来会缺字。
 */
function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si(?:\s[^>]*)?\/>/g
  let m = siRe.exec(xml)
  while (m) {
    const inner = m[1] ?? ''
    let text = ''
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g
    let t = tRe.exec(inner)
    while (t) {
      if (t[1]) text += decodeEntities(t[1])
      t = tRe.exec(inner)
    }
    out.push(text)
    m = siRe.exec(xml)
  }
  return out
}

/** 单个 `<c>` 的文本。数值/日期序列号在这里保持原始字符串，交给列解析器决定怎么解释 */
function cellText(inner: string, type: string, shared: string[]): string {
  const vm = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)
  if (vm) {
    const value = decodeEntities(vm[1])
    if (type === 's') {
      const index = Number(value)
      return Number.isInteger(index) ? (shared[index] ?? '') : ''
    }
    return value
  }
  // inlineStr：文字直接写在 <is><t> 里，不走共享表
  let text = ''
  const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g
  let t = tRe.exec(inner)
  while (t) {
    if (t[1]) text += decodeEntities(t[1])
    t = tRe.exec(inner)
  }
  return text
}

/** 把一张 worksheet 解析成二维字符串数组，行号/列号以单元格自带的 `r` 为准（可能跳空） */
function parseSheet(xml: string, shared: string[]): string[][] {
  const grid: string[][] = []
  const rowRe = /<row\b([^>]*?)(\/>|>([\s\S]*?)<\/row>)/g
  let rm = rowRe.exec(xml)
  let autoRow = 0

  while (rm) {
    const rowAttrs = parseAttrs(rm[1] ?? '')
    const parsed = Number(rowAttrs.r)
    const rowIndex = Number.isInteger(parsed) && parsed > 0 ? parsed - 1 : autoRow
    autoRow = rowIndex + 1

    const line: string[] = []
    let autoCol = 0
    const cellRe = /<c\b([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g
    let cm = cellRe.exec(rm[3] ?? '')
    while (cm) {
      const cellAttrs = parseAttrs(cm[1] ?? '')
      const fromRef = columnIndexOf(cellAttrs.r ?? '')
      const colIndex = fromRef >= 0 ? fromRef : autoCol
      autoCol = colIndex + 1
      line[colIndex] = cellText(cm[3] ?? '', cellAttrs.t ?? '', shared)
      cm = cellRe.exec(rm[3] ?? '')
    }

    grid[rowIndex] = line
    rm = rowRe.exec(xml)
  }

  // 行/列都可能跳空（Excel 会整个省略空行、空单元格），一律补齐成**稠密**矩阵。
  // 不能用 grid.map 补：JS 的 map/filter 会跳过稀疏数组的空洞，
  // 空行会凭空消失，下游算出来的 Excel 行号就全错位了。
  let width = 0
  for (let i = 0; i < grid.length; i += 1) {
    const line = grid[i]
    if (line && line.length > width) width = line.length
  }
  const dense: string[][] = []
  for (let i = 0; i < grid.length; i += 1) {
    const line = grid[i]
    const row = new Array<string>(width).fill('')
    if (line) for (let j = 0; j < width; j += 1) row[j] = line[j] ?? ''
    dense.push(row)
  }
  return dense
}

/* ------------------------------------------------------------------ 对外接口 */

export interface SheetData {
  /** 工作表名（Excel 底部标签上的名字，报错时用它更有指向性） */
  name: string
  /** 含表头行的二维文本 */
  rows: string[][]
}

/** 解析 workbook.xml 里的 sheet 顺序，经 rels 映射到实际文件路径 */
function resolveSheetTargets(
  workbookXml: string,
  relsXml: string,
): { name: string; target: string }[] {
  const rels = new Map<string, string>()
  const relRe = /<Relationship\b([^>]*)\/?>/g
  let r = relRe.exec(relsXml)
  while (r) {
    const attrs = parseAttrs(r[1] ?? '')
    if (attrs.Id && attrs.Target) rels.set(attrs.Id, attrs.Target)
    r = relRe.exec(relsXml)
  }

  const out: { name: string; target: string }[] = []
  const sheetRe = /<sheet\b([^>]*)\/?>/g
  let s = sheetRe.exec(workbookXml)
  while (s) {
    const attrs = parseAttrs(s[1] ?? '')
    const rid = attrs['r:id'] ?? attrs.id ?? ''
    const target = rels.get(rid)
    if (attrs.name && target) {
      // Target 可能是相对 xl/ 的路径，也可能是 /xl/... 这种绝对包路径
      const normalized = target.startsWith('/')
        ? target.slice(1)
        : target.startsWith('xl/')
          ? target
          : `xl/${target}`
      out.push({ name: attrs.name, target: normalized })
    }
    s = sheetRe.exec(workbookXml)
  }
  return out
}

/**
 * 读取 xlsx 的第 `sheetIndex` 张工作表。
 *
 * 不额外依赖任何库；抛出的错误都是给最终用户看的白话，
 * 调用方原样展示即可（文件损坏 / 不支持 ZIP64 / 没有工作表）。
 */
export async function readXlsxSheet(buffer: ArrayBuffer, sheetIndex = 0): Promise<SheetData> {
  const bytes = new Uint8Array(buffer)
  if (bytes.length === 0) throw new Error('文件是空的')

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entries = readCentralDirectory(bytes, view)

  const readOptional = async (name: string): Promise<string | null> => {
    const meta = entries.get(name)
    return meta ? readEntry(bytes, view, meta) : null
  }

  const workbookXml = await readOptional('xl/workbook.xml')
  if (!workbookXml) throw new Error('这不是有效的 xlsx 文件（缺少 xl/workbook.xml），请确认导出的是 .xlsx 而不是 .xls')

  const relsXml = (await readOptional('xl/_rels/workbook.xml.rels')) ?? ''
  const sheets = resolveSheetTargets(workbookXml, relsXml)
  if (sheets.length === 0) throw new Error('这个 xlsx 里没有找到任何工作表')

  const index = Math.min(Math.max(sheetIndex, 0), sheets.length - 1)
  const picked = sheets[index]

  const sharedXml = (await readOptional('xl/sharedStrings.xml')) ?? ''
  const shared = sharedXml ? parseSharedStrings(sharedXml) : []

  const sheetXml = await readOptional(picked.target)
  if (!sheetXml) throw new Error(`工作表「${picked.name}」的内容缺失，文件可能已损坏`)

  return { name: picked.name, rows: parseSheet(sheetXml, shared) }
}

/** 把用户选中的文件读成 ArrayBuffer，读不到会给出能看懂的原因 */
export function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result)
      else reject(new Error('文件读取失败'))
    }
    reader.onerror = () => reject(new Error('文件读取失败，请确认文件没有被其他程序占用'))
    reader.readAsArrayBuffer(file)
  })
}
