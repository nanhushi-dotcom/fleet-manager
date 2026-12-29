var api = require('../../utils/api.js')

Page({
  onShow: function () {
    var url = api.isLoggedIn() ? '/pages/vehicles/vehicles' : '/pages/login/login'
    wx.reLaunch({ url: url })
  },
})
