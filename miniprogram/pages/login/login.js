var api = require('../../utils/api.js')

Page({
  data: {
    login: '',
    password: '',
    showPassword: false,
    loading: false,
    error: '',
  },

  onLoad: function () {
    // 已登录直接进车辆列表
    if (api.isLoggedIn()) {
      wx.reLaunch({ url: '/pages/vehicles/vehicles' })
    }
  },

  onLoginInput: function (e) {
    this.setData({ login: e.detail.value })
  },

  onPasswordInput: function (e) {
    this.setData({ password: e.detail.value })
  },

  togglePassword: function () {
    this.setData({ showPassword: !this.data.showPassword })
  },

  onSubmit: function () {
    var that = this
    var login = (this.data.login || '').trim()
    var password = this.data.password || ''
    if (!login) {
      this.setData({ error: '请输入姓名或邮箱' })
      return
    }
    if (!password) {
      this.setData({ error: '请输入密码' })
      return
    }
    this.setData({ loading: true, error: '' })
    api.signIn(login, password).then(function (res) {
      that.setData({ loading: false })
      if (res.error) {
        that.setData({ error: res.error.message || '登录失败' })
        return
      }
      wx.showToast({ title: '登录成功', icon: 'success' })
      setTimeout(function () {
        wx.reLaunch({ url: '/pages/vehicles/vehicles' })
      }, 400)
    })
  },
})
