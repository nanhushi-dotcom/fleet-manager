import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'
import { useAuth } from './auth/AuthContext'
import { ForcePasswordChange } from './components/ForcePasswordChange'
import { Shell } from './components/Shell'
import { UpdateGate } from './components/UpdateGate'
import { Splash } from './components/ui'
import { AccountPage } from './pages/AccountPage'
import { AdminPage } from './pages/AdminPage'
import { AuthPage } from './pages/AuthPage'
import { DashboardPage } from './pages/DashboardPage'
import { DriversPage } from './pages/DriversPage'
import { FuelPage } from './pages/FuelPage'
import { InsurancePage } from './pages/InsurancePage'
import { MaintenancePage } from './pages/MaintenancePage'
import { StatsPage } from './pages/StatsPage'
import { VehiclesPage } from './pages/VehiclesPage'

export function App() {
  const { user, ready, mustChangePassword } = useAuth()

  // 自更新闸门：只在安卓壳里、且 NAS 上确实有新版本时才渲染内容。
  // 放在这里是为了让它凌驾于登录状态之上 —— 更新跟有没有登录无关，
  // 而且它自带 Modal 层，不参与下面的分支判断。
  const gate = <UpdateGate />

  // 启动检查（含微信授权回跳）完成前不做任何跳转判断
  if (!ready) {
    return (
      <>
        {gate}
        <Splash text="正在检查登录状态…" />
      </>
    )
  }

  // 未登录：直接渲染登录页，路由在这之后才挂载，
  // 保证回跳落点上的授权码先被交换掉，不会被守卫拆掉页面。
  if (!user) {
    return (
      <>
        {gate}
        <AuthPage />
      </>
    )
  }

  // 首次登录还没改掉管理员发的初始密码：先把人挡在改密页。
  // 服务端那边同样拦着（15 条写策略都带 NOT must_change_password()），
  // 这里是体验层 —— 让人看懂「为什么点不动」，而不是让他一个个按钮去撞墙。
  if (mustChangePassword) {
    return (
      <>
        {gate}
        <ForcePasswordChange />
      </>
    )
  }

  // 静态托管没有 history fallback，统一用 hash 路由，刷新任意页面都能命中 index.html
  return (
    <>
      {gate}
      <HashRouter>
        <Routes>
          <Route element={<Shell />}>
            <Route index element={<DashboardPage />} />
            <Route path="vehicles" element={<VehiclesPage />} />
            <Route path="insurance" element={<InsurancePage />} />
            <Route path="maintenance" element={<MaintenancePage />} />
            <Route path="fuel" element={<FuelPage />} />
            <Route path="drivers" element={<DriversPage />} />
            <Route path="stats" element={<StatsPage />} />
            <Route path="admin" element={<AdminPage />} />
            <Route path="account" element={<AccountPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </HashRouter>
    </>
  )
}
