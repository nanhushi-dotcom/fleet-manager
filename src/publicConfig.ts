// 云服务激活时下发的 publicConfig。
// 这四个字段是唯一可安全放到前端代码里的值：publishableKey 只标识应用、本身不带权限，
// 真正鉴权由服务端按精确 Origin 匹配完成。切勿把长生命周期密钥写进这里。
export const publicConfig = {
  resourceId: 'wbcs_nfna7ZnSVhd66UJtbX6GcF',
  endpoint: 'https://fleet-manager-99754.app.workbuddy.host',
  // signInWithOAuth 走 OAuth Relay，网页微信扫码登录依赖它；缺省会在运行时直接报错
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_vQCVb6EceAzjEwKcAPCxE3_ROekr3RiVPMMhkjfdcCQqfvXdBIk8P6i',
} as const
