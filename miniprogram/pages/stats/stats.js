var api = require('../../utils/api.js')

Page({
  data: {
    user: null,
    loading: true,
    error: '',
    cards: [],       // 各台账总数
    statusRows: [],  // 车辆状态分布
    statusTotal: 0,
  },

  onShow: function () {
    if (!api.isLoggedIn()) { wx.reLaunch({ url: '/pages/login/login' }); return }
    this.setData({ user: api.currentUser() })
    this.load()
  },

  load: function () {
    var that = this
    this.setData({ loading: true, error: '' })

    var defs = [
      { key: 'vehicles', label: '车辆', table: 'vehicles' },
      { key: 'drivers', label: '驾驶员', table: 'drivers' },
      { key: 'insurance', label: '保单', table: 'insurance_policies' },
      { key: 'maintenance', label: '维保', table: 'maintenance_records' },
      { key: 'fuel', label: '加油', table: 'fuel_records' },
    ]

    var countJobs = defs.map(function (d) {
      return api.count(d.table).then(function (res) {
        return { label: d.label, value: res.error ? '—' : res.data }
      })
    })
    var statusJob = api.select('vehicles', { columns: 'status' })

    Promise.all([Promise.all(countJobs), statusJob]).then(function (r) {
      var cards = r[0]
      var vehRes = r[1]
      var statusRows = []
      var total = 0
      if (!vehRes.error) {
        var tally = {}
        ;(vehRes.data || []).forEach(function (v) {
          var s = v.status || '未填'
          tally[s] = (tally[s] || 0) + 1
          total++
        })
        Object.keys(tally).forEach(function (k) {
          statusRows.push({ label: k, value: tally[k] })
        })
      }
      that.setData({
        loading: false,
        cards: cards,
        statusRows: statusRows,
        statusTotal: total,
      })
    })
  },

  onPullDownRefresh: function () {
    this.load()
    wx.stopPullDownRefresh()
  },
})
