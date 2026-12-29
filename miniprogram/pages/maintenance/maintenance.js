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

function fmtDate(d) { return d ? String(d).slice(0, 10) : '—' }
function money(v) { return v != null ? String(v) : '' }

// 类型对应的徽标色类
function kindCls(kind) {
  var map = { '保养': 'k-blue', '维修': 'k-orange', '年检': 'k-teal', '事故': 'k-red', '换胎': 'k-purple' }
  return map[kind] || 'k-gray'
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
    loadVehicles(function () {
      api.select('maintenance_records', { order: 'service_date.desc,id.desc' }).then(function (res) {
        that.setData({ loading: false })
        if (res.error) { that.setData({ error: res.error.message || '加载失败' }); return }
        var rows = (res.data || []).map(function (m) {
          var extra = []
          if (m.kind === '换胎') {
            if (m.tire_position) extra.push(m.tire_position)
            if (m.tire_count != null) extra.push(m.tire_count + '条')
          }
          return {
            id: m.id,
            plate: m.vehicle_id ? (vehicleMap[m.vehicle_id] || '—') : '未关联',
            kind: m.kind || '维保',
            kindCls: kindCls(m.kind),
            date: fmtDate(m.service_date),
            odometer: m.odometer_km != null ? m.odometer_km + ' km' : '',
            cost: money(m.cost),
            vendor: m.vendor || '',
            handler: m.handler || '',
            tire: extra.join(' · '),
            note: m.note || '',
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
})
