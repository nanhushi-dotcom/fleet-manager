var api = require('../../utils/api.js')

Page({
  data: {
    user: null,
    vehicles: [],
    loading: true,
    error: '',
  },

  onShow: function () {
    if (!api.isLoggedIn()) {
      wx.reLaunch({ url: '/pages/login/login' })
      return
    }
    this.setData({ user: api.currentUser() })
    this.load()
  },

  load: function () {
    var that = this
    this.setData({ loading: true, error: '' })
    api.select('vehicles', { order: 'created_at.desc' }).then(function (res) {
      that.setData({ loading: false })
      if (res.error) {
        that.setData({ error: res.error.message || '加载失败' })
        return
      }
      that.setData({ vehicles: res.data || [] })
    })
  },

  onPullDownRefresh: function () {
    var that = this
    api.select('vehicles', { order: 'created_at.desc' }).then(function (res) {
      wx.stopPullDownRefresh()
      if (res.error) {
        that.setData({ error: res.error.message || '加载失败' })
        return
      }
      that.setData({ error: '', vehicles: res.data || [] })
    })
  },

  onStats: function () {
    wx.navigateTo({ url: '/pages/stats/stats' })
  },

  onLogout: function () {
    var that = this
    wx.showModal({
      title: '退出登录',
      content: '确定要退出当前账号吗？',
      success: function (r) {
        if (r.confirm) {
          api.signOut()
          wx.reLaunch({ url: '/pages/login/login' })
        }
      },
    })
  },
})
