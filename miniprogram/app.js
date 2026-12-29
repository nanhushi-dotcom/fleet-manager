try {
  require('@tencent-ai/workbuddy-analytics').init({ applicationId: '__WORKBUDDY_APPLICATION_ID__' });
} catch (_) {}

var api = require('./utils/api.js')

App({
  globalData: {
    appName: '车队管理',
    api: api,
  },

  onLaunch: function () {
    // 登录态检查在各页面 onShow 里做，避免启动即跳转打断页面栈
  },
});
