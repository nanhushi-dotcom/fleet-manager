import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 平台通过 PORT 注入唯一公网端口，必须让 Vite 用它，否则探测不到服务。
const port = Number(process.env.PORT) || 5173

// 静态托管：相对 base，保证子路径下资源可解析。
// 反向代理部署时 Vite 会校验 Host，必须放开 host 与 allowedHosts，
// 否则线上访问会得到 "Blocked request. This host is not allowed."
export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
  },
  preview: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
  },
})
