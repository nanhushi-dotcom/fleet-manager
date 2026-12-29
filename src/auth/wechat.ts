import { cloud } from '../cloud'

type Err = { message: string } | null

// 网页端微信登录由 SDK 提供（signInWithOAuth + handleWechatWebCallback）。
// 这里只做一次收窄声明，避免不同 SDK 构建的 .d.ts 覆盖差异影响调用点。
interface WechatAuth {
  signInWithOAuth(options: {
    provider: 'wechat'
    redirectTo: string
  }): Promise<{ data: { url: string } | null; error: Err }>
  handleWechatWebCallback(): Promise<{ data: { user?: unknown } | null; error: Err }>
}

const wechatAuth = cloud.auth as unknown as WechatAuth

/** 发起微信扫码登录：SDK 不跳转，只返回授权地址 */
export async function startWechatLogin(): Promise<void> {
  const { data, error } = await wechatAuth.signInWithOAuth({
    provider: 'wechat',
    // 必须是站点根路径：静态托管没有 history fallback，子路径会直接 404，
    // 授权码在 JS 执行前就丢了。
    redirectTo: location.origin,
  })
  if (error) throw new Error(error.message)
  if (!data?.url) throw new Error('未获取到微信授权地址')
  location.assign(data.url)
}

export interface WechatCallbackResult {
  signedIn: boolean
  error: string | null
}

// 同一次页面加载只交换一次：授权码是一次性的，重复提交会命中已消费的 state。
// 这同时挡住 React 严格模式下 effect 的二次执行。
let callbackConsumed = false

/**
 * 处理微信授权回跳。必须在应用启动时无条件执行、且早于任何路由守卫：
 * 回跳落点是根路径，授权码一次性有效，守卫先跑会把页面拆掉导致 code 无法交换。
 */
export async function handleWechatCallback(): Promise<WechatCallbackResult> {
  if (callbackConsumed) return { signedIn: false, error: null }
  callbackConsumed = true

  const { data, error } = await wechatAuth.handleWechatWebCallback()
  if (error) return { signedIn: false, error: error.message }
  if (!data) {
    // URL 上没有 code：普通访问，或已登录过一次的地址栏残留
    return { signedIn: false, error: null }
  }
  // 交换成功必须清掉 ?code=&state=，否则用户刷新会用已消费的 code 重放，表现为登录失败
  history.replaceState(null, '', location.pathname)
  return { signedIn: true, error: null }
}
