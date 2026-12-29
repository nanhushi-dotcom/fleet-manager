/**
 * 后端选择与接口前缀。
 *
 * 同一份源码要同时服务两个部署目标，而且它们跑的是**同一棵树**：
 *
 *   云端  fleet-manager-99754.app.workbuddy.host  —— Vite dev server 直接跑 src/ 源码
 *   NAS   fn.example.com / 192.168.1.100:8000      —— `npm run build` 出 dist/，nginx 静态托管
 *
 * 所以判定依据用 Vite 的 PROD 标志，**不是域名**：
 *
 *   开发服务器（云端在跑）  → PROD 为 false → cloud
 *   `npm run build`（NAS）  → PROD 为 true  → local
 *
 * 这样「改前端不会弄坏云上应用」是**编译期就确定的事实**，
 * 不依赖任何运行时探测，也不需要往 vite.config.ts 里加 define
 * （加 define 反而会让 dev server 重启一次，且万一忘了加就是 ReferenceError）。
 *
 * 需要交叉验证时用环境变量覆盖：
 *   VITE_FLEET_BACKEND=cloud npm run build      # 本地构一份仍连云端的产物
 *   VITE_FLEET_BACKEND=local npm run dev        # 本地起 dev server 连 NAS 调样式
 */

const override = import.meta.env.VITE_FLEET_BACKEND

export const BACKEND: 'local' | 'cloud' =
  override === 'local' || override === 'cloud' ? override : import.meta.env.PROD ? 'local' : 'cloud'

/** true = 走 NAS 上的 fleet-auth + PostgREST；false = 走 WorkBuddy 云服务 */
export const isLocalBackend = BACKEND === 'local'

/**
 * 接口前缀，默认空串 = 同源相对路径。
 *
 * 本地后端下 nginx 把 /auth 转给 fleet-auth、/rest 转给 fleet-api，
 * 所以前端不需要知道任何主机名 —— 换域名、上 HTTPS、加子路径都不用改代码。
 * 只有一个场景要覆盖它：用 `npm run dev` 直接连 NAS 调样式（跨源，靠两个服务各自的 CORS）。
 */
export const API_BASE = import.meta.env.VITE_API_BASE ?? ''

/** 本地后端下后端的展示名，只用于文案，避免所有地方各写一遍三元表达式 */
export const BACKEND_LABEL = isLocalBackend ? '本地服务器' : '云端'
