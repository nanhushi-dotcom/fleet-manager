/**
 * 极简 XLSX 导出：手写 OOXML + STORE 模式（不压缩）ZIP，不引入任何第三方依赖。
 *
 * 为什么不用 SheetJS：npm 上的 `xlsx` 停在 0.18.5，带两个 high 级漏洞且官方已不给修复版本
 * （SheetJS 迁出了 npm）。那两个漏洞都在「解析外来文件」路径上，我们只用写入、本来用不到，
 * 但既然只需要「把一张表写成一个 sheet」这一件事，自己写反而更省心——
 * 免费版 SheetJS 还不支持任何样式，自己写能做出加粗表头、冻结首行、金额列真数值格式。
 *
 * 只实现最小可用子集：单 sheet、共享字符串表（sharedStrings）、内建数字格式 3/4。
 */

const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
const encoder = new TextEncoder()

/* ------------------------------------------------------------------ CRC32 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* ------------------------------------------------------------------ ZIP */

interface ZipEntry {
  name: string
  data: Uint8Array
}

/** DOS 时间戳：ZIP 头里用的是这套 1980 纪元的位打包格式 */
function dosStamp(): { time: number; date: number } {
  const now = new Date()
  const year = Math.max(now.getFullYear(), 1980)
  return {
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
  }
}

/** STORE 模式打包：不做压缩，但 ZIP 结构完整，Excel 与各语言标准库都能正常解开 */
function zip(entries: ZipEntry[]): Uint8Array {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  const stamp = dosStamp()
  let offset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const crc = crc32(entry.data)
    const size = entry.data.length

    // 本地文件头
    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true) // 签名
    lv.setUint16(4, 20, true) // 解压所需版本
    lv.setUint16(6, 0, true) // 通用标志位
    lv.setUint16(8, 0, true) // 压缩方法 0 = STORE
    lv.setUint16(10, stamp.time, true)
    lv.setUint16(12, stamp.date, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, size, true) // 压缩后大小
    lv.setUint32(22, size, true) // 原始大小
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true) // 扩展字段长度
    local.set(nameBytes, 30)
    parts.push(local, entry.data)

    // 中央目录项
    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true) // 签名
    cv.setUint16(4, 20, true) // 创建版本
    cv.setUint16(6, 20, true) // 解压所需版本
    cv.setUint16(8, 0, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, stamp.time, true)
    cv.setUint16(14, stamp.date, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, size, true)
    cv.setUint32(24, size, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true) // 扩展字段
    cv.setUint16(32, 0, true) // 注释
    cv.setUint16(34, 0, true) // 起始磁盘号
    cv.setUint16(36, 0, true) // 内部属性
    cv.setUint32(38, 0, true) // 外部属性
    cv.setUint32(42, offset, true) // 本地头相对偏移
    cd.set(nameBytes, 46)
    central.push(cd)

    offset += local.length + entry.data.length
  }

  const centralSize = central.reduce((sum, item) => sum + item.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true) // 中央目录结束记录
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)

  const all = [...parts, ...central, end]
  const out = new Uint8Array(all.reduce((sum, item) => sum + item.length, 0))
  let pos = 0
  for (const item of all) {
    out.set(item, pos)
    pos += item.length
  }
  return out
}

/* ------------------------------------------------------------------ XML */

/** XML 文本转义；顺带剔除 XML 1.0 不允许出现的控制字符 */
function esc(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escAttr(value: string): string {
  return esc(value).replace(/"/g, '&quot;')
}

/** 0 → A，25 → Z，26 → AA */
function columnName(index: number): string {
  let n = index + 1
  let name = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    name = String.fromCharCode(65 + rem) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}

/** Excel 工作表名的硬约束：≤31 字符，且不能含 : \ / ? * [ ] */
function safeSheetName(name: string): string {
  const cleaned = name.replace(/[:\\/?*[\]]/g, ' ').trim()
  return (cleaned || 'Sheet1').slice(0, 31)
}

/* ------------------------------------------------------------------ 对外接口 */

export interface XlsxColumn<T> {
  header: string
  /** 列宽（字符数），缺省 14 */
  width?: number
  /** 文本列返回字符串；数值列返回 number，Excel 里可直接参与求和 */
  value: (row: T) => string | number | null | undefined
  /**
   * 数值列的显示格式：money → #,##0.00；integer → #,##0。
   * 标记后该列一律按数值写入——numeric 列经云 SDK 取回来是字符串（如 "100000"），
   * 不做归一会落到文本分支，Excel 里既用不上数字格式、也标「数字存为文本」。
   */
  numberFormat?: 'money' | 'integer'
}

export interface XlsxOptions<T> {
  /** 工作簿内的工作表名 */
  sheetName: string
  columns: XlsxColumn<T>[]
  rows: T[]
  /**
   * 可选：额外生成一张名为「填表说明」的工作表，每行一条说明。
   * 模板文件靠它把「哪个字段必填、允许哪些取值」写进文件本身 ——
   * 光靠按钮旁边两行提示，别人转发模板出去就丢了。
   */
  notes?: string[]
}

// cellXfs 索引，与下方 styles.xml 里的定义一一对应
const STYLE_DEFAULT = 0
const STYLE_HEADER = 1
const STYLE_MONEY = 2
const STYLE_INTEGER = 3

const STYLES_XML =
  XML_HEAD +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="2">' +
  '<font><sz val="11"/><color theme="1"/><name val="\u7b49\u7ebf"/><charset val="134"/></font>' +
  '<font><b/><sz val="11"/><color theme="1"/><name val="\u7b49\u7ebf"/><charset val="134"/></font>' +
  '</fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="4">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>'

/**
 * 「填表说明」工作表：单列纯文本。
 *
 * 不套用 XlsxColumn 那套列机制，因为说明表压根没有列结构 ——
 * 硬套只会让调用方为了写几行字去构造假的行对象。
 */
function notesSheetXml(notes: string[], intern: (text: string) => number): string {
  const lines = ['填表说明', ...notes]
  const rowsXml = lines
    .map(
      (text, i) =>
        `<row r="${i + 1}"><c r="A${i + 1}" s="${i === 0 ? STYLE_HEADER : STYLE_DEFAULT}" t="s"><v>${intern(text)}</v></c></row>`,
    )
    .join('')
  return (
    XML_HEAD +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:A${lines.length}"/>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    '<cols><col min="1" max="1" width="96" customWidth="1"/></cols>' +
    `<sheetData>${rowsXml}</sheetData>` +
    '</worksheet>'
  )
}

/** 把一张表编码成 .xlsx 字节流 */
export function buildXlsx<T>(options: XlsxOptions<T>): Uint8Array {
  const { columns, rows, notes } = options
  const withNotes = Boolean(notes && notes.length > 0)
  // 主表如果就叫「填表说明」，说明表得让位，否则 Excel 打开会报工作表重名
  const notesSheetName = safeSheetName(options.sheetName) === '填表说明' ? '填表说明2' : '填表说明'

  // 共享字符串表：重复文本只存一份
  const shared: string[] = []
  const sharedIndex = new Map<string, number>()
  const intern = (text: string): number => {
    const found = sharedIndex.get(text)
    if (found !== undefined) return found
    const index = shared.length
    shared.push(text)
    sharedIndex.set(text, index)
    return index
  }

  const rowXml: string[] = []

  const headerCells = columns
    .map((col, i) => `<c r="${columnName(i)}1" s="${STYLE_HEADER}" t="s"><v>${intern(col.header)}</v></c>`)
    .join('')
  rowXml.push(`<row r="1">${headerCells}</row>`)

  rows.forEach((row, rowIndex) => {
    const rowNumber = rowIndex + 2
    const cells = columns
      .map((col, i) => {
        const raw = col.value(row)
        if (raw === null || raw === undefined || raw === '') return ''
        const ref = `${columnName(i)}${rowNumber}`
        const style =
          col.numberFormat === 'money'
            ? STYLE_MONEY
            : col.numberFormat === 'integer'
              ? STYLE_INTEGER
              : STYLE_DEFAULT
        // 声明了 numberFormat 的列按数值写入，字符串形式的数字在这里归一
        if (col.numberFormat) {
          const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
          if (!Number.isFinite(n)) return ''
          return `<c r="${ref}" s="${style}"><v>${n}</v></c>`
        }
        if (typeof raw === 'number') {
          if (!Number.isFinite(raw)) return ''
          return `<c r="${ref}" s="${style}"><v>${raw}</v></c>`
        }
        return `<c r="${ref}" s="${STYLE_DEFAULT}" t="s"><v>${intern(String(raw))}</v></c>`
      })
      .join('')
    rowXml.push(`<row r="${rowNumber}">${cells}</row>`)
  })

  const lastColumn = columnName(Math.max(columns.length - 1, 0))
  const lastRow = Math.max(rows.length + 1, 1)
  const range = `A1:${lastColumn}${lastRow}`

  const colsXml = columns.length
    ? '<cols>' +
      columns
        .map(
          (col, i) =>
            `<col min="${i + 1}" max="${i + 1}" width="${col.width ?? 14}" customWidth="1"/>`,
        )
        .join('') +
      '</cols>'
    : ''

  const sheetXml =
    XML_HEAD +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="${range}"/>` +
    // 冻结首行：长列表往下滚时表头始终可见
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0">' +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
    '</sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    colsXml +
    `<sheetData>${rowXml.join('')}</sheetData>` +
    // 表头套上自动筛选，方便按车牌、状态、到期日过滤
    `<autoFilter ref="${range}"/>` +
    '</worksheet>'

  // ⚠️ 必须在 sharedStringsXml 之前生成：说明表的文字也要进同一张共享字符串表，
  // 晚一步就会引用到不存在的下标，Excel 直接判文件损坏
  const notesXml = withNotes && notes ? notesSheetXml(notes, intern) : ''

  const contentTypes =
    XML_HEAD +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    (withNotes
      ? '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      : '') +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '</Types>'

  const rootRels =
    XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'

  const workbook =
    XML_HEAD +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${escAttr(safeSheetName(options.sheetName))}" sheetId="1" r:id="rId1"/>` +
    (withNotes ? `<sheet name="${escAttr(notesSheetName)}" sheetId="2" r:id="rId4"/>` : '') +
    '</sheets>' +
    '</workbook>'

  const workbookRels =
    XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
    (withNotes
      ? '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
      : '') +
    '</Relationships>'

  const sharedStringsXml =
    XML_HEAD +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">` +
    shared.map((text) => `<si><t xml:space="preserve">${esc(text)}</t></si>`).join('') +
    '</sst>'

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
    { name: '_rels/.rels', data: encoder.encode(rootRels) },
    { name: 'xl/workbook.xml', data: encoder.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(workbookRels) },
    { name: 'xl/styles.xml', data: encoder.encode(STYLES_XML) },
    { name: 'xl/sharedStrings.xml', data: encoder.encode(sharedStringsXml) },
    { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(sheetXml) },
  ]
  if (withNotes) {
    entries.push({ name: 'xl/worksheets/sheet2.xml', data: encoder.encode(notesXml) })
  }
  return zip(entries)
}

/** 直接触发浏览器下载一段字节流 */
export function downloadBytes(fileName: string, bytes: Uint8Array): void {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: MIME })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  // 立刻 revoke 会让部分浏览器来不及取数据，留一点余量
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}

/** 生成并直接触发浏览器下载 */
export function downloadXlsx<T>(fileName: string, options: XlsxOptions<T>): void {
  downloadBytes(fileName, buildXlsx(options))
}

/** 文件名里的日期后缀，形如 2026-10-09 */
export function fileStamp(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
