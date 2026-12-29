#!/usr/bin/env node
/**
 * 一键把前端构建产物发布到 NAS。
 *
 *   npm run build        # 先产出 dist/
 *   npm run deploy-web   # 本脚本：打包 → 上传 → 落盘 → 自检
 *   node scripts/deploy-web.mjs --build   # 顺带先跑一次构建
 *
 * ────────────────────────────────────────────────────────────────────────
 * ⚠️ 本脚本存在的**首要理由**，是为了不再重犯一个已经犯过的错：
 *
 *   发布网页时要清空 web 目录，历史做法是
 *       find "$WEB" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
 *   而 APK 安装包与版本清单就住在 $WEB/apk/ 下 —— 于是**每发一版前端，
 *   都会顺手把安装包删掉**。症状是 App「检查更新」报 404，而网页本身、
 *   文档、接口全都正常，非常难往这儿想。
 *   （真踩过：2026-10-14 00:22 那次部署删掉了整个 apk/，连带 history.json
 *     里各版本的发布日期一起没了，只能从 web.bak-* 里捞回来。）
 *
 *   nginx 配置里当时已经写了这条警告，但警告写在注释里拦不住脚本。
 *   所以现在把清理动作固化在这里：`! -name apk` 是硬编码的，
 *   并且自检里有一条**专测 /apk/version.json 必须是 200** —— 谁改坏了立刻报错。
 * ────────────────────────────────────────────────────────────────────────
 *
 * 其余几个刻意的点（都对应踩过的坑）：
 *
 * 1. **打包必须以 dist 的「内容」为根**：`tar czf x.tgz -C dist .`。
 *    写成 `-C . dist` 会把 dist 这一层目录本身打进包，解包后变成
 *    web/dist/index.html —— 首页 403，而所有文件都在、sz 也对得上。
 *
 * 2. **发布不碰 apk/，安装包由 npm run publish-apk 单独管**。两条链路各管各的，
 *    互不干扰；发网页不会影响「检查更新」，发 APK 也不会影响网页。
 *
 * 3. **落盘前先备份整个 web 目录**，命名 web.bak-<时间戳>。
 *    回滚就是一句 `mv web.bak-xxx web`，不用重新构建。
 *
 * 4. **上传后逐字节核对 sha256**。网络抖动导致半个包落地这种事，
 *    不做校验是不会自己暴露的。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, '.workbuddy', 'tmp', 'web-deploy')
const SSH_CFG = process.env.FLEET_SSH_CONFIG ?? 'C:/Users/<you>/.ssh/config'
const NAS_HOST = process.env.FLEET_NAS_HOST ?? 'nas'
const WEB_DIR = '/vol1/docker/fleet/web'
const REMOTE_STAGE = '/tmp/fleet-web-stage'
const SITE = process.env.FLEET_SITE ?? 'https://che.example.com:8888'

function fail(msg) {
  console.error(`\n✗ ${msg}`)
  process.exit(1)
}

/** NAS sudo 口令。优先环境变量，其次 .workbuddy/tmp/nas-pw（该目录已被 .gitignore 忽略）。 */
function nasSudoPassword() {
  if (process.env.FLEET_NAS_SUDO_PW) return process.env.FLEET_NAS_SUDO_PW
  const f = join(ROOT, '.workbuddy', 'tmp', 'nas-pw')
  if (existsSync(f)) {
    const v = readFileSync(f, 'utf8').trim()
    if (v) return v
  }
  fail('缺少 NAS sudo 口令。设环境变量 FLEET_NAS_SUDO_PW，或写一份 .workbuddy/tmp/nas-pw')
  return ''
}

/**
 * 异步 spawn 收输出。
 * ⚠️ 刻意不用 spawnSync —— 这台机器上它 + 管道 stdio 在 Windows 会稳定 EBUSY
 *    （与 publish-apk.mjs 里那段注释同一个原因）。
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

async function runWithRetry(cmd, args, { attempts = 4, delayMs = 1500, opts = {} } = {}) {
  let last = null
  for (let i = 1; i <= attempts; i++) {
    last = await run(cmd, args, opts)
    if (last.status === 0) return last
    const code = last.error?.code
    if (code !== 'EBUSY' && code !== 'EAGAIN') return last
    console.log(`   （${cmd} 第 ${i} 次遭遇 ${code}，重试…）`)
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs))
  }
  return last
}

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

/** 在 NAS 上执行一段脚本（走既有的 nas.sh 通道：tr -d '\r' + ssh） */
async function runNas(scriptBody) {
  const path = join(TMP, 'remote.sh')
  writeFileSync(path, scriptBody)
  const res = await run('bash', [join(ROOT, '.workbuddy', 'tmp', 'nas.sh'), path], { cwd: ROOT, stream: true })
  if (res.status !== 0) fail(`NAS 脚本执行失败（exit ${res.status}）`)
  return res.stdout
}

/** 目录的 sha256 指纹：files 顺序固定，内容 + 相对路径一起算 */
function treeFingerprint(dir) {
  const h = createHash('sha256')
  const walk = (rel) => {
    const abs = join(dir, rel)
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(childRel)
      else {
        h.update(childRel)
        h.update(readFileSync(join(dir, childRel)))
      }
    }
  }
  walk('')
  return h.digest('hex')
}

// ─────────────────────────────────────────────────── 0. 可选：先构建
if (process.argv.includes('--build')) {
  console.log('\n── 先跑一次构建（npm run build）')
  const b = await run('npm', ['run', 'build'], { cwd: ROOT, stream: true, shell: true })
  if (b.status !== 0) fail('构建失败')
}

// ─────────────────────────────────────────────────── 1. 检查产物
const distDir = join(ROOT, 'dist')
if (!existsSync(join(distDir, 'index.html'))) {
  fail('dist/index.html 不存在。先跑 npm run build（或加 --build 参数）')
}
const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8')
const jsRef = /assets\/index-[A-Za-z0-9_-]+\.js/.exec(indexHtml)?.[0]
if (!jsRef) fail('dist/index.html 里找不到构建产物 JS 引用，dist 可能不完整')
if (!existsSync(join(distDir, jsRef))) fail(`dist/index.html 引用了 ${jsRef}，但文件不在 dist 里`)
// CSS 文件名也带内容哈希，改样式就会变 —— 所以**必须从首页现读**，
// 不能像早期脚本那样把 `index-XXXX.css` 写死在自检里（换个样式就自检失败）
const cssRef = /assets\/index-[A-Za-z0-9_-]+\.css/.exec(indexHtml)?.[0]

const assetCount = readdirSync(join(distDir, 'assets')).length
if (existsSync(join(distDir, 'apk'))) {
  fail('dist/ 里出现了 apk 目录 —— 安装包不该进前端构建产物，请检查构建配置')
}
const fingerprint = treeFingerprint(distDir)
console.log(`\n── 产物 dist/  ${assetCount} 个静态资源`)
console.log(`── 首页引用   ${jsRef}${cssRef ? `  +  ${cssRef}` : ''}`)
console.log(`── 内容指纹   ${fingerprint.slice(0, 16)}…`)

// ─────────────────────────────────────────────────── 2. 打包
// ⚠️ 必须以 dist 的「内容」为根（-C dist .）。写成 -C . dist 会多一层
//    dist/ 目录，解包后是 web/dist/index.html —— 首页直接 403。
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
const tgzPath = join(TMP, 'dist.tgz')
// ⚠️ 必须传**相对路径**并在 cwd=ROOT 下执行。GNU tar 把 `C:\...` 里的 `C:` 当成远程主机
//    （tar 的 host:path 语法），会报 "Cannot connect to C: resolve failed"。
//    另外 Windows 上直接 spawn('tar') 拿到的是 Git Bash 的 GNU tar，不是 bsdtar。
const tgzRel = '.workbuddy/tmp/web-deploy/dist.tgz'
const tarRes = await run('tar', ['czf', tgzRel, '-C', 'dist', '.'], { cwd: ROOT })
if (tarRes.status !== 0) fail(`打 tar 失败 → ${describe(tarRes)}`)

// 自证：包里第一项必须是 ./ 而不是 dist/ —— 这一条就是对上面那个坑的守卫
const listRes = await run('tar', ['tzf', tgzRel], { cwd: ROOT })
const firstEntry = (listRes.stdout ?? '').split('\n')[0]?.trim()
if (!/^\.\/?$/.test(firstEntry)) {
  fail(`tar 包的根不对：第一项是 "${firstEntry}"，应当是 "./"。\n  八成是把 dist 目录本身打进去了（-C . dist），解包会多一层目录导致首页 403。`)
}
console.log(`── 已打包   dist.tgz  ${(statSync(tgzPath).size / 1024).toFixed(0)} KB（根项 ${firstEntry} ✓）`)

const pw = nasSudoPassword()
const pwQuoted = `'${pw.replace(/'/g, `'\\''`)}'`
/** CSS 那一行自检：文件名带内容哈希，所以现读现用；没有 CSS 就跳过。
 *  输出用一个显式标记 CSSCHECK，解析时不必去数空格对齐（那种写法一改格式就失配）。 */
const cssCheckLine = cssRef
  ? `curl -s -o /dev/null -w '   CSSCHECK http=%{http_code} bytes=%{size_download}\\n' "http://127.0.0.1:8000/${cssRef}"`
  : `echo "   （本次构建没有独立 CSS 文件，跳过）"`

// ─────────────────────────────────────────────────── 2.5 dry-run
/**
 * 演练模式：在 NAS 的 /tmp 里复制一份 web，跑一遍清理逻辑，确认 apk/ 真的被保住。
 * 不碰线上任何文件、不上传、不重启容器 —— 用来在真正发布前验证「apk 保护」有效。
 */
if (process.argv.includes('--dry-run')) {
  console.log('\n── DRY RUN：在 NAS 上演练「清空 web 但保留 apk」')
  const dry = await runNas(`set -u
PW=${pwQuoted}
S() { echo "$PW" | sudo -S -p '' "$@"; }

rm -rf /tmp/webtest
cp -a ${WEB_DIR} /tmp/webtest
echo "   演练前 /tmp/webtest 内容："
ls -1 /tmp/webtest | sed 's/^/     /'
echo
find /tmp/webtest -mindepth 1 -maxdepth 1 ! -name apk -exec rm -rf {} +
echo "   演练后 /tmp/webtest 内容（应当只剩 apk）："
ls -1 /tmp/webtest | sed 's/^/     /'
echo
if test -f /tmp/webtest/apk/version.json; then
  echo "   ✅ apk/version.json 保住了 —— 清理逻辑正确"
else
  echo "   ❌ apk 内容丢了 —— 清理逻辑有问题，别发布！"
fi
rm -rf /tmp/webtest
`)
  console.log('── DRY RUN 结束：未上传、未落盘、未重启容器，线上未发生任何改动')
  process.exit(0)
}

// ─────────────────────────────────────────────────── 3. 上传
console.log('\n── 上传到 NAS')
// 先确保远端暂存目录存在：scp 不会自动创建目标目录，
// 否则报 "dest open ... No such file or directory"（publish-apk.mjs 早期也栽在这）。
const mk = await run('ssh', ['-F', SSH_CFG, '-o', 'BatchMode=yes', NAS_HOST, `mkdir -p ${REMOTE_STAGE}`])
if (mk.status !== 0) fail(`创建远端暂存目录失败 → ${describe(mk)}`)
const scp = await runWithRetry('scp', ['-F', SSH_CFG, '-o', 'BatchMode=yes', tgzPath, `${NAS_HOST}:${REMOTE_STAGE}/dist.tgz`])
if (scp.status !== 0) fail(`scp 上传失败 → ${describe(scp)}`)

const localTgzSha = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')

// ─────────────────────────────────────────────────── 4. 落盘 + 自检
const out = await runNas(`set -u
PW=${pwQuoted}
S() { echo "$PW" | sudo -S -p '' "$@"; }

WEB=${WEB_DIR}
STAGE=${REMOTE_STAGE}
STAMP=$(date +%Y%m%d-%H%M)
BAK=/vol1/docker/fleet/web.bak-$STAMP

echo "── 1. 上传包校验"
echo "   期望 sha256 : ${localTgzSha}"
echo "   远端 sha256 : $(sha256sum $STAGE/dist.tgz | cut -d' ' -f1)"

echo
echo "── 2. 备份当前 web 目录（回滚用）"
# 刻意 **不备份 apk/**：安装包不随网页版本走，由 npm run publish-apk 单独维护，
# 跟着备份滚既白占 4MB，回滚时也只会把版本清单拖回旧状态。
S sh -c "rm -rf $BAK && cp -a $WEB $BAK && rm -rf $BAK/apk"
echo "   已备份到 $BAK（不含 apk）"

echo
echo "── 3. 清空 web 内容"
# ⚠️⚠️ 这里的 ! -name apk 是**必须的**，不是可选优化：
#      apk/ 下是安装包与版本清单，删了 App 就检查不了更新。
#      详见本文件顶部注释与 nginx/fleet.conf 里 /apk/ 那一段。
S find "$WEB" -mindepth 1 -maxdepth 1 ! -name apk -exec rm -rf {} +
echo "   已清空（apk/ 已保留）"

echo
echo "── 4. 解包 + 归属 + 权限"
S tar xzf $STAGE/dist.tgz -C "$WEB"
S chown -R root:root "$WEB"
S chmod -R a+rX "$WEB"

echo
echo "── 5. 重启 fleet-web"
S docker restart fleet-web >/dev/null
sleep 3
S docker ps --filter name=fleet-web --format '   {{.Names}}  {{.Status}}'

echo
echo "── 6. 宿主机自检"
curl -s -o /tmp/si.html -w '   GET /                -> HTTP %{http_code}  %{size_download}B\\n' http://127.0.0.1:8000/
JS=$(grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' /tmp/si.html | head -1)
echo "   首页引用 JS: $JS"
curl -s -o /dev/null -w '   GET 该 JS            -> HTTP %{http_code}  %{size_download}B\\n' "http://127.0.0.1:8000/$JS"
${cssCheckLine}

echo
echo "── 7. ★ APK 源必须仍在（本脚本的核心守卫）"
curl -s -o /dev/null -w '   APK  version.json    -> HTTP %{http_code}\\n' http://127.0.0.1:8000/apk/version.json
curl -s -o /dev/null -w '   APK  history.json    -> HTTP %{http_code}\\n' http://127.0.0.1:8000/apk/history.json
S ls -1 $WEB/apk/ | sed 's/^/   /'

echo
echo "── 8. API 反向代理探活"
curl -s -o /dev/null -w '   POST /auth/session   -> HTTP %{http_code}\\n' -X POST http://127.0.0.1:8000/auth/session
curl -s -o /dev/null -w '   GET  /rest/vehicles  -> HTTP %{http_code}\\n' http://127.0.0.1:8000/rest/vehicles

echo
echo "── 9. 落盘文件指纹"
S sha256sum $WEB/index.html

rm -rf $STAGE
echo
echo "回滚备份：$BAK"
`)

// ─────────────────────────────────────────────────── 5. 判定
const remoteTgzSha = /^\s*远端 sha256 : ([0-9a-f]{64})/m.exec(out)?.[1]
if (!remoteTgzSha) fail('没能从 NAS 输出里读到上传包的 sha256')
if (remoteTgzSha !== localTgzSha) {
  fail(`上传包 sha256 不一致！\n  本地 ${localTgzSha}\n  远端 ${remoteTgzSha}`)
}
console.log('\n✓ 上传包 sha256 与本地一致')

const deployedJs = /首页引用 JS: (assets\/index-[A-Za-z0-9_-]+\.js)/.exec(out)?.[1]
if (deployedJs !== jsRef) {
  fail(`线上首页引用的 JS 是 ${deployedJs}，本地构建是 ${jsRef} —— 部署没生效或部署了旧包`)
}
console.log(`✓ 线上首页引用的正是本次构建的 ${jsRef}`)

if (cssRef) {
  const deployedCss = /CSSCHECK http=(\d+)/.exec(out)?.[1]
  if (deployedCss && deployedCss !== '200') {
    fail(`线上样式文件 ${cssRef} 返回 HTTP ${deployedCss} —— 说明静态资源没落地`)
  }
  console.log(`✓ 样式文件 ${cssRef} 可访问`)
}

// 用 \s+ 而不是数空格：这几行输出是人工对齐的，靠空格数匹配一改格式就失配
const apkVersionCode = /APK\s+version\.json\s+-> HTTP (\d+)/.exec(out)?.[1]
const apkHistoryCode = /APK\s+history\.json\s+-> HTTP (\d+)/.exec(out)?.[1]
if (apkVersionCode !== '200' || apkHistoryCode !== '200') {
  fail(
    `★ APK 版本清单不可访问（version.json=${apkVersionCode} / history.json=${apkHistoryCode}）。\n` +
      '  说明 web/apk/ 被清掉了 —— App 会检查不了更新。请立刻跑 npm run publish-apk 重建。',
  )
}
console.log('✓ APK 版本清单仍在（version.json / history.json 都是 200）')

// ─────────────────────────────────────────────────── 6. 公网可达
console.log('\n── 公网可达性自检')
const mj = await run('curl', ['-s', '--max-time', '25', `${SITE}/`])
const mjCode = /assets\/index-[A-Za-z0-9_-]+\.js/.exec(mj.stdout ?? '')?.[0]
if (mj.status !== 0 || mjCode !== jsRef) {
  console.warn(`⚠ ${SITE}/ 取到的不是本次构建的 JS（${mjCode ?? '取不到'}）。宿主机那侧若正常，则是公网链路/网关问题。`)
} else {
  console.log(`   公网首页引用 ${mjCode} ✓`)
}

console.log('\n✓ 网页发布完成')
console.log(`   站点   ${SITE}/`)
console.log(`   首页JS ${jsRef}`)
console.log('\n提示：浏览器若还停在旧版本，多半是 Service Worker 缓存 —— 强制刷新（Ctrl+Shift+R）即可。')
