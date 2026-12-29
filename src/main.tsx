import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { isLocalBackend } from './backend'
import { AuthProvider } from './auth/AuthContext'
import { ToastProvider } from './components/ui'
import './styles.css'

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 挂载点')

createRoot(container).render(
  <StrictMode>
    <ToastProvider>
      <AuthProvider>
        <App />
      </AuthProvider>
    </ToastProvider>
  </StrictMode>,
)

/*
 * Service Worker 只在「用浏览器访问 NAS」时注册。
 *
 * 三种情况都不注册：云端跑的是 dev server（public/ 里的文件不会出现在 /sw.js 上，
 * 注册只会 404）；本地 `npm run dev` 也不注册（开发期 SW 缓存是最常见的调试陷阱）；
 * **Capacitor 打包的 APK 里也不注册** —— 那里的资源本来就在本地磁盘上，
 * 再套一层 SW 只会引入「壳缓存与 APK 版本不同步」的隐患，没有任何收益。
 *
 * 原生壳的判定直接看 Capacitor 注入的 `window.Capacitor`，
 * 不去 import @capacitor/core —— 网页版不该为一个布尔判断多背一份运行时。
 */
type CapacitorBridge = { Capacitor?: { isNativePlatform?: () => boolean } }
const inNativeShell = (window as unknown as CapacitorBridge).Capacitor?.isNativePlatform?.() === true

if (import.meta.env.PROD && isLocalBackend && !inNativeShell && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((error: unknown) => {
      // 注册失败只影响离线能力与安装体验，不影响功能本身，别把它当成致命错误
      console.warn('[pwa] Service Worker 注册失败（不影响正常使用）', error)
    })
  })
}
