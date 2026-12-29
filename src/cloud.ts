import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk'
import { publicConfig } from './publicConfig'

// 全应用唯一的云客户端实例：Auth / Database / Storage / LLM 共用。
// 登录后共享请求层会自动把当前会话挂到 Database / Storage 请求上，
// 业务代码永远不需要自己传 token 或 Authorization。
export const cloud = createWorkBuddyCloud({
  endpoint: publicConfig.endpoint,
  oauthRelayBaseUrl: publicConfig.oauthRelayBaseUrl,
  publishableKey: publicConfig.publishableKey,
})
