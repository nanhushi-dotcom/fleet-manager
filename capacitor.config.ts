import type { CapacitorConfig } from '@capacitor/cli'

/**
 * Capacitor 配置（Android 打包）。
 *
 * 关键决策：**界面打包进 APK，数据实时走 NAS**。
 *
 *   · `webDir` 指向 `dist-android`（不是 `dist`）——
 *     NAS 网页版用的是 `dist`、`VITE_API_BASE` 为空（同源相对路径）；
 *     APK 版用的是 `dist-android`、`VITE_API_BASE=https://che.example.com:8888`。
 *     两者产物必须分开放，否则「哪次构建覆盖了哪次」迟早搞混
 *     （与「别把云风味产物发到 NAS」是同一类错误）。
 *
 *   · `androidScheme: 'https'` 是默认值，写出来是为了让下面这条**跨域前提**显式可见：
 *     WebView 的页面来源是 `https://localhost`，与 NAS 不同源，
 *     所以后端必须允许跨域。实测 NAS 上 `/auth` 与 `/rest` 都返回
 *     `Access-Control-Allow-Origin: *`（且我们只用 Authorization 头、不用 Cookie，
 *     因此 `*` 不涉及凭据限制），跨域可直接成立、无需改 nginx。
 *
 *   · 不设 `server.url`：一旦设了，WebView 就变成「永远从 NAS 拉网页」，
 *     界面不再随 APK 走 —— 那是另一种方案（见 README 的说明），当前不采用。
 */
const config: CapacitorConfig = {
  appId: 'cn.jyfy.fleet',
  appName: '车队管理',
  webDir: 'dist-android',
  android: {
    // 全程 HTTPS，不需要放行混合内容；显式关掉，避免将来被误开
    allowMixedContent: false,

    /**
     * 让 WebView 主动避开系统栏（状态栏 / 底部手势条）。
     *
     * ⚠️ Capacitor 7 这个选项的**默认值是 `disable`**（见依赖里的 CapConfig.java，
     * 官方注释写明「In Capacitor 8, this default will be changed to 'auto'」），
     * 而本项目 `targetSdkVersion = 35` —— **Android 15 起对 targetSdk 35 的应用
     * 强制 edge-to-edge**。两者叠加的结果：WebView 直接铺到屏幕最顶端，
     * 内容钻到「时间 / 信号」那一栏底下。
     *
     * 表现出来就是「新增保险」「新增驾驶员」这类**全屏弹窗**右上角的关闭按钮
     * 贴在状态栏里：既看不清楚，点它又容易触发系统的下拉通知栏手势，
     * 非常难点中。
     *
     * 为什么用 `auto` 而不是 `force`：`auto` 只在 Android 15+ 生效（Capacitor
     * 会顺带检查 `windowOptOutEdgeToEdgeEnforcement`）；而 `force` 在 Android 14
     * 及以下也会无条件加 margin，可那些版本本来就没有 edge-to-edge，
     * 会平白多出一段空白。`auto` 恰好只修有问题的地方，低版本行为零变化。
     */
    adjustMarginsForEdgeToEdge: 'auto',
  },
  server: {
    androidScheme: 'https',
  },
}

export default config
