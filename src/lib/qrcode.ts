/**
 * QR 码编码（byte 模式，版本 1–10）。
 *
 * 为什么要自己写：整站只有这一处要用二维码，而且**内容随时可能是内网地址**
 * （NAS 局域网 IP、换域名之后的新域名）。引第三方库要进 bundle、要跟着
 * 供应链漏洞走（`lib/xlsx.ts` 不用 SheetJS 也是这个理由）；引在线生成服务
 * 则要求浏览器能访问外网，内网部署直接白屏。手写一份三百行的编码器，
 * 一次写对、永不失效。
 *
 * 只实现到**版本 10**：byte 模式在 M 级纠错下容量 213 字节，够放一个
 * 两百多字符的下载地址。超了会抛错，由调用方决定怎么兜（当前调用方
 * 直接不显示二维码 —— 一个显示不出来的方块比空白更让人困惑）。
 *
 * 正确性验证方式见 `.workbuddy/tmp/qrcode.test.ts`：与 Python 的 `segno`
 * 做**逐模块比对**（8 种掩码 × 多个版本/纠错等级/内容长度），不是"看起来像就行"。
 *
 * 实现依据：ISO/IEC 18004（表 9 的分块结构、格式/版本信息 BCH、8 种掩码
 * 与罚分规则）。代码结构参考 Nayuki 的 QR Code generator（MIT）思路，
 * 但为 TS 重写且只保留 byte 模式。
 */

export type QrEcLevel = 'L' | 'M' | 'Q' | 'H'

export interface QrOptions {
  /** 纠错等级，默认 M（约 15% 冗余）。屏幕扫码用 M 足够，且矩阵不至于过大 */
  ec?: QrEcLevel
  /** 强制版本 1–10；不传则自动选「放得下的最小版本」 */
  version?: number
  /** 强制掩码 0–7；不传则按标准罚分自动选。仅供测试对照使用 */
  mask?: number
}

export interface QrCode {
  version: number
  /** 边长（模块数），= 17 + 4 × version */
  size: number
  mask: number
  ec: QrEcLevel
  /** modules[row][col] === true 表示深色模块 */
  modules: boolean[][]
}

/** 支持的最高版本。byte 模式 M 级在 v10 可放 213 字节 */
export const QR_MAX_VERSION = 10

/** 格式信息里纠错等级的 2 位编码（注意不是 L/M/Q/H 的顺序） */
const EC_FORMAT_BITS: Record<QrEcLevel, number> = { L: 1, M: 0, Q: 3, H: 2 }

/**
 * 每版本、每纠错等级的 RS 分块结构：
 * [每块纠错码字数, 组1块数, 组1每块数据码字数, 组2块数, 组2每块数据码字数]
 * 来源：ISO/IEC 18004 表 9。
 */
const BLOCK_STRUCTURE: Record<number, Record<QrEcLevel, [number, number, number, number, number]>> = {
  1: { L: [7, 1, 19, 0, 0], M: [10, 1, 16, 0, 0], Q: [13, 1, 13, 0, 0], H: [17, 1, 9, 0, 0] },
  2: { L: [10, 1, 34, 0, 0], M: [16, 1, 28, 0, 0], Q: [22, 1, 22, 0, 0], H: [28, 1, 16, 0, 0] },
  3: { L: [15, 1, 55, 0, 0], M: [26, 1, 44, 0, 0], Q: [18, 2, 17, 0, 0], H: [22, 2, 13, 0, 0] },
  4: { L: [20, 1, 80, 0, 0], M: [18, 2, 32, 0, 0], Q: [26, 2, 24, 0, 0], H: [16, 4, 9, 0, 0] },
  5: { L: [26, 1, 108, 0, 0], M: [24, 2, 43, 0, 0], Q: [18, 2, 15, 2, 16], H: [22, 2, 11, 2, 12] },
  6: { L: [18, 2, 68, 0, 0], M: [16, 4, 27, 0, 0], Q: [24, 4, 19, 0, 0], H: [28, 4, 15, 0, 0] },
  7: { L: [20, 2, 78, 0, 0], M: [18, 4, 31, 0, 0], Q: [18, 2, 14, 4, 15], H: [26, 4, 13, 1, 14] },
  8: { L: [24, 2, 97, 0, 0], M: [22, 2, 38, 2, 39], Q: [22, 4, 18, 2, 19], H: [26, 4, 14, 2, 15] },
  9: { L: [30, 2, 116, 0, 0], M: [22, 3, 36, 2, 37], Q: [20, 4, 16, 4, 17], H: [24, 4, 12, 4, 13] },
  10: { L: [18, 2, 68, 2, 69], M: [26, 4, 43, 1, 44], Q: [24, 6, 19, 2, 20], H: [28, 6, 15, 2, 16] },
}

/** 各版本对齐图案的中心坐标（ISO 表 E.1） */
const ALIGNMENT_CENTRES: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
}

/* ---------------------------------------------------------------- GF(256) */

interface GfTables {
  exp: Uint8Array
  log: Uint8Array
}

function buildGfTables(): GfTables {
  const exp = new Uint8Array(512)
  const log = new Uint8Array(256)
  let x = 1
  for (let i = 0; i < 255; i++) {
    exp[i] = x
    log[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d // 本原多项式 x^8 + x^4 + x^3 + x^2 + 1
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255]
  return { exp, log }
}

const GF = buildGfTables()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF.exp[GF.log[a] + GF.log[b]]
}

/** 生成多项式 ∏(x - α^i)，返回值**去掉首项 1**，长度 = degree */
function rsGenerator(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const alpha = GF.exp[i]
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], alpha)
    }
    poly = next
  }
  return poly.slice(1)
}

/** 对一块数据做 RS 纠错编码，返回 ecCount 个纠错码字 */
function rsEncode(data: number[], ecCount: number): number[] {
  const gen = rsGenerator(ecCount)
  const rem = new Array<number>(ecCount).fill(0)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.shift()
    rem.push(0)
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) rem[i] ^= gfMul(gen[i], factor)
    }
  }
  return rem
}

/* ------------------------------------------------------------ 数据码字 */

function utf8Bytes(text: string): number[] {
  // TextEncoder 在浏览器与 node 都有；这里不用 Buffer 以保持前端可用
  const bytes = new TextEncoder().encode(text)
  return Array.from(bytes)
}

/** byte 模式下字符计数区的位宽 */
function charCountBits(version: number): number {
  return version < 10 ? 8 : 16
}

function totalDataCodewords(version: number, ec: QrEcLevel): number {
  const [, b1, d1, b2, d2] = BLOCK_STRUCTURE[version][ec]
  return b1 * d1 + b2 * d2
}

/** 该版本/纠错等级能否放下这些字节（含 4 位模式指示与计数区） */
function fits(version: number, ec: QrEcLevel, byteLength: number): boolean {
  const capacityBits = totalDataCodewords(version, ec) * 8
  return 4 + charCountBits(version) + byteLength * 8 <= capacityBits
}

/**
 * 数据 → 交织后的完整码字序列。
 * 步骤：模式指示 + 计数 + 数据 + 终止符 → 补字节 → 补 0xEC/0x11 → 分块 RS → 交织。
 */
function buildCodewords(bytes: number[], version: number, ec: QrEcLevel): number[] {
  const [ecPerBlock, b1, d1, b2, d2] = BLOCK_STRUCTURE[version][ec]
  const totalData = b1 * d1 + b2 * d2

  const bits: number[] = []
  const pushBits = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }

  pushBits(0b0100, 4) // 模式指示：byte
  pushBits(bytes.length, charCountBits(version))
  for (const b of bytes) pushBits(b, 8)

  // 终止符最多 4 个 0，且不能超出容量
  const capacityBits = totalData * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  // 补齐到整字节
  while (bits.length % 8 !== 0) bits.push(0)

  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]
    data.push(v)
  }
  // 剩余容量用 0xEC / 0x11 交替填充
  const pads = [0xec, 0x11]
  for (let i = 0; data.length < totalData; i++) data.push(pads[i % 2])

  // 分块
  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let offset = 0
  for (let i = 0; i < b1; i++) {
    dataBlocks.push(data.slice(offset, offset + d1))
    offset += d1
  }
  for (let i = 0; i < b2; i++) {
    dataBlocks.push(data.slice(offset, offset + d2))
    offset += d2
  }
  for (const block of dataBlocks) ecBlocks.push(rsEncode(block, ecPerBlock))

  // 交织：先按列取数据码字，再按列取纠错码字
  const out: number[] = []
  const maxData = Math.max(d1, d2)
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i])
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) out.push(block[i])
  }
  return out
}

/* -------------------------------------------------------------- 矩阵布局 */

const MASK_FUNCTIONS: Array<(row: number, col: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

/** 格式信息：5 位（2 位纠错等级 + 3 位掩码）+ BCH(15,5) + 固定掩码 0x5412 */
export function formatBits(ec: QrEcLevel, mask: number): number {
  const data = (EC_FORMAT_BITS[ec] << 3) | mask
  let rem = data << 10
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i
  }
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412
}

/** 版本信息：6 位版本号 + BCH(18,6)，仅 v7 及以上存在 */
export function versionBits(version: number): number {
  let rem = version << 12
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i
  }
  return (version << 12) | (rem & 0xfff)
}

interface Canvas {
  modules: boolean[][]
  reserved: boolean[][]
  size: number
}

function newCanvas(size: number): Canvas {
  return {
    size,
    modules: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
    reserved: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
  }
}

function setFunction(cv: Canvas, row: number, col: number, dark: boolean): void {
  cv.modules[row][col] = dark
  cv.reserved[row][col] = true
}

/** 三个定位图案 + 分隔带 */
function drawFinders(cv: Canvas): void {
  const origins: Array<[number, number]> = [
    [0, 0],
    [0, cv.size - 7],
    [cv.size - 7, 0],
  ]
  for (const [r0, c0] of origins) {
    // 从 -1 开始画，多出来的那一圈就是分隔带（全白）
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr
        const c = c0 + dc
        if (r < 0 || r >= cv.size || c < 0 || c >= cv.size) continue
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        const dark = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (onBorder || inCore))
        setFunction(cv, r, c, dark)
      }
    }
  }
}

/** 定时图案：第 6 行与第 6 列，深浅交替 */
function drawTiming(cv: Canvas): void {
  for (let i = 8; i < cv.size - 8; i++) {
    const dark = i % 2 === 0
    setFunction(cv, 6, i, dark)
    setFunction(cv, i, 6, dark)
  }
}

/** 对齐图案（跳过与定位图案重叠的三个角） */
function drawAlignment(cv: Canvas, version: number): void {
  const centres = ALIGNMENT_CENTRES[version]
  const last = cv.size - 7
  for (const r of centres) {
    for (const c of centres) {
      const isCorner = (r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)
      if (isCorner) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setFunction(cv, r + dr, c + dc, dark)
        }
      }
    }
  }
}

/** 预留格式信息与版本信息区域（值稍后写入），并把最右下那个固定深色模块画上 */
function reserveFormatAreas(cv: Canvas, version: number): void {
  const size = cv.size
  for (let i = 0; i < 9; i++) {
    if (!cv.reserved[8][i]) setFunction(cv, 8, i, false)
    if (!cv.reserved[i][8]) setFunction(cv, i, 8, false)
  }
  for (let i = 0; i < 8; i++) {
    if (!cv.reserved[8][size - 1 - i]) setFunction(cv, 8, size - 1 - i, false)
    if (!cv.reserved[size - 1 - i][8]) setFunction(cv, size - 1 - i, 8, false)
  }
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        setFunction(cv, i, size - 11 + j, false)
        setFunction(cv, size - 11 + j, i, false)
      }
    }
  }
  // 固定的深色模块（必须存在，扫描器靠它定位）
  setFunction(cv, size - 8, 8, true)
}

/** 按 zigzag 顺序把数据位填进非功能区 */
function placeData(cv: Canvas, bits: number[]): void {
  const size = cv.size
  let index = 0
  let row = size - 1
  let direction = -1 // -1 = 向上
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col-- // 第 6 列是定时图案，整列跳过
    for (;;) {
      for (let k = 0; k < 2; k++) {
        const c = col - k
        if (cv.reserved[row][c]) continue
        const bit = index < bits.length ? bits[index] === 1 : false
        cv.modules[row][c] = bit
        index++
      }
      row += direction
      if (row < 0 || row >= size) {
        row -= direction
        direction = -direction
        break
      }
    }
  }
}

/** 按掩码翻转数据模块（功能区不动） */
function applyMask(cv: Canvas, mask: number): void {
  const fn = MASK_FUNCTIONS[mask]
  for (let r = 0; r < cv.size; r++) {
    for (let c = 0; c < cv.size; c++) {
      if (cv.reserved[r][c]) continue
      if (fn(r, c)) cv.modules[r][c] = !cv.modules[r][c]
    }
  }
}

/**
 * 写入格式信息的两份拷贝。
 *
 * ⚠️ 位序与坐标是这块最容易写错的地方：**bit0 在左下、bit14 在左上角**，
 * 而且「第一份」是沿左上定位图案的**竖列 + 横排**两条 L 形。写成转置
 * （bit0 放横排）时矩阵看上去仍是二维码、版本与掩码都对，只有扫不出来 ——
 * 所以这里的位置由 segno 参照矩阵反推确定，并由 qrcode.test.ts 逐模块守着。
 */
function drawFormat(cv: Canvas, ec: QrEcLevel, mask: number): void {
  const size = cv.size
  const bits = formatBits(ec, mask)
  const bit = (i: number) => ((bits >>> i) & 1) === 1

  // 第一份：bit0–5 竖列 (row i, col 8)；bit6–8 拐角；bit9–14 横排 (row 8, col 5..0)
  for (let i = 0; i <= 5; i++) cv.modules[i][8] = bit(i)
  cv.modules[7][8] = bit(6)
  cv.modules[8][8] = bit(7)
  cv.modules[8][7] = bit(8)
  for (let i = 9; i < 15; i++) cv.modules[8][14 - i] = bit(i)

  // 第二份：bit0–7 在 (row 8, col size-1..size-8)；bit8–14 在 (row size-7..size-1, col 8)
  for (let i = 0; i < 8; i++) cv.modules[8][size - 1 - i] = bit(i)
  for (let i = 8; i < 15; i++) cv.modules[size - 15 + i][8] = bit(i)

  // 深色模块与第二份格式信息的末位相邻，必须最后写回，否则会被覆盖成白
  cv.modules[size - 8][8] = true
}

/** 写入版本信息的两份拷贝（v7+） */
function drawVersion(cv: Canvas, version: number): void {
  if (version < 7) return
  const size = cv.size
  const bits = versionBits(version)
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    cv.modules[b][a] = dark
    cv.modules[a][b] = dark
  }
}

/* ---------------------------------------------------------------- 罚分 */

/**
 * 规则 3：定位图案形状（1:1:3:1:1）且一侧有 4 个浅色模块。
 *
 * ⚠️ 这里**不能**用「滑动窗口比对 11 位模式」的写法：`1011101` 前后各 4 个
 * 浅色时，`10111010000` 与 `00001011101` 两个窗口都会命中，同一次出现被
 * 记 80 分 —— 结果就是自动选掩码时永远偏向某几个掩码（实测选了 mask 0，
 * 而所有参考实现都选 2）。按「先找 7 位形状，再单向检查两侧」才对。
 */
function finderLikePenalty(line: boolean[]): number {
  const n = line.length
  let score = 0
  let i = 0
  while (i + 7 <= n) {
    const hit =
      line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4] && !line[i + 5] && line[i + 6]
    if (!hit) {
      i++
      continue
    }
    // 贴边视作外侧就是静默区（浅色）
    const lightBefore = i === 0 || line.slice(Math.max(i - 4, 0), i).every((v) => !v)
    const lightAfter = i + 7 === n || line.slice(i + 7, Math.min(i + 11, n)).every((v) => !v)
    if (lightBefore || lightAfter) {
      score += 40
      i += 7
    } else {
      // 两侧都不是浅色 ⇒ 这次出现不计分，但向后重叠搜索仍可能命中新的形状
      i += 4
    }
  }
  return score
}

/** 掩码罚分（ISO 表 11 的 N1–N4）。导出供单测比对参考实现 */
export function maskPenalty(modules: boolean[][]): number {
  return penaltyScore(modules)
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length
  let score = 0

  const linePenalty = (line: boolean[]) => {
    // 规则 1：连续同色 ≥5 个，3 + (run - 5)
    let runColor = line[0]
    let runLength = 1
    for (let i = 1; i < line.length; i++) {
      if (line[i] === runColor) {
        runLength++
        if (runLength === 5) score += 3
        else if (runLength > 5) score += 1
      } else {
        runColor = line[i]
        runLength = 1
      }
    }
    score += finderLikePenalty(line)
  }

  for (let i = 0; i < size; i++) {
    const row: boolean[] = []
    const col: boolean[] = []
    for (let j = 0; j < size; j++) {
      row.push(modules[i][j])
      col.push(modules[j][i])
    }
    linePenalty(row)
    linePenalty(col)
  }

  // 规则 2：2×2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c]
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3
    }
  }

  // 规则 4：深色占比偏离 50% 的程度，每 5% 记 10 分
  let dark = 0
  for (const row of modules) for (const m of row) if (m) dark++
  const total = size * size
  score += Math.floor(Math.abs(20 * dark - 10 * total) / total) * 10

  return score
}

/* ------------------------------------------------------------------ 入口 */

function buildWithMask(
  codewords: number[],
  version: number,
  ec: QrEcLevel,
  mask: number,
): QrCode {
  const size = 17 + version * 4
  const cv = newCanvas(size)
  drawFinders(cv)
  drawTiming(cv)
  drawAlignment(cv, version)
  reserveFormatAreas(cv, version)

  const bits: number[] = []
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1)
  }
  placeData(cv, bits)
  applyMask(cv, mask)
  drawFormat(cv, ec, mask)
  drawVersion(cv, version)

  return { version, size, mask, ec, modules: cv.modules }
}

/**
 * 把文本编成 QR 矩阵。
 *
 * 抛错的情况只有一种：内容超出 v10 的 byte 模式容量（地址异乎寻常地长）。
 * 调用方应当 catch 并放弃渲染二维码，而不是让整页崩掉。
 */
export function encodeQr(text: string, options: QrOptions = {}): QrCode {
  const ec = options.ec ?? 'M'
  const bytes = utf8Bytes(text)
  if (bytes.length === 0) throw new Error('二维码内容为空')

  let version = options.version
  if (version == null) {
    version = 0
    for (let v = 1; v <= QR_MAX_VERSION; v++) {
      if (fits(v, ec, bytes.length)) {
        version = v
        break
      }
    }
    if (version === 0) throw new Error('内容过长，无法生成二维码')
  } else {
    if (version < 1 || version > QR_MAX_VERSION) throw new Error('不支持的二维码版本')
    if (!fits(version, ec, bytes.length)) throw new Error('内容过长，无法放进指定的二维码版本')
  }

  const codewords = buildCodewords(bytes, version, ec)

  if (options.mask != null) {
    if (options.mask < 0 || options.mask > 7) throw new Error('掩码必须在 0–7 之间')
    return buildWithMask(codewords, version, ec, options.mask)
  }

  let best: QrCode | null = null
  let bestScore = Infinity
  for (let mask = 0; mask < 8; mask++) {
    const candidate = buildWithMask(codewords, version, ec, mask)
    const score = penaltyScore(candidate.modules)
    if (score < bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return best as QrCode
}

/**
 * 数据码字序列（含 RS 纠错与交织，尚未展开成位）。
 *
 * 单独导出是为了让单测能在**码字层**定位问题：矩阵不一致时，
 * 先看码字是否一致，就能区分"编码错了"还是"布局/掩码错了"。
 */
export function encodeCodewords(text: string, ec: QrEcLevel, version: number): number[] {
  return buildCodewords(utf8Bytes(text), version, ec)
}

/**
 * 矩阵 → SVG path（合并水平连续模块，一个 run 一条子路径）。
 * 用 path 而不是几百个 rect：DOM 节点少一个数量级，扫码渲染也更快。
 */
export function qrToPath(qr: QrCode): string {
  const parts: string[] = []
  for (let r = 0; r < qr.size; r++) {
    let c = 0
    while (c < qr.size) {
      if (!qr.modules[r][c]) {
        c++
        continue
      }
      let end = c
      while (end < qr.size && qr.modules[r][end]) end++
      const width = end - c
      parts.push(`M${c} ${r}h${width}v1h-${width}z`)
      c = end
    }
  }
  return parts.join('')
}
