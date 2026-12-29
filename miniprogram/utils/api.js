/**
 * 车队系统小程序 API 客户端（原生 wx.request）。
 *
 * 对应网页版 src/api/restClient.ts + src/auth/localAuth.ts：
 *   - 会话存 wx.setStorageSync（网页版是 localStorage）
 *   - 访问令牌过期前 60 秒静默续期；刷新令牌用一次即轮换，并发共享同一次续期
 *   - /auth 走认证服务，/rest 走 PostgREST，均由服务端 nginx 反代到同一域名
 *
 * 注意：小程序前端绝不存 AppSecret。登录用账密调 /auth/signin，
 * 微信一键登录（code 换 openid）将来若要做，AppSecret 只能放服务端。
 */

var API_BASE = 'https://fleet.example.com'
var AUTH_BASE = API_BASE + '/auth'
var REST_BASE = API_BASE + '/rest'
var STORAGE_KEY = 'fleet.session.v2'
var REFRESH_MARGIN_MS = 60 * 1000

// ---------------------------------------------------------------------------
// 会话存取（同步 storage）
// ---------------------------------------------------------------------------

function readSession() {
  try {
    var raw = wx.getStorageSync(STORAGE_KEY)
    if (!raw) return null
    var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!parsed || !parsed.access_token || !parsed.refresh_token || !parsed.user) return null
    return parsed
  } catch (e) {
    return null
  }
}

var current = readSession()

function writeSession(session) {
  current = session
  try {
    if (session) wx.setStorageSync(STORAGE_KEY, JSON.stringify(session))
    else wx.removeStorageSync(STORAGE_KEY)
  } catch (e) {
    // 存不进去只影响下次打开是否免登录，不阻断本次会话
  }
}

// ---------------------------------------------------------------------------
// 底层 HTTP（Promise 化 wx.request）
// ---------------------------------------------------------------------------

function httpRequest(url, method, header, body) {
  return new Promise(function (resolve) {
    wx.request({
      url: url,
      method: method || 'GET',
      header: header || {},
      data: body,
      timeout: 20000,
      success: function (res) {
        resolve({ status: res.statusCode, data: res.data, header: res.header })
      },
      fail: function (err) {
        var e = err || {}
        var msg = e.errMsg || '网络请求失败'
        if (e.errno !== undefined) msg = 'errno=' + e.errno + ' ' + msg
        resolve({ status: 0, data: null, error: msg })
      },
    })
  })
}

function parseText(text) {
  if (text === null || text === undefined || text === '') return null
  if (typeof text === 'object') return text
  try {
    return JSON.parse(text)
  } catch (e) {
    return null
  }
}

// ---------------------------------------------------------------------------
// 认证
// ---------------------------------------------------------------------------

/**
 * 登录：姓名或邮箱 + 密码。返回 { data: session, error: { message, code } }
 */
function signIn(login, password) {
  return httpRequest(AUTH_BASE + '/signin', 'POST', { 'content-type': 'application/json' }, {
    login: login,
    password: password,
  }).then(function (res) {
    if (res.status >= 200 && res.status < 300 && res.data) {
      var session = typeof res.data === 'string' ? parseText(res.data) : res.data
      writeSession(session)
      return { data: session, error: null }
    }
    var detail = typeof res.data === 'object' && res.data ? res.data : {}
    return {
      data: null,
      error: {
        message: detail.message || (res.error ? ('无法连接：' + res.error) : '登录失败（HTTP ' + res.status + '）'),
        code: detail.code || String(res.status),
      },
    }
  })
}

function signOut() {
  var session = current
  writeSession(null)
  if (session && session.refresh_token) {
    httpRequest(AUTH_BASE + '/signout', 'POST', {
      'content-type': 'application/json',
      authorization: 'Bearer ' + session.access_token,
    }, { refresh_token: session.refresh_token })
  }
}

// 续期并发共享：多个请求同时触发时只发一次 /session
var refreshing = null

function refreshSession() {
  if (refreshing) return refreshing
  refreshing = (function () {
    var session = current
    if (!session) return Promise.resolve(null)
    return httpRequest(AUTH_BASE + '/session', 'POST', { 'content-type': 'application/json' }, {
      refresh_token: session.refresh_token,
    }).then(function (res) {
      if (res.status >= 200 && res.status < 300 && res.data) {
        var next = typeof res.data === 'string' ? parseText(res.data) : res.data
        writeSession(next)
        return next
      }
      // 刷新令牌作废（过期/被轮换/被登出）→ 清会话，UI 回登录页
      writeSession(null)
      return null
    }).catch(function () {
      return null
    })
  })().then(function (v) {
    refreshing = null
    return v
  })
  return refreshing
}

/** 数据请求前拿令牌：没有→null（降级 anon）；快过期→静默续期 */
function ensureFreshToken() {
  var session = current
  if (!session) return Promise.resolve(null)
  var expire = Date.parse(session.expires_at)
  if (!isNaN(expire) && expire - Date.now() > REFRESH_MARGIN_MS) {
    return Promise.resolve(session.access_token)
  }
  return refreshSession().then(function (next) {
    return next ? next.access_token : null
  })
}

// ---------------------------------------------------------------------------
// 数据层（PostgREST）：够最小闭环用的 select / insert
// ---------------------------------------------------------------------------

/**
 * 查询表。opts: { columns, order: 'created_at.desc', limit }
 * 返回 { data: rows[], error: { message, code } }
 */
function select(table, opts) {
  opts = opts || {}
  return ensureFreshToken().then(function (token) {
    var params = []
    if (opts.columns) params.push('select=' + encodeURIComponent(opts.columns))
    if (opts.order) params.push('order=' + encodeURIComponent(opts.order))
    if (opts.limit) params.push('limit=' + encodeURIComponent(String(opts.limit)))
    var url = REST_BASE + '/' + table + (params.length ? '?' + params.join('&') : '')
    var header = {}
    if (token) header.authorization = 'Bearer ' + token
    return httpRequest(url, 'GET', header)
  }).then(function (res) {
    if (res.status >= 200 && res.status < 300) {
      var data = parseText(res.data)
      return { data: Array.isArray(data) ? data : [], error: null }
    }
    var detail = typeof res.data === 'object' && res.data ? res.data : {}
    return {
      data: null,
      error: {
        message: detail.message || (res.error ? ('无法连接数据服务：' + res.error) : '请求失败（HTTP ' + res.status + '）'),
        code: detail.code || String(res.status),
      },
    }
  })
}

/**
 * 统计表行数。用 PostgREST 的 Prefer: count=exact + limit=0，只取 Content-Range。
 * 返回 { data: number|null, error }
 */
function count(table) {
  return ensureFreshToken().then(function (token) {
    var header = { Prefer: 'count=exact' }
    if (token) header.authorization = 'Bearer ' + token
    return httpRequest(REST_BASE + '/' + table + '?select=id&limit=0', 'GET', header)
  }).then(function (res) {
    if (res.status >= 200 && res.status < 300) {
      var cr = res.header && (res.header['content-range'] || res.header['Content-Range'])
      if (cr && cr.indexOf('/') >= 0) {
        var total = parseInt(cr.split('/')[1], 10)
        return { data: isNaN(total) ? null : total, error: null }
      }
      return { data: null, error: { message: '服务端未返回总数', code: 'NO_RANGE' } }
    }
    var detail = typeof res.data === 'object' && res.data ? res.data : {}
    return { data: null, error: { message: detail.message || '统计失败（HTTP ' + res.status + '）', code: String(res.status) } }
  })
}

module.exports = {
  API_BASE: API_BASE,
  signIn: signIn,
  signOut: signOut,
  ensureFreshToken: ensureFreshToken,
  refreshSession: refreshSession,
  getSession: function () { return current },
  isLoggedIn: function () { return !!current },
  currentUser: function () { return current ? current.user : null },
  select: select,
  count: count,
}
