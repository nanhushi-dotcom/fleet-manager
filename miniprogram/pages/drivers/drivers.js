var api = require('../../utils/api.js')

function fmtMonth(d) { return d ? String(d).slice(0, 7) : '—' }
function fmtDate(d) { return d ? String(d).slice(0, 10) : '—' }

// 驾驶证状态：null=长期；否则按到期日算
function licenseState(expiry) {
  if (!expiry) return { text: '长期', cls: 'st-green' }
  var today = new Date()
  var exp = new Date(expiry)
  if (isNaN(exp.getTime())) return { text: '—', cls: '' }
  var days = Math.floor((exp - today) / 86400000)
  if (days < 0) return { text: '已过期', cls: 'st-red' }
  if (days <= 90) return { text: days + '天后到期', cls: 'st-orange' }
  return { text: '有效', cls: 'st-green' }
}

Page({
  data: { user: null, rows: [], loading: true, error: '' },

  onShow: function () {
    if (!api.isLoggedIn()) { wx.reLaunch({ url: '/pages/login/login' }); return }
    this.setData({ user: api.currentUser() })
    this.load()
  },

  load: function () {
    var that = this
    this.setData({ loading: true, error: '' })
    api.select('drivers', { order: 'created_at.desc' }).then(function (res) {
      that.setData({ loading: false })
      if (res.error) { that.setData({ error: res.error.message || '加载失败' }); return }
      var rows = (res.data || []).map(function (d) {
        var st = licenseState(d.license_expiry)
        return {
          id: d.id,
          name: d.name || '—',
          licenseType: d.license_type || '',
          birthMonth: fmtMonth(d.birth_month),
          licenseExpiry: d.license_expiry ? fmtDate(d.license_expiry) : '长期',
          hireDate: fmtMonth(d.hire_date),
          note: d.note || '',
          stateText: st.text,
          stateCls: st.cls,
        }
      })
      that.setData({ rows: rows })
    })
  },

  onPullDownRefresh: function () {
    this.load()
    wx.stopPullDownRefresh()
  },
})
