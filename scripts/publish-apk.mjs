#!/usr/bin/env node
/**
 * 一键把刚打好的 APK 发布到 NAS，并更新版本清单（App 自更新的数据源）。
 *
 *   npm run apk            # 出包，产物 车队管理-v<版本>.apk
 *   npm run publish-apk    # 本脚本：上传 + 生成 version.json + 校验
 *
 * 几个刻意的设计，都是踩过就会很疼的地方：
 *
 * 1. **versionCode 从 APK 里读，不从 package.json 重算**。
 *    package.json 的 version 换算成 versionCode 是一套独立逻辑，
 *    万一和 build-apk.mjs 里的换算漂移了，清单里的版本号就和安装包对不上，
 *    表现是「永远提示更新」或「永远不提示更新」——两种都很难查。
 *    直接问 aapt2 要 APK 的真实值，就没有漂移的可能。
 *
 * 2. **远端文件名用 ASCII**（fleet-<版本>.apk）。
 *    URL 里带中文要逐层正确编码，HttpURLConnection 拿到未编码的中文路径
 *    会直接抛异常。本地产物名保持中文（给人看），远端用 ASCII（给机器用）。
 *
 * 3. **更新说明从 README 版本历史表抓**，不另建一份。
 *    那个表本来就是发版时必改的地方，单一出处；表里用「；」分隔即多条。
 *
 * 4. **只保留最近 3 个安装包**，避免目录无限涨。历史包本地都留着。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, '.workbuddy', 'tmp', 'apk-publish')
const SSH_CFG = process.env.FLEET_SSH_CONFIG ?? 'C:/Users/<you>/.ssh/config'
const NAS_HOST = process.env.FLEET_NAS_HOST ?? 'nas'
const REMOTE_DIR = '/vol1/docker/fleet/web/apk'
const REMOTE_STAGE = '/tmp/fleet-apk-stage'
/**
 * 站点地址，只用于最后的自检。
 * 开发机**不在 NAS 同一个局域网**（192.168.0.x 直连不通），所以必须用公网域名，
 * 不能用 127.0.0.1:8000 —— 那个地址只在 NAS 宿主机上才有意义。
 */
const SITE = process.env.FLEET_SITE ?? 'https://che.example.com:8888'

function fail(msg) {
  console.error(`\n✗ ${msg}`)
  process.exit(1)
}

/**
 * NAS 的 sudo 口令。**不写进本文件** —— 这个脚本是要提交到版本库的。
 * 优先环境变量，其次 .workbuddy/tmp/nas-pw（该目录已在 .gitignore 里）。
 */
function nasSudoPassword() {
  if (process.env.FLEET_NAS_SUDO_PW) return process.env.FLEET_NAS_SUDO_PW
  const f = join(ROOT, '.workbuddy', 'tmp', 'nas-pw')
  if (existsSync(f)) {
    const v = readFileSync(f, 'utf8').trim()
    if (v) return v
  }
  fail(
    '缺少 NAS sudo 口令。两种给法任选其一：\n' +
      '  · 设环境变量 FLEET_NAS_SUDO_PW\n' +
      '  · 写一份 .workbuddy/tmp/nas-pw（目录已被 .gitignore 忽略）',
  )
  return ''
}

/**
 * 跑一个子进程，收 stdout / stderr。
 *
 * ⚠️ **刻意不用 `spawnSync`**。这台机器上 `spawnSync` + 管道 stdio 在 Windows 上
 * 会稳定抛 `EBUSY`（libuv 给子进程建匿名管道时拿到 ERROR_SHARING_VIOLATION），
 * 实测 `spawnSync('scp', ...)`、`spawnSync('node', ['-v'])` 全都中招；
 * 而**异步 `spawn`、`execSync`、`spawnSync(..., {stdio:'inherit'})` 三条路都正常**。
 * 所以这里统一走异步 spawn —— 顺带还能把 NAS 脚本的输出实时抖出来。
 *
 * `stream: true` 时边跑边把输出写到当前进程的 stdout/stderr。
 */
function run(cmd, args, opts = {}) {
  const { stream = false, ...spawnOpts } = opts
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(cmd, args, { ...spawnOpts })
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: '', error })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (payload) => {
      if (!settled) {
        settled = true
        resolve(payload)
      }
    }
    child.stdout?.on('data', (d) => {
      const s = d.toString()
      stdout += s
      if (stream) process.stdout.write(s)
    })
    child.stderr?.on('data', (d) => {
      const s = d.toString()
      stderr += s
      if (stream) process.stderr.write(s)
    })
    child.on('error', (error) => done({ status: null, stdout, stderr, error }))
    child.on('close', (status) => done({ status, stdout, stderr, error: null }))
  })
}

/** 异步睡一会儿 */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 带重试的执行。
 *
 * Windows 上进程创建偶发 `EBUSY` —— 刚被写过/正在被杀软实时扫描的可执行文件
 * 会被短暂独占（aapt2.exe、scp.exe 都碰到过）。这类错误等一两秒重试就好，
 * 不要在第一次失败就判定发布失败。
 */
async function runWithRetry(cmd, args, { attempts = 4, delayMs = 1500, opts = {} } = {}) {
  let last = null
  for (let i = 1; i <= attempts; i++) {
    last = await run(cmd, args, opts)
    if (last.status === 0) return last
    const code = last.error?.code
    if (code !== 'EBUSY' && code !== 'EAGAIN') return last
    console.log(`   （${cmd} 第 ${i} 次遭遇 ${code}，重试…）`)
    if (i < attempts) await sleep(delayMs)
  }
  return last
}

/** 把一次失败的子进程结果描述清楚，不要只丢一句「失败了」 */
function describe(res) {
  const bits = []
  if (res.status !== null && res.status !== undefined) bits.push(`exit=${res.status}`)
  if (res.error) bits.push(`${res.error.code ?? ''} ${res.error.message}`)
  const err = (res.stderr ?? '').trim()
  if (err) bits.push(`stderr: ${err.slice(0, 400)}`)
  const out = (res.stdout ?? '').trim()
  if (out) bits.push(`stdout: ${out.slice(0, 400)}`)
  return bits.join(' | ') || '（无任何输出）'
}

/** 在 NAS 上执行一段脚本（走既有的 nas.sh 通道：tr -d '\r' + ssh，不转发参数） */
async function runNas(scriptBody) {
  const path = join(TMP, 'remote.sh')
  writeFileSync(path, scriptBody)
  const res = await run('bash', [join(ROOT, '.workbuddy', 'tmp', 'nas.sh'), path], { cwd: ROOT, stream: true })
  if (res.status !== 0) fail(`NAS 脚本执行失败（exit ${res.status}）`)
  return res.stdout
}

/** 找一个可用的 aapt2（build-tools 目录会随 SDK 升级改名，不写死版本号） */
function findAapt2() {
  if (process.env.FLEET_AAPT2 && existsSync(process.env.FLEET_AAPT2)) return process.env.FLEET_AAPT2
  const sdk = process.env.FLEET_ANDROID_HOME ?? 'C:/Users/<you>/.workbuddy/binaries/android-sdk'
  const bt = join(sdk, 'build-tools')
  if (!existsSync(bt)) return null
  for (const v of readdirSync(bt).sort().reverse()) {
    const p = join(bt, v, 'aapt2.exe')
    if (existsSync(p)) return p
  }
  return null
}

function localIso() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  )
}

/** 版本号 → versionCode，与 build-apk.mjs / android 里同一套换算：主×10000 + 次×100 + 修订 */
function versionCodeOf(name) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(name)
  if (!m) return null
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])
}

/**
 * 解析 README 的版本历史表 —— **更新日志的唯一出处**，不另建一份。
 * 表里用「；」分隔即多条说明。返回顺序与表一致（新版本在上）。
 */
function readmeHistory() {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const re = /^\|\s*(\d+\.\d+\.\d+)\s*\|\s*(.+?)\s*\|\s*$/gm
  const out = []
  let m
  while ((m = re.exec(readme)) !== null) {
    const versionCode = versionCodeOf(m[1])
    if (versionCode === null) continue
    out.push({
      versionName: m[1],
      versionCode,
      notes: m[2]
        .split(/[；;]/)
        .map((s) => s.trim())
        .filter(Boolean),
    })
  }
  return out
}

/** 取某一版的更新说明（表里没有该版本时返回空数组） */
function notesFor(versionName) {
  return readmeHistory().find((v) => v.versionName === versionName)?.notes ?? []
}

// ─────────────────────────────────────────────────────────── 1. 定位产物
// （本文件是 ESM，下面直接用顶层 await，无需套一层 async main）
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = String(pkg.version ?? '')
const apkName = `车队管理-v${version}.apk`
const apkPath = join(ROOT, apkName)
if (!existsSync(apkPath)) {
  fail(`找不到 ${apkName}\n  先跑 npm run apk 出包（或改 package.json 的 version 后再出包）`)
}
const size = statSync(apkPath).size
console.log(`\n── 安装包 ${apkName}  ${(size / 1048576).toFixed(2)} MB`)

/**
 * 读 APK 的真实版本号。
 *
 * 首选 AGP 打包时自己写下的 output-metadata.json —— 它就是 Gradle 用来描述
 * 本次产物的元数据，比事后解析 APK 更直接。更关键的是**它不会踩 aapt2 被占用**：
 * Gradle 会常驻一个 aapt2 daemon，我们直接 spawn aapt2.exe 会拿到 EBUSY。
 * aapt2 留作交叉验证 —— 读得到就比对，读不到只警告，不阻塞发布。
 */
function readVersionFromMetadata() {
  const p = join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'output-metadata.json')
  if (!existsSync(p)) return null
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'))
    const el = Array.isArray(data.elements) ? data.elements[0] : null
    if (!el || typeof el.versionCode !== 'number') return null
    if (data.applicationId !== 'cn.jyfy.fleet') {
      fail(`output-metadata.json 的 applicationId 是 ${data.applicationId}，不是 cn.jyfy.fleet`)
    }
    return {
      versionCode: el.versionCode,
      versionName: String(el.versionName ?? ''),
      from: 'android/app/build/outputs/apk/release/output-metadata.json',
    }
  } catch {
    return null
  }
}

/** aapt2 读版本号，仅供交叉验证；aapt2 被 Gradle daemon 占用时返回 null */
async function readVersionFromAapt2(apk) {
  const aapt2 = findAapt2()
  if (!aapt2) return null
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await run(aapt2, ['dump', 'badging', apk])
    const m = /versionCode='(\d+)'\s+versionName='([^']*)'/.exec(r.stdout ?? '')
    if (r.status === 0 && m) return { versionCode: Number(m[1]), versionName: m[2] }
    if (attempt < 3) await sleep(1500)
  }
  return null
}

// ─────────────────────────────────────────────────────────── 2. 读真实版本号
const meta = readVersionFromMetadata() ?? (await readVersionFromAapt2(apkPath))
if (!meta) {
  fail(
    '读不出 APK 的版本号。两种来源都失败了：\n' +
      '  · android/app/build/outputs/apk/release/output-metadata.json 不存在\n' +
      '  · aapt2 被占用（Gradle daemon 常驻）或找不到\n' +
      '  先确认 npm run apk 出包成功，再重试',
  )
}
const versionCode = meta.versionCode
const versionName = meta.versionName
console.log(`── APK 真实版本 ${versionName}（versionCode ${versionCode}）  ← ${meta.from ?? 'aapt2'}`)
if (meta.from !== 'aapt2') {
  const cross = await readVersionFromAapt2(apkPath)
  if (cross === null) {
    console.log('   （aapt2 交叉验证跳过：被 Gradle daemon 占用，不影响发布）')
  } else if (cross.versionCode !== versionCode || cross.versionName !== versionName) {
    fail(
      `两种来源读出的版本号不一致：\n` +
        `  output-metadata.json → ${versionName}(${versionCode})\n` +
        `  aapt2                → ${cross.versionName}(${cross.versionCode})`,
    )
  } else {
    console.log('   （aapt2 交叉验证一致）')
  }
}
if (versionName !== version) {
  console.warn(`⚠ package.json 是 ${version}，APK 里是 ${versionName} —— 以 APK 为准`)
}

// ─────────────────────────────────────────────────────────── 3. 组装清单
const releasedAt = localIso()
const sha256 = createHash('sha256').update(readFileSync(apkPath)).digest('hex')
const remoteApkName = `fleet-${versionName}.apk`
const notes = notesFor(versionName)
if (notes.length === 0) {
  console.warn(`⚠ README 版本历史表里没有 ${versionName} 这一行，本次更新说明为空`)
} else {
  console.log(`── 更新说明（取自 README）共 ${notes.length} 条`)
  for (const n of notes) console.log(`     · ${n}`)
}

const manifest = {
  versionCode,
  versionName,
  url: `/apk/${remoteApkName}`,
  size,
  sha256,
  notes,
  releasedAt,
}

// ─────────────────────────────────────────────────────────── 3.5 更新历史
/**
 * 组装 apk/history.json —— App 里「检查更新」页面显示的那份日志。
 *
 * 版本与说明都取自 README（单一出处，不在别处维护第二份）。
 * **只有发布日期需要继承**：README 的表只有「版本 | 内容」两列，
 * 而「这一版是什么时候发的」只有发布这一刻才知道，所以这个文件是
 * **在 NAS 上累积**的 —— 每次发布先把远端那份拉回来、补上本次日期、再写回去。
 * 首次生成（或远端文件损坏）时历史版本没有日期，前端按「没有就不显示」处理，
 * 不会因为缺一个字段就整页报错。
 */
const HISTORY_LIMIT = 50
const prevHistoryFile = join(ROOT, '.workbuddy', 'tmp', 'apk-history-prev.json')
const prevReleases = {}
try {
  const dl = await run('scp', [
    '-F', SSH_CFG, '-o', 'BatchMode=yes',
    `${NAS_HOST}:${REMOTE_DIR}/history.json`, prevHistoryFile,
  ])
  if (dl.status === 0 && existsSync(prevHistoryFile)) {
    const prev = JSON.parse(readFileSync(prevHistoryFile, 'utf8'))
    for (const v of prev?.versions ?? []) {
      if (v?.versionName && v?.releasedAt) prevReleases[v.versionName] = v.releasedAt
    }
    console.log(`── 更新历史：继承已有 ${Object.keys(prevReleases).length} 个版本的发布日期`)
  } else {
    console.log('── 更新历史：远端尚无 history.json，本次首次生成')
  }
} catch {
  console.log('── 更新历史：远端 history.json 读不到或已损坏，按首次生成处理')
}

const historyEntries = readmeHistory()
  .map((row) => ({
    versionName: row.versionName,
    versionCode: row.versionCode,
    // 本次发布的一定用当下的时间；更早的版本沿用远端记下的
    releasedAt: row.versionName === versionName ? releasedAt : prevReleases[row.versionName],
    notes: row.notes,
  }))
  // 表是人工维护的，顺序未必严格 —— 统一按 versionCode 从新到旧排，
  // 前端的「最近一次更新」就是第一条，不依赖表的书写顺序
  .sort((a, b) => b.versionCode - a.versionCode)

if (!historyEntries.some((e) => e.versionName === versionName)) {
  console.warn(`⚠ 更新历史里没有本次版本 ${versionName}（README 表漏写？）`)
}
console.log(`── 更新历史共 ${historyEntries.length} 个版本（保留最近 ${HISTORY_LIMIT} 条）`)
for (const e of historyEntries.slice(0, 3)) {
  console.log(`     ${e.versionName}${e.releasedAt ? `  ${e.releasedAt.slice(0, 10)}` : '  （无日期）'}  ${e.notes.length} 条说明`)
}

const history = {
  generatedAt: releasedAt,
  latest: { versionCode, versionName },
  versions: historyEntries.slice(0, HISTORY_LIMIT),
}

// ─────────────────────────────────────────────────────────── 4. 准备上传
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
writeFileSync(join(TMP, 'version.json'), JSON.stringify(manifest, null, 2) + '\n')
writeFileSync(join(TMP, 'history.json'), JSON.stringify(history, null, 2) + '\n')
copyFileSync(apkPath, join(TMP, remoteApkName))
console.log(`── sha256 ${sha256.slice(0, 16)}…  远端文件名 ${remoteApkName}`)

// ─────────────────────────────────────────────────────────── 5. 上传
console.log('\n── 上传到 NAS（约 4 MB，按链路速度可能要十几秒到一分钟）')
// 先确保远端暂存目录存在。scp 不会自动创建目标目录，目录不在时会报
// "dest open ... No such file or directory"。此前一直没暴露，只是因为
// 上一次发布留下的目录还在（脚本末尾才 rm，而失败路径不会走到那里）。
const mk = await run('ssh', ['-F', SSH_CFG, '-o', 'BatchMode=yes', NAS_HOST, `mkdir -p ${REMOTE_STAGE}`])
if (mk.status !== 0) fail(`创建远端暂存目录失败 → ${describe(mk)}`)
const scp = await runWithRetry('scp', ['-F', SSH_CFG, '-o', 'BatchMode=yes', '-r', TMP + '/.', `${NAS_HOST}:${REMOTE_STAGE}`])
if (scp.status !== 0) {
  fail(`scp 上传失败 → ${describe(scp)}`)
}

// ─────────────────────────────────────────────────────────── 6. 落地 + 清理旧包
const pw = nasSudoPassword()
const pwQuoted = `'${pw.replace(/'/g, `'\\''`)}'`
const out = await runNas(`set -u
PW=${pwQuoted}
S() { echo "$PW" | sudo -S -p '' "$@"; }

REMOTE_DIR=${REMOTE_DIR}
STAGE=${REMOTE_STAGE}
APK=${remoteApkName}

echo "── 落地到 $REMOTE_DIR"
S mkdir -p "$REMOTE_DIR"
S sh -c "cp -f $STAGE/version.json $STAGE/history.json $STAGE/$APK $REMOTE_DIR/"
S chmod 644 "$REMOTE_DIR/version.json" "$REMOTE_DIR/history.json" "$REMOTE_DIR/$APK"
S chown root:root "$REMOTE_DIR/version.json" "$REMOTE_DIR/history.json" "$REMOTE_DIR/$APK"

# 固定下载地址 latest.apk —— 群里分享的那条链接永远指向它，发版只换内容。
# 用**副本**而不是符号链接：nginx 的 try_files 跟符号链接虽然没问题，但
# 「只保留最近 3 个包」的清理会删掉被指向的旧版本，符号链接就成了悬空链接
# （表现是 404，而且要等到第三次发版才出现）。4 MB 的副本没有任何代价。
echo "── 更新固定下载地址 latest.apk"
S sh -c "cp -f $REMOTE_DIR/$APK $REMOTE_DIR/latest.apk"
S chmod 644 "$REMOTE_DIR/latest.apk"
S chown root:root "$REMOTE_DIR/latest.apk"

echo "── 远端校验（体积应与本地一致）"
S sh -c "cd $REMOTE_DIR && sha256sum $APK"
S sh -c "ls -la $REMOTE_DIR"

echo "── 清理旧包（只保留最近 3 个安装包）"
S sh -c "cd $REMOTE_DIR && ls -1t fleet-*.apk 2>/dev/null | tail -n +4 | xargs -r rm -f"
S sh -c "ls -1 $REMOTE_DIR"

echo "── 宿主机侧 HTTP 自检（nginx 配置是否真的生效）"
S sh -c "curl -s -o /dev/null -w 'version.json  http=%{http_code} type=%{content_type}\\\\n' http://127.0.0.1:8000/apk/version.json"
S sh -c "curl -s -o /dev/null -w 'history.json  http=%{http_code} type=%{content_type}\\\\n' http://127.0.0.1:8000/apk/history.json"
S sh -c "curl -s -o /dev/null -w '安装包        http=%{http_code} bytes=%{size_download} type=%{content_type}\\\\n' http://127.0.0.1:8000/apk/$APK"
# 固定下载地址必须与本次安装包逐字节一致，且 http=200 —— 这条不通过说明
# 要么 nginx 少了 location = /apk/latest.apk 这条精确匹配（会落进 ^~ /apk/ 的一年缓存），
# 要么 latest.apk 没更新成功。
S sh -c "curl -s -o /dev/null -w 'latest.apk    http=%{http_code} bytes=%{size_download} type=%{content_type}\\\\n' http://127.0.0.1:8000/apk/latest.apk"
S sh -c "cmp -s $REMOTE_DIR/$APK $REMOTE_DIR/latest.apk && echo '✓ latest.apk 与 $APK 内容一致' || echo '✗ latest.apk 与 $APK 不一致'"
S sh -c "curl -s http://127.0.0.1:8000/apk/version.json | head -c 300; echo"
S sh -c "curl -s http://127.0.0.1:8000/apk/history.json | head -c 200; echo"

rm -rf "$STAGE"
`)

// ─────────────────────────────────────────────────────────── 7. 与远端逐字节核对
const remoteSha = /^([0-9a-f]{64})\s/m.exec(out)
if (!remoteSha) fail('没能从 NAS 输出里读到 sha256，无法确认上传完整性')
if (remoteSha[1] !== sha256) {
  fail(`远端 sha256 与本地不一致！\n  本地 ${sha256}\n  远端 ${remoteSha[1]}`)
}
console.log('\n✓ 远端 sha256 与本地一致')

// ─────────────────────────────────────────────────────────── 8. 公网可达性（能通最好，不通只提醒）
console.log('\n── 公网可达性自检')
const mj = await run('curl', ['-s', '--max-time', '25', `${SITE}/apk/version.json`])
if (mj.status !== 0 || !(mj.stdout ?? '').includes('versionCode')) {
  console.warn(`⚠ ${SITE}/apk/version.json 取不到。若宿主机那侧是 200，说明是公网链路/网关的问题，不影响局域网内使用。`)
} else {
  console.log('   version.json 可访问：')
  for (const line of (mj.stdout ?? '').trim().split('\n')) console.log('     ' + line)
}

const mh = await run('curl', ['-s', '--max-time', '25', `${SITE}/apk/history.json`])
if (mh.status !== 0 || !(mh.stdout ?? '').includes('"versions"')) {
  console.warn(`⚠ ${SITE}/apk/history.json 取不到 —— App 的「检查更新」页会看不到日志（功能本身仍可用）。`)
} else {
  const parsed = (() => {
    try {
      return JSON.parse(mh.stdout)
    } catch {
      return null
    }
  })()
  if (!parsed) {
    console.warn('⚠ history.json 能取到但不是合法 JSON')
  } else {
    const hit = (parsed.versions ?? []).find((v) => v.versionName === versionName)
    console.log(`   history.json 可访问：共 ${(parsed.versions ?? []).length} 个版本，本次 ${versionName} ${hit ? '✓ 已在列表内' : '✗ 不在列表内（README 表漏写？）'}`)
  }
}

// 固定下载地址（群里分享的那条）—— 只取响应头，不下载 4 MB
const ml = await run('curl', ['-sI', '--max-time', '25', `${SITE}/apk/latest.apk`])
const line = /^HTTP\/[\d.]+ (\d{3})/m.exec(ml.stdout ?? '')
const clen = /content-length:\s*(\d+)/i.exec(ml.stdout ?? '')
if (!line || line[1] !== '200') {
  console.warn(`⚠ ${SITE}/apk/latest.apk 公网取不到（${line ? `http=${line[1]}` : '无响应'}）。若宿主机那侧是 200，属公网链路问题。`)
} else if (clen && Number(clen[1]) !== size) {
  console.warn(`⚠ latest.apk 的 Content-Length 是 ${clen[1]}，本次安装包是 ${size} —— 固定地址可能还没更新到这个版本。`)
} else {
  console.log(`   latest.apk 可访问：http=200${clen ? `  ${clen[1]} 字节` : ''}（${SITE}/apk/latest.apk）`)
}

console.log(`\n✓ 发布完成：${versionName}（versionCode ${versionCode}）`)
console.log(`  清单 ${SITE}/apk/version.json`)
console.log(`  历史 ${SITE}/apk/history.json`)
console.log(`  安装包 ${SITE}/apk/${remoteApkName}`)
console.log(`  固定地址 ${SITE}/apk/latest.apk  ← 群里分享用这个，链接永不变`)
console.log('\n手机端：老版本启动时会自动发现并提示更新；「账号设置」页底部可手动检查更新并看历史日志')
