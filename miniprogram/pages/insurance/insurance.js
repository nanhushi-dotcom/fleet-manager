var api = require('../../utils/api.js')

var vehicleMap = {}
var mapLoaded = false

function loadVehicles(cb) {
  if (mapLoaded) { cb(); return }
  api.select('vehicles', { columns: 'id,plate_no' }).then(function (res) {
    if (!res.error) {
      ;(res.data || []).forEach(function (v) { vehicleMap[v.id] = v.plate_no })
      mapLoaded = true
    }
    cb()
  })
}

// 由到期日推导状态：已过期 / 即将到期(30天内) / 有效
function stateOf(expiry) {
  if (!expiry) return { text: '—', cls: '' }
  var today = new Date()
  var exp = new Date(expiry)
  if (isNaN(exp.getTime())) return { text: '—', cls: '' }
  var days = Math.floor((exp - today) / 86400000)
  if (days < 0) return { text: '已过期', cls: 'st-red' }
  if (days <= 30) return { text: days + '天后到期', cls: 'st-orange' }
  return { text: '有效', cls: 'st-green' }
}

function fmtDate(d) { return d ? String(d).slice(0, 10) : '—' }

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
    loadVehicles(function () {
      api.select('insurance_policies', { order: 'expiry_date.asc' }).then(function (res) {
        that.setData({ loading: false })
        if (res.error) { that.setData({ error: res.error.message || '加载失败' }); return }
        var rows = (res.data || []).map(function (p) {
          var st = stateOf(p.expiry_date)
          return {
            id: p.id,
            plate: p.vehicle_id ? (vehicleMap[p.vehicle_id] || '—') : '未关联',
            kind: p.kind || '保险',
            insurer: p.insurer || '—',
            policyNo: p.policy_no || '',
            expiry: fmtDate(p.expiry_date),
            premium: p.premium != null ? String(p.premium) : '',
            contact: p.contact || '',
            note: p.note || '',
            stateText: st.text,
            stateCls: st.cls,
          }
        })
        that.setData({ rows: rows })
      })
    })
  },

  onPullDownRefresh: function () {
    var that = this
    mapLoaded = false
    vehicleMap = {}
    this.load()
    wx.stopPullDownRefresh()
  },

  onCall: function (e) {
    var phone = e.currentTarget.dataset.phone
    if (phone) wx.makePhoneCall({ phoneNumber: phone })
  },
})
