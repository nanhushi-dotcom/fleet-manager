var api = require('../../utils/api.js')

var vehicleMap = {}
var mapLoaded = false

function loadVehicles(cb) {
  if (mapLoaded) { cb(); return }
  api.select('vehicles', { columns: 'id,plate_no,fuel_card_no,standard_fuel' }).then(function (res) {
    if (!res.error) {
      ;(res.data || []).forEach(function (v) { vehicleMap[v.id] = v })
      mapLoaded = true
    }
    cb()
  })
}

function fmtDate(d) { return d ? String(d).slice(0, 10) : '—' }
function num(v) { return v != null ? String(v) : '' }

Page({
  data: { user: null, rows: [], loading: true, error: '', totalLiters: '', totalAmount: '' },

  onShow: function () {
    if (!api.isLoggedIn()) { wx.reLaunch({ url: '/pages/login/login' }); return }
    this.setData({ user: api.currentUser() })
    this.load()
  },

  load: function () {
    var that = this
    this.setData({ loading: true, error: '' })
    loadVehicles(function () {
      api.select('fuel_records', { order: 'fuel_date.desc,id.desc' }).then(function (res) {
        that.setData({ loading: false })
        if (res.error) { that.setData({ error: res.error.message || '加载失败' }); return }
        var totalLiters = 0, totalAmount = 0
        var rows = (res.data || []).map(function (f) {
          var veh = f.vehicle_id ? vehicleMap[f.vehicle_id] : null
          var liters = f.liters != null ? Number(f.liters) : 0
          var amount = f.amount != null ? Number(f.amount) : 0
          totalLiters += liters
          totalAmount += amount
          return {
            id: f.id,
            plate: veh ? veh.plate_no : '未关联',
            fuelType: f.fuel_type || '柴油',
            date: fmtDate(f.fuel_date),
            liters: num(f.liters),
            amount: num(f.amount),
            odometer: f.odometer_km != null ? f.odometer_km + ' km' : '',
            card: veh && veh.fuel_card_no ? veh.fuel_card_no : '',
            note: f.note || '',
          }
        })
        that.setData({
          rows: rows,
          totalLiters: totalLiters.toFixed(2),
          totalAmount: totalAmount.toFixed(2),
        })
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
