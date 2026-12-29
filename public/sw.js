/*
 * 车队管理系统 Service Worker
 *
 * 目标只有两个：
 *   1) 装到桌面后断网也能打开上次的界面（数据本身当然要联网才有）
 *   2) 绝不引入「改了数据、刷新还是旧的」这类缓存事故
 *
 * 所以策略刻意保守，宁可少缓存也不多缓存：
 *   · 导航（index.html）→ network-first：在线永远拿最新版，
 *     断网或 3 秒拿不到才回退缓存壳 —— 发新版后用户不会被旧壳卡住
 *   · /assets/（文件名带内容哈希）→ cache-first：同名即同内容，放心用缓存。
 *     这也是离线能打开的关键 —— 我们部署时会 rm -rf assets，旧 JS 在服务器上已经没了，
 *     只有缓存里有，已打开的页面和离线态才不至于白屏
 *   · /rest/ 与 /auth/ → 永远直连、永不缓存：业务数据绝不过 SW 的手，
 *     否则会出现「看到的是上次的列表」这种最恶心的 bug
 *   · 非 GET 一律直连
 */

/* v2：全新救护车 logo（1.3.0）。图标文件名不变，必须 bump 版本号让旧缓存
 * 作废、预缓存用 cache:'reload' 强制拉新 —— 否则老用户永远看到旧货车图标 */
const VERSION = 'v2'
const SHELL_CACHE = `fleet-shell-${VERSION}`
const ASSET_CACHE = `fleet-assets-${VERSION}`
/** assets 缓存上限：每发一版多 2 个左右，60 个约 20MB，到了就删最早的 */
const ASSET_CACHE_LIMIT = 60
/** 导航请求等多久就放弃网络、回退缓存壳 */
const NAV_TIMEOUT_MS = 3000

/* 名字固定的静态文件，装 SW 时一并预缓存 */
const STATIC_PRECACHE = [
  './manifest.json',
  './favicon.ico',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
]

/**
 * 预缓存。index.html 单独抓：一是它本身要进缓存当离线壳，
 * 二是要从它身上解析出带内容哈希的 assets 文件名（写死在 SW 里没意义，发一版就变）。
 *
 * 任何一个资源抓取失败都让 install 失败 —— 宁可装不上，也别留一个
 * 引用了不存在资源的壳（那样离线打开就是白屏，比不装还糟）。
 */
async function precacheShell() {
  const shell = await caches.open(SHELL_CACHE)
  const assets = await caches.open(ASSET_CACHE)

  const htmlRes = await fetch('./index.html', { cache: 'reload' })
  if (!htmlRes.ok) throw new Error(`index.html ${htmlRes.status}`)
  const html = await htmlRes.text()

  const assetUrls = new Set()
  for (const m of html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)) assetUrls.add(`./${m[1]}`)

  const requests = [
    './index.html',
    ...STATIC_PRECACHE,
    ...assetUrls,
  ].map((url) => new Request(url, { cache: 'reload' }))

  const results = await Promise.allSettled(
    requests.map((req) => (new URL(req.url).pathname.startsWith('/assets/') ? assets.add(req) : shell.add(req))),
  )
  const failed = results.filter((r) => r.status === 'rejected')
  if (failed.length > 0) throw new Error(`预缓存 ${failed.length} 个资源失败`)
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precacheShell()
      // skipWaiting：新 SW 装完立刻接管。assets 都带内容哈希，新旧互不干扰，
      // 不用等用户把所有标签页关掉
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 只留当前版本的缓存；将来改 VERSION 字符串时旧缓存会在这里清掉
      const names = await caches.keys()
      await Promise.all(
        names
          .filter((n) => n.startsWith('fleet-') && n !== SHELL_CACHE && n !== ASSET_CACHE)
          .map((n) => caches.delete(n)),
      )
      // 让已打开的页面立刻受 SW 控制（首次安装时不需要用户刷新）
      await self.clients.claim()
    })(),
  )
})

/** 网络优先 + 超时回退：导航请求用，保证在线时永远是最新版 */
async function networkFirst(request) {
  const cache = await caches.open(SHELL_CACHE)
  try {
    const res = await Promise.race([
      fetch(request),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NAV_TIMEOUT_MS)),
    ])
    // 拿到了就用它刷新离线壳（只在 200 时更新，避免把 404/500 存进缓存）
    if (res.ok) cache.put('./index.html', res.clone())
    return res
  } catch {
    const cached = await cache.match('./index.html')
    if (cached) return cached
    // 没缓存壳就只能让它失败，浏览器自己会显示离线页
    throw new Error('offline')
  }
}

/** assets 只增不减会让手机缓存越攒越大，超过上限就按插入顺序删最早的 */
async function pruneAssets() {
  const cache = await caches.open(ASSET_CACHE)
  const keys = await cache.keys()
  if (keys.length <= ASSET_CACHE_LIMIT) return
  for (const key of keys.slice(0, keys.length - ASSET_CACHE_LIMIT)) await cache.delete(key)
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  // 只管同源；跨域（理论上没有）交给浏览器
  if (url.origin !== self.location.origin) return

  // 业务接口：直连，永不缓存
  if (url.pathname.startsWith('/rest/') || url.pathname.startsWith('/auth/')) return

  // 页面导航：network-first + 超时回退缓存壳
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request))
    return
  }

  // 带内容哈希的构建产物：cache-first
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE)
        const cached = await cache.match(request)
        if (cached) return cached
        const res = await fetch(request)
        if (res.ok) {
          await cache.put(request, res.clone())
          await pruneAssets()
        }
        return res
      })(),
    )
    return
  }

  // 其余静态文件（manifest / 图标）：缓存优先，缓存没有再上网
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE)
      const cached = await cache.match(request)
      if (cached) return cached
      const res = await fetch(request)
      if (res.ok) await cache.put(request, res.clone())
      return res
    })(),
  )
})
