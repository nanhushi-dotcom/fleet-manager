import { Link, NavLink, Outlet } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { IS_APK_LAYOUT } from '../layout'
import { ROLE_HINT, ROLE_LABEL, ROLE_TONE } from '../types'

interface NavItem {
  to: string
  label: string
  icon: string
  end?: boolean
}

const NAV: NavItem[] = [
  { to: '/', label: '仪表盘', icon: '◧', end: true },
  { to: '/vehicles', label: '车辆管理', icon: '▤' },
  { to: '/insurance', label: '保险管理', icon: '⛨' },
  { to: '/maintenance', label: '保养维修', icon: '⚙' },
  // 加油记录与保养维修同属「车辆运行中的流水」，紧挨着放
  { to: '/fuel', label: '油料管理', icon: '⛽' },
  { to: '/drivers', label: '驾驶员管理', icon: '◈' },
  { to: '/stats', label: '费用统计', icon: '◫' },
]

const ADMIN_NAV: NavItem = { to: '/admin', label: '系统管理', icon: '⌘' }
const ACCOUNT_NAV: NavItem = { to: '/account', label: '账号设置', icon: '◍' }

export function Shell() {
  const { user, signOut, isAdmin, role } = useAuth()
  // 系统管理入口只在管理员会话里出现；路由本身也会二次校验
  const items = isAdmin ? [...NAV, ADMIN_NAV, ACCOUNT_NAV] : [...NAV, ACCOUNT_NAV]

  return (
    // `apk` 这个 class 只在 APK 构建里出现，安卓专属的排布规则全部挂在它下面
    <div className={`shell${IS_APK_LAYOUT ? ' apk' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <i>⛟</i>
          车队管理系统
        </div>
        <nav className="nav">
          {items.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
            >
              <span aria-hidden>{item.icon}</span>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="spacer" />
        <div className="who">
          {/* 用户名本身就是账号设置的入口（等价于左侧的「账号设置」菜单） */}
          <Link className="who-link" to="/account" title="账号设置">
            {user?.name ?? '已登录用户'}
            <span className="who-arrow" aria-hidden>
              ›
            </span>
          </Link>
          {/* 一个角色徽标顶掉原来的「管理员 + 只读账号」两个 ——
              三种角色互斥，显示两个会让人以为能同时是管理员和只读 */}
          <span className={`badge ${ROLE_TONE[role]}`} style={{ marginBottom: 8 }} title={ROLE_HINT[role]}>
            {ROLE_LABEL[role]}
          </span>
          <button className="btn ghost sm block" onClick={() => void signOut()}>
            退出登录
          </button>
        </div>
      </aside>

      <main className="main">
        <Outlet />
      </main>
    </div>
  )
}
