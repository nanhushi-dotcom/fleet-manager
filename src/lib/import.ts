/**
 * Excel 批量导入的通用引擎：把解析出来的二维文本校验成可入库的对象，并给出**逐格**的错误明细。
 *
 * 刻意不含任何 React 或网络依赖 —— 这样能用 esbuild 打包成 cjs 直接跑单测，
 * 也能在只读/离线场景复用（项目里纯函数一律这么放，见 MEMORY.md §10）。
 *
 * 校验策略是「先全量校验、再统一入库」：错误一次性列全，用户改完 Excel 再传一次，
 * 而不是边导边写、导到一半失败留下一堆半成品数据。
 */

/* ---------------------------------------------------------------- 类型 */

export interface ImportColumn<T> {
  /**
   * 组装行对象用的字段名。
   * 写成 `Extract<keyof T, string>` 而不是 string：列定义里手写字段名，写错一个字母
   * 只会在运行时表现为「存进去是空的」，类型检查能把它挡在编译期。
   */
  key: Extract<keyof T, string>
  /** 表头名，模板里写的就是它 */
  header: string
  /** 兼容的表头别名（例如导出文件里用的旧叫法），定位列时一并识别 */
  aliases?: string[]
  /** 必填列：单元格为空直接判错，不进 parse */
  required?: boolean
  /** 取值白名单，填了就必须落在这几个值里 */
  options?: readonly string[]
  /** 单元格文本 → 字段值。抛 Error 时消息会原样展示给用户 */
  parse: (raw: string) => unknown
  /** 模板列宽 */
  width?: number
  /** 写进「填表说明」的示例值 */
  example?: string
  /** 写进「填表说明」的补充说明 */
  note?: string
}

export interface ImportIssue {
  /** Excel 里看到的行号（表头为第 1 行时，第一条数据是第 2 行） */
  row: number
  header: string
  /** 单元格里的原始内容，空值显示成「(空)」 */
  raw: string
  message: string
}

export interface ParsedRow<T> {
  excelRow: number
  data: T
}

export interface ImportResult<T> {
  /** 表头所在行（0 起算）；-1 表示没找到表头 */
  headerRowIndex: number
  /** 非空数据行总数（不含表头行与全空行） */
  total: number
  /** 校验通过、可以入库的行 */
  rows: ParsedRow<T>[]
  issues: ImportIssue[]
  /** 被跳过的全空行数 */
  skipped: number
  /** 必填列在表头里找不到，无法继续 */
  missingRequired: string[]
  /** 选填列没找到，按空值处理 */
  missingOptional: string[]
  /** 数据行数超出单次导入上限 */
  overLimit: boolean
}

/** 单次导入的行数上限。批量录入一次几百条够用；再多更可能是选错了文件 */
export const IMPORT_MAX_ROWS = 2000

/* ---------------------------------------------------------------- 取值解析 */

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 年月日是否真实存在（挡掉 2 月 30 日这类），合法则返回 `YYYY-MM-DD` */
function validYmd(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 1900 || year > 2999) return null
  if (month < 1 || month > 12) return null
  if (day < 1 || day > 31) return null
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null
  }
  return `${year}-${pad2(month)}-${pad2(day)}`
}

/**
 * Excel 日期序列号 → `YYYY-MM-DD`。
 *
 * 为什么需要它：在 Excel/WPS 里手工录入日期时，单元格常被自动识别成日期格式，
 * 存进文件的是序列号（2026-10-11 → 46304）。我们的模板把日期写成文本没问题，
 * 但用户直接在模板里改一格日期、格式就会被 Excel 改掉 —— 不认序列号就会静默读成「46304」。
 *
 * ⚠️ 区间**必须两头都卡**，只挡 `serial < 1` 是不够的：`normalizeDate` 把
 *    「任何纯数字」都当序列号候选，于是
 *      · 用户想写 1980-05 却填成 `198005` ⇒ 被算成 **2442 年**
 *      · 用户填了个裸年份 `2026`       ⇒ 被算成 **1905 年**
 *    两种都**不报错**，静默写进库里。真实序列号只覆盖 1900-01-01 ~ 2100-12-31
 *    （1 ~ 73415），而 1900~2999 这一大段数值正是「裸年份」的取值区间，
 *    所以下限必须抬到 3000（≈1908-03-17，车队台账里不可能出现的日期）才能把裸年份挡掉；
 *    上限取 73415（2100-12-31）。越界一律返回 null，让调用方按「日期格式不对」报错。
 */
const SERIAL_MIN = 3000
const SERIAL_MAX = 73415

function serialToDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < SERIAL_MIN || serial > SERIAL_MAX) return null
  const days = Math.floor(serial)
  // 1900 日期系统：serial 1 = 1900-01-01；Excel 又误把 1900 当闰年（虚构了 2 月 29 日），
  // 所以 serial ≥ 60 要按 1899-12-30 起算，59 及以前按 1899-12-31 起算才是对的
  const base = days >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31)
  const date = new Date(base + days * 86400000)
  if (Number.isNaN(date.getTime())) return null
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

/** 日期文本归一。认不出来返回 null，由调用方决定报错还是当空值 */
export function normalizeDate(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (/^\d+(\.\d+)?$/.test(text)) return serialToDate(Number(text))
  const m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/.exec(text)
  return m ? validYmd(Number(m[1]), Number(m[2]), Number(m[3])) : null
}

/** 年月文本归一，统一补成当月 1 号的 `YYYY-MM-01`（与界面上 `<input type="month">` 同口径） */
export function normalizeMonth(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (/^\d+(\.\d+)?$/.test(text)) {
    const iso = serialToDate(Number(text))
    return iso ? `${iso.slice(0, 7)}-01` : null
  }
  const m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})/.exec(text)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  if (!Number.isInteger(year) || year < 1900 || year > 2999 || month < 1 || month > 12) return null
  return `${year}-${pad2(month)}-01`
}

/** 选填文本：空白 → null，避免用空串污染库里可空的文本列 */
export function optionalText(raw: string): string | null {
  const text = raw.trim()
  return text === '' ? null : text
}

/** 必填文本 */
export function requiredText(raw: string): string {
  const text = raw.trim()
  if (!text) throw new Error('必填，不能为空')
  return text
}

/** 选填金额/整数：容忍货币符号、千分位与全角空格 */
export function optionalNumber(raw: string): number | null {
  const text = raw.replace(/[¥￥,\s\u3000]/g, '').replace(/元$/, '')
  if (text === '') return null
  const n = Number(text)
  if (!Number.isFinite(n)) throw new Error(`不是有效数字：「${raw.trim()}」`)
  return n
}

/** 选填日期 */
export function optionalDate(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  const iso = normalizeDate(text)
  if (!iso) throw new Error(`日期无法识别：「${text}」，请填 2026-10-11 这种格式`)
  return iso
}

/** 必填日期 */
export function requiredDate(raw: string): string {
  const iso = optionalDate(raw)
  if (!iso) throw new Error('必填，不能为空')
  return iso
}

/** 选填年月 */
export function optionalMonth(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  const value = normalizeMonth(text)
  if (!value) throw new Error(`年月无法识别：「${text}」，请填 1980-05 这种格式`)
  return value
}

/* ---------------------------------------------------------------- 表头定位 */

/** 表头比对前的归一：去空白、去星号、全角括号转半角、统一小写 */
function normalizeHeader(text: string): string {
  return text
    .replace(/[\s\u3000]+/g, '')
    .replace(/[*＊]/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .toLowerCase()
}

/** 表头单元格是否属于我们要找的列（含「列名 + 括号补充」的宽松匹配，与 findColumn 保持一致） */
function isWantedHeader(cell: string, wanted: Set<string>): boolean {
  if (!cell) return false
  if (wanted.has(cell)) return true
  for (const name of wanted) {
    if (cell.startsWith(`${name}(`)) return true
  }
  return false
}

/**
 * 找表头行：在前 20 行里挑「命中最多」的那一行。
 *
 * 之所以不写死第 1 行：用户常会在模板顶部插入标题或备注行。
 * 之所以要求至少命中 2 列：只命中 1 列很可能只是说明文字里恰好带了同一个词 ——
 * 那时候宁可报「找不到表头」，也不要按错误的列位去读数据。
 */
function locateHeader<T>(grid: string[][], columns: ImportColumn<T>[]): number {
  const wanted = new Set<string>()
  for (const col of columns) {
    wanted.add(normalizeHeader(col.header))
    for (const alias of col.aliases ?? []) wanted.add(normalizeHeader(alias))
  }
  let best = -1
  let bestScore = 0
  const limit = Math.min(grid.length, 20)
  for (let i = 0; i < limit; i += 1) {
    const score = (grid[i] ?? []).reduce(
      (sum, cell) => (isWantedHeader(normalizeHeader(cell), wanted) ? sum + 1 : sum),
      0,
    )
    if (score > bestScore) {
      bestScore = score
      best = i
    }
  }
  // 阈值随列数缩放：正常的模块有 6~9 列，要求至少命中 2 列；
  // 列数本身就很少时（单列表）再卡 2 列就永远找不到表头了
  return bestScore >= Math.min(2, columns.length) ? best : -1
}

/**
 * 在表头行里给一列找位置。
 *
 * 先做完全相等匹配；都没命中时退一步，认「表头 = 列名 + 括号补充」这种写法 ——
 * 用户很自然会把表头写成「购置日期（选填）」「里程 (km)」，为此多配一个别名不现实。
 * 要求括号紧跟在列名后面，是为了避免「出生年月」误配到「出生年月日」。
 */
function findColumn<T>(headerCells: string[], col: ImportColumn<T>): number {
  const names = [col.header, ...(col.aliases ?? [])].map(normalizeHeader)
  for (const name of names) {
    const index = headerCells.indexOf(name)
    if (index >= 0) return index
  }
  for (const name of names) {
    const index = headerCells.findIndex((cell) => cell.startsWith(`${name}(`))
    if (index >= 0) return index
  }
  return -1
}

function isBlankRow(line: string[] | undefined): boolean {
  if (!line) return true
  return line.every((cell) => !cell || cell.trim() === '')
}

/* ---------------------------------------------------------------- 主流程 */

/**
 * @param finalize 行级后处理（可选），逐列解析完、判定合格之后调用一次。
 *   给模板一个「看清整行」的机会 —— 列解析是逐格独立的，做不了跨列判断
 *   （例：非换胎记录要清空轮胎两列）。抛出的错误会当成这一行的错误处理。
 */
export function parseGrid<T>(
  grid: string[][],
  columns: ImportColumn<T>[],
  finalize?: (data: T) => T,
): ImportResult<T> {
  const empty: ImportResult<T> = {
    headerRowIndex: -1,
    total: 0,
    rows: [],
    issues: [],
    skipped: 0,
    missingRequired: columns.filter((col) => col.required).map((col) => col.header),
    missingOptional: columns.filter((col) => !col.required).map((col) => col.header),
    overLimit: false,
  }

  const headerRowIndex = locateHeader(grid, columns)
  if (headerRowIndex < 0) return empty

  // 表头归一后逐列定位；`indexOf` 天然只认第一处，重名列（导出文件里「购置日期」出现过两次）时会取第一列
  const headerCells = (grid[headerRowIndex] ?? []).map(normalizeHeader)
  const picked = columns.map((col) => findColumn(headerCells, col))

  const missingRequired: string[] = []
  const missingOptional: string[] = []
  columns.forEach((col, i) => {
    if (picked[i] >= 0) return
    if (col.required) missingRequired.push(col.header)
    else missingOptional.push(col.header)
  })
  if (missingRequired.length > 0) {
    return { ...empty, headerRowIndex, missingRequired, missingOptional }
  }

  const candidates = grid
    .slice(headerRowIndex + 1)
    .map((line, i) => ({ line, excelRow: headerRowIndex + 2 + i }))
    .filter((item) => !isBlankRow(item.line))
  const skipped = grid.length - (headerRowIndex + 1) - candidates.length

  if (candidates.length > IMPORT_MAX_ROWS) {
    return {
      ...empty,
      headerRowIndex,
      skipped,
      total: candidates.length,
      missingRequired,
      missingOptional,
      overLimit: true,
    }
  }

  const rows: ParsedRow<T>[] = []
  const issues: ImportIssue[] = []

  for (const { line, excelRow } of candidates) {
    const record: Record<string, unknown> = {}
    let failed = false

    columns.forEach((col, i) => {
      const index = picked[i]
      // 选填列在表头里缺失时，整列按空值处理
      const raw = index >= 0 ? (line[index] ?? '') : ''
      const text = raw.trim()

      if (!text) {
        if (col.required) {
          issues.push({ row: excelRow, header: col.header, raw: '(空)', message: '必填，不能为空' })
          failed = true
          return
        }
        // 选填列留空时仍然问一次 parse：它可能给出「留空就用默认值」这种语义
        // （如 状态留空按「正常」），比在页面里到处补 ?? 默认值清楚。
        // 解析器不接受空串也属正常，按空值处理即可。
        try {
          record[col.key] = col.parse('') ?? null
        } catch {
          record[col.key] = null
        }
        return
      }

      if (col.options && !col.options.includes(text)) {
        issues.push({
          row: excelRow,
          header: col.header,
          raw: text,
          message: `只能填「${col.options.join(' / ')}」`,
        })
        failed = true
        return
      }

      try {
        record[col.key] = col.parse(text)
      } catch (err) {
        issues.push({
          row: excelRow,
          header: col.header,
          raw: text,
          message: err instanceof Error ? err.message : String(err),
        })
        failed = true
      }
    })

    // 有一格不合格整行都不入库：半行数据比不导入更难排查
    if (failed) continue

    if (!finalize) {
      rows.push({ excelRow, data: record as T })
      continue
    }
    try {
      rows.push({ excelRow, data: finalize(record as T) })
    } catch (err) {
      issues.push({
        row: excelRow,
        header: '整行',
        raw: '',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    headerRowIndex,
    total: candidates.length,
    rows,
    issues,
    skipped,
    missingRequired,
    missingOptional,
    overLimit: false,
  }
}

/* ---------------------------------------------------------------- 重复行 */

/**
 * 单元格值归一：把「同一格内容」的不同写法收敛成同一个字符串。
 *
 * ⚠️ 数值必须归一 —— 云 SDK 会把 numeric 列返回成字符串（`"1200.00"`，
 *    见 MEMORY.md 附录 D），而导入解析出来的是 number（`1200`）。
 *    不做这一步，「导入 → 导出 → 再导入」会被判成两条不同记录。
 */
function normalizeCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  const text = String(value).trim()
  if (!text) return ''
  // 纯数字串（含小数、负号）统一成数值形态："1200.00" → "1200"、"0.500" → "0.5"
  // ⚠️ **超过 15 位的纯数字串绝不能过 `Number()`**：JS 的安全整数上限是 2^53−1
  //    （≈9.007e15，16 位），再长就会丢精度、前导零也一起丢 ——
  //    `"00881234567890123456"` 会被归一成 `"8812345678900000000"`，
  //    于是两个本来**不同**的保单号有概率落进同一个指纹 ⇒ 去重**误判为重复、
  //    静默跳过一条真实记录**。原样保留最安全：数字形态归一本来只是为了让
  //    「导入 → 导出 → 再导入」对得上，长串按文本比对同样对得上。
  if (text.length <= 15 && /^-?\d+(\.\d+)?$/.test(text)) return String(Number(text))
  return text
}

/**
 * 一行的「内容指纹」：按列定义顺序把每个字段归一后拼起来。
 *
 * ⚠️ **只取列定义里出现的字段** —— 库里读出来的记录还带 `id` / `owner_id` /
 *    `created_at`，那些不是「这一行内容」的一部分。带上它们就永远比不出重复
 *    （库里那条的 created_at 不可能和导入的相同）。
 *
 * 用 `\u0000` 当分隔符：正常的表格内容里不会出现这个字符，
 * 否则「备注列 = "ab"」和「两列分别是 "a" / "b"」会拼出同一个指纹。
 *
 * 第一参取 `unknown` 而不是 `T`：库里读出来的记录是 `Vehicle` / `InsurancePolicy`
 * 这些**更宽**的类型，逐字段取值本来就有意绕开类型检查（只认列定义里的 key）。
 */
export function rowFingerprint<T>(data: unknown, columns: readonly ImportColumn<T>[]): string {
  const cells: string[] = []
  for (const col of columns) {
    cells.push(normalizeCell((data as Record<string, unknown>)[col.key]))
  }
  return cells.join('\u0000')
}

/**
 * 指纹是否「整行都空」。
 *
 * 这是为两种脏输入准备的护栏，两者都会让指纹退化成「一串分隔符」：
 *   - `columns` 是空数组（不该发生）
 *   - `existing` 里混进了**字段名与列定义对不上**的记录（例如拿保单对象去比车辆列）
 * 此时若不排除，库里那一条空指纹会把文件里的行**整体误判成重复、一条都不写** ——
 * 静默丢数据，比报错难查得多。
 */
function isBlankFingerprint(fingerprint: string): boolean {
  return fingerprint.replace(/\u0000/g, '') === ''
}

export interface DedupeResult<T> {
  /** 可以入库的行 */
  rows: ParsedRow<T>[]
  /** 被判定为重复、直接跳过的行（原样保留行号，供界面说明） */
  duplicates: ParsedRow<T>[]
  /** 其中「系统里已经有完全一样的一条」的条数 */
  existingCount: number
  /** 其中「同一份文件里前面已经出现过」的条数 */
  withinFileCount: number
}

/**
 * 跳过「完全相同的一行」。
 *
 * 两道判定合成一次扫描（顺序反过来才省事：库里已有的先进指纹集合，
 * 于是文件里第一行就能立刻判出「库里已有」，且它同时会被登记进集合，
 * 让文件内的第二行也一起被拦下）：
 *   1. 与**系统里已有的记录**整行相同 → 跳过（防止同一份文件重复导入两次）
 *   2. 与**同一份文件里前面出现过的行**整行相同 → 跳过
 *
 * 判定粒度是「整行所有列都一致」，任取一个字段不同就是两条独立记录 ——
 * 这一点是刻意的：同一辆车同一天做两次内容相同的保养、同名同生日的驾驶员，
 * 业务上都可能是真实存在的两条数据，不该因为「看着像」就被吞掉。
 *
 * @param existing 库里已有的记录。字段多于列定义没关系，多出来的会被忽略；
 *                 传空数组（或省略）就只做文件内去重。
 * @param finalize 行级归一（可选）。**两侧都会用它过一遍** —— 文件里解析出来的行、
 *                 以及库里读出来的记录都归到同一种表示再比指纹。理由见 import-specs 里
 *                 `maintenanceImportTemplate.finalize` 的注释：同一条业务数据在不同
 *                 写入路径下可能有 `null` / 默认值 两种存法，只归一一边等于没归一。
 */
export function dedupeImportRows<T>(
  rows: readonly ParsedRow<T>[],
  columns: readonly ImportColumn<T>[],
  existing: readonly unknown[] = [],
  finalize?: (data: T) => T,
): DedupeResult<T> {
  /** 归一失败（finalize 抛错）就退回原值 —— 比对次优，也好过整批导入炸掉 */
  const normalize = (data: unknown): unknown => {
    if (!finalize) return data
    try {
      return finalize(data as T)
    } catch {
      return data
    }
  }

  const fromStore = new Set<string>()
  for (const record of existing) {
    const fp = rowFingerprint(normalize(record), columns)
    // 整行空的记录不进集合：结构对不上的脏数据会把新数据全部误杀（见 isBlankFingerprint）
    if (!isBlankFingerprint(fp)) fromStore.add(fp)
  }

  const seen = new Set<string>(fromStore)
  const keep: ParsedRow<T>[] = []
  const duplicates: ParsedRow<T>[] = []
  let existingCount = 0
  let withinFileCount = 0

  for (const row of rows) {
    const fp = rowFingerprint(normalize(row.data), columns)
    // 整行空的行不参与去重：必填列本该拦住它，这里是最后一道保险
    if (isBlankFingerprint(fp)) {
      keep.push(row)
      continue
    }
    if (seen.has(fp)) {
      duplicates.push(row)
      // 库里已有优先计入「与系统重复」：这一行无论怎么排在前都会被拦下
      if (fromStore.has(fp)) existingCount += 1
      else withinFileCount += 1
      continue
    }
    seen.add(fp)
    keep.push(row)
  }

  return { rows: keep, duplicates, existingCount, withinFileCount }
}

/* ---------------------------------------------------------------- 写入 */

export interface WriteFailure {
  excelRow: number
  message: string
}

export interface WriteReport {
  ok: number
  failures: WriteFailure[]
}

/** 每批条数：整批失败时要退化成逐条重试，批太大重试代价高，批太小请求次数多 */
const WRITE_CHUNK = 100

/**
 * 分批写入。
 *
 * 先按批提交（快），**某一批失败时才退回逐条提交**，把失败精确定位到具体行 ——
 * 否则只能告诉用户「第 23 到 122 行里有问题」，等于没说。
 */
export async function writeRows<T>(
  rows: ParsedRow<T>[],
  write: { bulk: (items: T[]) => Promise<void>; single: (item: T) => Promise<void> },
  describe: (err: unknown) => string,
): Promise<WriteReport> {
  const failures: WriteFailure[] = []
  let ok = 0

  for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
    const chunk = rows.slice(start, start + WRITE_CHUNK)
    try {
      await write.bulk(chunk.map((item) => item.data))
      ok += chunk.length
      continue
    } catch {
      // 落到这里说明这一批里有脏数据，逐条重试以定位
    }
    for (const item of chunk) {
      try {
        await write.single(item.data)
        ok += 1
      } catch (err) {
        failures.push({ excelRow: item.excelRow, message: describe(err) })
      }
    }
  }

  return { ok, failures }
}

/* ---------------------------------------------------------------- 模板说明 */

/**
 * 生成「填表说明」工作表的内容。
 *
 * 由列定义自动推导，不再手写一份 —— 手写的说明迟早会和代码里的校验规则对不上，
 * 而导入失败时用户最先翻的就是这张表。
 */
export function buildTemplateNotes<T>(columns: ImportColumn<T>[], extra: string[] = []): string[] {
  const lines = columns.map((col, i) => {
    const parts: string[] = [`${i + 1}. ${col.header}（${col.required ? '必填' : '选填'}）`]
    if (col.options) parts.push(`只能填：${col.options.join(' / ')}`)
    if (col.example) parts.push(`示例：${col.example}`)
    if (col.note) parts.push(col.note)
    return parts.join('　')
  })
  return [...lines, '', ...extra]
}
