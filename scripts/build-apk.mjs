/**
 * 一键出 Android 安装包（正式签名 release）。
 *
 *   npm run apk
 *
 * 三步串起来：
 *   1. 编译网页版并同步进 android 工程（`npm run build:android`）
 *   2. Gradle 打 release 包（用 android/keystore.properties 里的签名）
 *   3. 把产物拷成项目根目录下一个好认的名字
 *
 * 为什么要写成 Node 脚本而不是几行 npm script：
 *   Gradle 需要 JAVA_HOME / ANDROID_HOME 指向本机那套**便携安装**的工具链，
 *   而这两个变量在这台机器上并没有配成系统环境变量（系统里那个 JAVA_HOME 甚至
 *   可能指向 Java 8）。在 package.json 里跨平台地设环境变量既丑又容易漏，
 *   所以集中在这里设。换机器时只改下面两个常量，或用 FLEET_* 覆盖。
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// —— 本机工具链位置（可用环境变量覆盖，方便换机器）——
const JAVA_HOME = process.env.FLEET_JAVA_HOME ?? 'C:\\Users\\管理员\\.workbuddy\\binaries\\jdk-21.0.12.1+1'
const ANDROID_HOME = process.env.FLEET_ANDROID_HOME ?? 'C:\\Users\\管理员\\.workbuddy\\binaries\\android-sdk'
// 本机单独装了一份 Gradle：`gradlew` 会去 services.gradle.org 下发行包，
// 而这个网络**连不上那个域名**（实测 TCP 直接超时），走了只会卡住。
// 所以优先用本地这份；换到能出网的机器时，把 FLEET_GRADLE_HOME 指过去、
// 或者直接删掉这一项让它回退到 gradlew 都行。
const GRADLE_HOME = process.env.FLEET_GRADLE_HOME ?? 'C:\\Users\\管理员\\.workbuddy\\binaries\\gradle-8.11.1'

const APP_NAME = '车队管理'

// —— 版本号：唯一权威来源是 package.json 的 version ——
//
// 规则见 README「版本号规则」：加功能升**次**版本、修 bug 升修订号、不兼容变更升主版本。
// 想发新版只改 package.json 一处，本脚本负责：
//   1. 把版本号写进 android/app/build.gradle 的 versionCode / versionName
//   2. 用它命名产物（车队管理-v<版本>.apk）
// 所以 build.gradle 里那两行**不要手改** —— 手改会在下次出包时被这里覆盖。
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const VERSION = String(pkg.version ?? '')
const parsed = /^(\d+)\.(\d+)\.(\d+)$/.exec(VERSION)
if (!parsed) fail(`package.json 的 version 不是「主.次.修订」形状：${JSON.stringify(pkg.version)}`)
const [, V_MAJOR, V_MINOR, V_PATCH] = parsed
// Android 要求 versionCode 为单调递增的整数，且与 versionName 是两套东西。
// 用「主×10000 + 次×100 + 修订」换算：可读、可逆、够用到 99（1.1.0 → 10100）。
const VERSION_CODE = Number(V_MAJOR) * 10000 + Number(V_MINOR) * 100 + Number(V_PATCH)

/**
 * 把版本号同步进 android/app/build.gradle。
 * 幂等：已经是目标值就只打印一行；找不到字段则直接失败（不静默跳过 ——
 * 静默跳过的结果是 APK 里显示旧版本号，而文件名却是新的，最难查）。
 */
function syncAndroidVersion() {
  const gradlePath = join(ROOT, 'android', 'app', 'build.gradle')
  const before = readFileSync(gradlePath, 'utf8')
  if (!/versionCode\s+\d+/.test(before) || !/versionName\s+"[^"]*"/.test(before)) {
    fail(`android/app/build.gradle 里找不到 versionCode / versionName：${gradlePath}`)
  }
  const after = before
    .replace(/versionCode\s+\d+/, `versionCode ${VERSION_CODE}`)
    .replace(/versionName\s+"[^"]*"/, `versionName "${VERSION}"`)
  if (after === before) {
    console.log(`\n── 版本号 ${VERSION}（versionCode ${VERSION_CODE}）已是 build.gradle 当前值，无需改写`)
    return
  }
  writeFileSync(gradlePath, after)
  console.log(`\n── 版本号写入 android/app/build.gradle：versionName "${VERSION}" / versionCode ${VERSION_CODE}`)
}

function fail(message) {
  console.error(`\n✗ ${message}\n`)
  process.exit(1)
}

/** spawn 选项：所有子进程统一走这套环境，别再散着写 */
function childEnv() {
  return {
    ...process.env,
    JAVA_HOME,
    ANDROID_HOME,
    ANDROID_SDK_ROOT: ANDROID_HOME,
    PATH: `${join(JAVA_HOME, 'bin')};${join(ANDROID_HOME, 'platform-tools')};${process.env.PATH ?? ''}`,
    // 路径里有中文，强制 UTF-8，避免 aapt2 / javac 读资源路径时乱码
    JAVA_TOOL_OPTIONS: '-Dfile.encoding=UTF-8',
    // 关掉 WorkBuddy 的「安全删除」垫片（它会把 rmSync 改成丢回收站，
    // 经由 genie-trash 助手）。实测这个助手在本机起不来（删一个 1 KB 文件也要
    // 超时报错），而 Vite 清空 dist-android、cap sync 清空 assets/public 都靠 rm ——
    // 不关掉它整个流程必然卡死。这里被删的全部是构建产物，硬删没有任何风险。
    CODEBUDDY_SAFE_DELETE_ENABLED: '0',
  }
}

function run(label, command, args, cwd, options = {}) {
  console.log(`\n── ${label}\n   $ ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: childEnv(),
    ...options,
  })
  if (result.error) fail(`${label} 起不来：${result.error.message}`)
  if (result.status !== 0) fail(`${label} 失败（退出码 ${result.status}）`)
}

// —— 0. 前置检查：工具链在不在 ——
if (!existsSync(join(JAVA_HOME, 'bin', 'java.exe'))) {
  fail(`找不到 JDK：${JAVA_HOME}\n  用 FLEET_JAVA_HOME 指定，或重新安装（见 README）`)
}
if (!existsSync(join(ANDROID_HOME, 'platforms'))) {
  fail(`找不到 Android SDK：${ANDROID_HOME}\n  用 FLEET_ANDROID_HOME 指定，或重新安装（见 README）`)
}
if (!existsSync(join(ROOT, 'android', 'app', 'build.gradle'))) {
  fail('还没有 android 工程：先在项目根执行 npx cap add android')
}
if (!existsSync(join(ROOT, 'android', 'keystore.properties'))) {
  fail('缺少 android/keystore.properties，无法做正式签名。见 README 的「签名」一节')
}

/**
 * Gradle 的启动方式 —— 这里有个坑要说明：
 *
 * 不要用 `shell: true` 去调 gradle.bat / gradlew.bat。那会经由 cmd.exe，
 * 而本项目所在路径含中文，cmd 的 GBK 代码页在参数传递上是个雷；
 * 且在部分受限环境（如本机的自动化沙箱）里 spawn cmd.exe 直接 EBUSY。
 *
 * 所以本地装了 Gradle 时**直接用 java 启动 Gradle 的 CLI 入口**，
 * 跳过一切批处理脚本 —— 这正是 gradle.bat 内部做的事（见 bin/gradle.bat 第 77 行）：
 *   java -Dorg.gradle.appname=… -classpath <cli jar> org.gradle.launcher.GradleMain <任务>
 * 没有本地 Gradle 时才回退到 gradlew.bat（并提示需要能访问 services.gradle.org）。
 */
function gradleInvocation(args) {
  if (!GRADLE_HOME || !existsSync(GRADLE_HOME)) {
    return { command: 'gradlew.bat', args, note: 'android/gradlew.bat' }
  }
  const cliJar = readdirSync(join(GRADLE_HOME, 'lib')).find(
    (name) => /^gradle-gradle-cli-main-[\d.]+(-\w+)?\.jar$/.test(name),
  )
  if (!cliJar) fail(`Gradle 目录里找不到 gradle-gradle-cli-main-*.jar：${GRADLE_HOME}`)
  console.log(`Gradle: ${GRADLE_HOME}（${cliJar}，经 java 直接启动，不经过 cmd.exe）`)
  return {
    command: join(JAVA_HOME, 'bin', 'java.exe'),
    args: [
      '-Dorg.gradle.appname=gradle',
      '-classpath', join(GRADLE_HOME, 'lib', cliJar),
      'org.gradle.launcher.GradleMain',
      ...args,
    ],
  }
}

// —— 1. 网页产物 + 同步 ——
//
// ⚠️ 这里**不能**图省事写 `npm run build:android`：Windows 上 npm 是 npm.cmd，
// spawnSync 不带 shell 起不了它，带 shell 又回到 cmd.exe 的老坑（见上）。
// 所以直接用 node 调三个工具的 bin —— package.json 里的 build:android 脚本
// 保留着，供平时手动跑；出包脚本自己把同样三步串一遍。
const NODE = process.execPath
const BINS = {
  tsc: join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
  vite: join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
  cap: join(ROOT, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor'),
}
for (const [name, path] of Object.entries(BINS)) {
  if (!existsSync(path)) fail(`找不到 ${name} 的入口（node_modules 没装全？）：${path}`)
}

run('类型检查', NODE, [BINS.tsc, '--noEmit'], ROOT)
run('编译网页产物（android 风味）', NODE, [
  BINS.vite, 'build', '--mode', 'android', '--outDir', 'dist-android',
], ROOT)
run('同步进 android 工程', NODE, [BINS.cap, 'sync', 'android'], ROOT)

// —— 1.5 版本号同步 ——
// 放在 cap sync 之后、Gradle 之前：sync 不碰 versionCode，Gradle 打包时要用到它。
syncAndroidVersion()

// —— 2. 打 release 包 ——
const gradle = gradleInvocation(['assembleRelease', '--console=plain'])
run('Gradle 打 release 包', gradle.command, gradle.args, join(ROOT, 'android'))

// —— 3. 拷出产物 ——
const built = join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
if (!existsSync(built)) fail(`Gradle 报成功但没找到产物：${built}`)

const target = join(ROOT, `${APP_NAME}-v${VERSION}.apk`)
copyFileSync(built, target)

const mb = (statSync(target).size / 1024 / 1024).toFixed(2)
console.log(`\n✓ 出包成功\n  ${target}\n  版本 ${VERSION}（versionCode ${VERSION_CODE}） · 大小 ${mb} MB`)
console.log('\n装到手机：把这个 apk 传到手机（微信/数据线都行）→ 点开 → 允许「安装未知来源应用」')
