/**
 * fleet-auth —— 车队管理系统的自建认证服务。
 *
 * 它做两件事：
 *   1. 把「姓名 + 密码」换成一张 PostgREST 认得的 JWT；
 *   2. 代管理员完成账号管理（建号 / 改角色 / 停用 / 重置密码 / 改名）——
 *      这几件事平台侧的云服务做不到（不能替别人建账号、不能改他人密码、
 *      不能禁用删除），在自建库里就是几行 SQL。
 * 业务数据的读写全部走 PostgREST + RLS，本服务不碰任何业务表
 * （审计日志除外：登录成功 / 失败这类事件只有这里看得到）。
 *
 * 四条设计约束（都是被前面的实测逼出来的）：
 *
 * 1. **必须用 authenticator 角色连库**。它是 NOINHERIT 的，默认什么权限都没有；
 *    需要动自建表时在事务里 `SET LOCAL ROLE service_role`（service_role 有 BYPASSRLS + 全表权限）。
 *    这样即使本服务被攻破，也没有「顺手读业务表」的便利路径。
 *
 * 2. **JWT 的签名密钥必须按原始字符串字节取**（Buffer.from(secret, 'utf8')）。
 *    实测 PostgREST 的 PGRST_JWT_SECRET 就是按原始字节用的，不做 base64 自动解码；
 *    两边字节不一致的表现是「登录成功但每个接口都 401 PGRST301」。
 *
 * 3. **JWT 的 sub 必须是字符串形式的数字 id**。所有业务表的 owner_id 都是 text
 *    且默认值就是 auth.uid()；写成数字会让 RLS 全部失配（表现为「看不到自己刚存的数据」）。
 *
 * 4. **权限判定的真源是 app_members.role**（2026-10-13 起）。
 *    数据库里的 is_admin() / is_viewer() 也是查这张表，两边必须保持同一口径；
 *    app_admins / app_viewers 两张旧表保留但不再是判定依据。
 *
 * 密码哈希用 Node 内置的 crypto.scrypt —— 这不是偏好问题：库是 postgres:16-alpine，
 * plpgsql 之外一个扩展都没有，没有 pgcrypto 可用，哈希只能在应用侧做。
 * 整个服务的外部依赖只有 pg 一个。
 */

import crypto from 'node:crypto'
import http from 'node:http'
import { promisify } from 'node:util'
import pg from 'pg'

const {
  DATABASE_URL,
  JWT_SECRET,
  PORT = '3000',
  ACCESS_TTL = '1h',
  REFRESH_TTL = '90d',
  LOGIN_MAX_FAILS = '10',
  LOGIN_LOCK_MINUTES = '15',
  INITIAL_PASSWORD,
} = process.env

if (!DATABASE_URL) {
  console.error('[fleet-auth] 缺少环境变量 DATABASE_URL，无法启动')
  process.exit(1)
}
if (!JWT_SECRET) {
  console.error('[fleet-auth] 缺少环境变量 JWT_SECRET，无法启动')
  process.exit(1)
}
if (!INITIAL_PASSWORD) {
  console.error('[fleet-auth] 缺少环境变量 INITIAL_PASSWORD，无法启动（请部署时显式设置建号初始密码）')
  process.exit(1)
}

/** ⚠️ 原始字节，不是 base64 解码后的字节。见文件头第 2 条。 */
const JWT_KEY = Buffer.from(JWT_SECRET, 'utf8')

/** 新增账号的初始密码。首次登录会被强制改掉，所以它只用来「把账号交到本人手里」。 */
const DEFAULT_INITIAL_PASSWORD = INITIAL_PASSWORD

/** 支持 "7d" / "12h" / "30m" / "3600" 四种写法；认不出来就用兜底值 */
function parseTtl(value, fallbackSeconds) {
  const matched = /^(\d+)\s*([smhd])?$/i.exec(String(value ?? '').trim())
  if (!matched) return fallbackSeconds
  const unit = (matched[2] || 's').toLowerCase()
  return Number(matched[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[unit]
}

const ACCESS_TTL_SEC = parseTtl(ACCESS_TTL, 12 * 3600)
const REFRESH_TTL_SEC = parseTtl(REFRESH_TTL, 90 * 86400)
const MAX_FAILS = Number(LOGIN_MAX_FAILS) || 10
const LOCK_MINUTES = Number(LOGIN_LOCK_MINUTES) || 15
/**
 * IP 维度总量桶的上限（见 `ipKeyOf`）。默认取单键上限的 5 倍：
 * 单位 NAT 出口下偶尔错几次不该把全员锁住，但「换着姓名无限刷」必须被挡住。
 * 可用环境变量 `LOGIN_MAX_FAILS_PER_IP` 调整。
 */
const MAX_FAILS_PER_IP = Number(process.env.LOGIN_MAX_FAILS_PER_IP) || MAX_FAILS * 5

/**
 * 刷新令牌「复用检测」的宽限窗口（毫秒）。
 *
 * 轮换后旧令牌会立刻作废（`rotated_at` 被写上时间）。此后若**同一个旧令牌**
 * 又被拿来换令牌，只有两种可能：令牌被复制走了，或者客户端并发续期
 * （两个标签页同时刷新）。宽限窗口内按并发处理（仍然拒绝，但不吊销全部会话）；
 * 超过窗口就判定为失窃，作废该用户全部 refresh token 并写审计。
 */
const REFRESH_REUSE_GRACE_MS = 60_000

/** 三种角色。与数据库的 app_members_role_check 是同一份口径。 */
const ROLES = new Set(['admin', 'editor', 'viewer'])

/**
 * 角色 → 中文。**只用于审计摘要**（写进 audit_logs.summary 的文本）。
 *
 * 为什么不在摘要里直接写英文 token：审计日志是给管理员看的，
 * 「角色：admin → editor」这种半截英文夹在中文句子里很难扫读。
 * 数据库与 API 里存的仍然是英文 token —— 这里换的只是**给人看的文案**。
 */
const ROLE_LABEL = { admin: '管理员', editor: '录入员', viewer: '只读' }
const roleLabel = (role) => ROLE_LABEL[role] ?? role

// ---------------------------------------------------------------------------
// 数据库
// ---------------------------------------------------------------------------

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 8_000,
  // 卡死的语句不能把连接池吃干：单条查询 10s、事务空转 15s 就掐掉
  options: '-c statement_timeout=10000 -c idle_in_transaction_session_timeout=15000',
})

pool.on('error', (error) => {
  // 空闲连接被服务端掐断是正常的，把日志留下即可，不要让进程挂掉
  console.error('[fleet-auth] 连接池空闲连接出错：', error.message)
})

/**
 * 以 service_role 跑一段逻辑（自动事务）。
 *
 * `SET LOCAL` 的作用域是事务，提交/回滚后角色自动还原，
 * 所以连接归还到池里时不会带着提权状态 —— 这一点很关键。
 */
async function withServiceRole(run) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL ROLE service_role')
    const result = await run(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* 回滚失败也没别的办法，抛原始错误更有价值 */
    }
    throw error
  } finally {
    client.release()
  }
}

/**
 * 读一个账号的完整信息（含角色）。
 *
 * role 来自 app_members；还没登记过（刚注册、还没登录过）就是 editor ——
 * 与数据库里 is_admin() / is_viewer() 的判定口径一致。
 *
 * ⚠️ password_hash 也一起取回来（改密要验旧密码），但 publicUser() 是显式字段清单，
 *    永远不会把它发出去。
 */
async function loadAccount(client, userId) {
  const { rows } = await client.query(
    `SELECT u.id, u.email, u.name, u.display_name, u.active, u.must_change_password,
            u.password_hash,
            COALESCE(m.role, 'editor') AS role,
            m.driver_id, m.last_seen_at
       FROM public.app_users u
       LEFT JOIN public.app_members m ON m.user_id = u.id::text
      WHERE u.id = $1`,
    [userId],
  )
  return rows[0] ?? null
}

// ---------------------------------------------------------------------------
// 密码
// ---------------------------------------------------------------------------

const ScryptParams = { N: 16_384, r: 8, p: 1, keylen: 64 }
const SCRYPT_MAXMEM = 128 * 1024 * 1024
const scryptAsync = promisify(crypto.scrypt)

/** 存成自描述格式，将来调参数也能验老哈希：scrypt$N$r$p$saltB64$hashB64 */
async function hashPassword(plain) {
  const salt = crypto.randomBytes(16)
  const key = await scryptAsync(plain, salt, ScryptParams.keylen, {
    N: ScryptParams.N,
    r: ScryptParams.r,
    p: ScryptParams.p,
    maxmem: SCRYPT_MAXMEM,
  })
  return [
    'scrypt',
    ScryptParams.N,
    ScryptParams.r,
    ScryptParams.p,
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$')
}

async function verifyPassword(plain, stored) {
  if (typeof stored !== 'string') return false
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, rawN, rawR, rawP, rawSalt, rawHash] = parts
  const expected = Buffer.from(rawHash, 'base64')
  if (!expected.length) return false
  const key = await scryptAsync(plain, Buffer.from(rawSalt, 'base64'), expected.length, {
    N: Number(rawN),
    r: Number(rawR),
    p: Number(rawP),
    maxmem: SCRYPT_MAXMEM,
  })
  return key.length === expected.length && crypto.timingSafeEqual(key, expected)
}

/**
 * 账号不存在时拿它去跑一次等价的哈希。
 * 否则「立刻返回」与「算完再返回」的耗时差就是一个账号枚举器。
 */
const DUMMY_HASH = await hashPassword(crypto.randomBytes(24).toString('hex'))

// ---------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------

const base64url = (value) => Buffer.from(value).toString('base64url')

function signAccessToken(user) {
  const now = Math.floor(Date.now() / 1000)
  const payload = {
    // PostgREST 靠 role 决定扮演哪个数据库角色
    role: 'authenticated',
    // ⚠️ 字符串！见文件头第 3 条
    sub: String(user.id),
    email: user.email ?? null,
    iat: now,
    exp: now + ACCESS_TTL_SEC,
  }
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(JSON.stringify(payload))
  const signature = crypto.createHmac('sha256', JWT_KEY).update(`${header}.${body}`).digest()
  return {
    token: `${header}.${body}.${base64url(signature)}`,
    expiresAt: new Date((now + ACCESS_TTL_SEC) * 1000).toISOString(),
  }
}

function verifyAccessToken(token) {
  if (typeof token !== 'string' || !token) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null

  const expected = crypto.createHmac('sha256', JWT_KEY).update(`${parts[0]}.${parts[1]}`).digest()
  let given
  try {
    given = Buffer.from(parts[2], 'base64url')
  } catch {
    return null
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null

  let payload
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object' || !payload.sub) return null
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null
  return payload
}

// ---------------------------------------------------------------------------
// 刷新令牌与失败限流
// ---------------------------------------------------------------------------

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')

/** 库里只存哈希：即使 app_refresh_tokens 泄露，也换不出可用的令牌 */
const newRefreshToken = () => crypto.randomBytes(32).toString('base64url')

/**
 * 发给前端的用户对象，字段名与 src/auth/identity.ts 的 UserLike 对齐。
 *
 * ⚠️ email 是**系统自动生成的内部邮箱**（u00001@fleet.local），用户看不到也用不到；
 *    带上它只是为了让 frontend 的 touch_member() 有值可写，界面上不展示。
 *    display_name 才是给人看的那个名字，前端把它映射成 user.name。
 */
const publicUser = (row) => ({
  id: String(row.id),
  name: row.display_name ?? row.name ?? null,
  email: row.email ?? null,
  phone: null,
  role: ROLES.has(row.role) ? row.role : 'editor',
  must_change_password: row.must_change_password === true,
})

async function issueSession(client, user) {
  const { token, expiresAt } = signAccessToken(user)
  const refreshToken = newRefreshToken()
  await client.query(
    `INSERT INTO public.app_refresh_tokens (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3::int))`,
    [sha256(refreshToken), user.id, REFRESH_TTL_SEC],
  )
  // 顺手清掉过期行，省得这张表无限长下去
  await client.query('DELETE FROM public.app_refresh_tokens WHERE expires_at < now()')
  return {
    user: publicUser(user),
    access_token: token,
    refresh_token: refreshToken,
    expires_at: expiresAt,
  }
}

/**
 * 限流键：IP + 登录标识。
 *
 * ⚠️ 2026-10-13 改动。原来只按 IP —— 改姓名登录后，同一个单位 NAT 出口 IP 相同，
 *    一个人连输 10 次会把全单位锁 15 分钟。加上登录标识后互不牵连。
 *    代价：换着名字猜密码可以绕开单键限流，但这是内网系统，误锁全员的代价更大。
 */
function loginKeyOf(ip, loginId) {
  return `${ip}|${String(loginId ?? '').trim().slice(0, 60)}`.slice(0, 160)
}

/**
 * **IP 维度的总量桶**（键形如 `ip:1.2.3.4`）。
 *
 * `loginKeyOf` 按「IP + 登录标识」分开计数，好处是不会一个人锁住全单位，
 * 代价是**换个姓名就能重新数 10 次** —— 猜密码的人可以一直换名字刷。
 * 这个桶按 IP 汇总（上限比单键宽得多），把「一个出口无限刷」这条路堵上。
 */
function ipKeyOf(ip) {
  return `ip:${ip}`.slice(0, 160)
}

async function readLockState(key) {
  const { rows } = await withServiceRole((client) =>
    client.query('SELECT fail_count, locked_until FROM public.app_login_attempts WHERE login_key = $1', [
      key,
    ]),
  )
  return rows[0] ?? null
}

/**
 * 记一次失败。
 *
 * ⚠️ 上次的锁定**已经过期**时必须把计数**从 1 重新数**（而不是继续累加）——
 *    否则 `fail_count` 冲到 10 以后永不清零：锁定到期、用户又输错**一次**，
 *    计数立刻 ≥ 10 再次锁 15 分钟 ⇒ 正常用户会被反复锁死，只能干等或找管理员。
 *
 * @param key        限流键（`IP|登录名` 或 `ip:IP`）
 * @param maxFails   达到几次触发锁定
 * @param lockMinutes 锁多久
 */
async function registerFailure(key, maxFails = MAX_FAILS, lockMinutes = LOCK_MINUTES) {
  await withServiceRole((client) =>
    client.query(
      // 用别名 a 指代「已有那行」；不写别名就只能写全限定名，可读性差也更容易写错。
      // ⚠️ 「新计数」这个表达式写了两遍：PostgreSQL 的 SET 不能引用同一语句里刚算出的列值。
      `INSERT INTO public.app_login_attempts AS a (login_key, fail_count, locked_until, updated_at)
       VALUES ($1, 1, NULL, now())
       ON CONFLICT (login_key) DO UPDATE
         SET fail_count = CASE
               WHEN a.locked_until IS NOT NULL AND a.locked_until <= now() THEN 1
               ELSE a.fail_count + 1
             END,
             locked_until = CASE
               WHEN (CASE WHEN a.locked_until IS NOT NULL AND a.locked_until <= now()
                          THEN 1 ELSE a.fail_count + 1 END) >= $2
                 THEN now() + make_interval(mins => $3::int)
               ELSE a.locked_until
             END,
             updated_at = now()`,
      [key, maxFails, lockMinutes],
    ),
  )
}

const clearFailures = (key) =>
  withServiceRole((client) => client.query('DELETE FROM public.app_login_attempts WHERE login_key = $1', [key]))

// ---------------------------------------------------------------------------
// 审计日志
// ---------------------------------------------------------------------------

/**
 * 往 audit_logs 写一条。**必须在 withServiceRole 的事务里调用**（表上 authenticated
 * 只有 SELECT 权限，写入只允许 service_role 与 DEFINER 触发器）。
 *
 * 业务表的增删改不在这里记 —— 那些由数据库触发器负责，因为「前端漏调用 / 接口被绕过 /
 * 批量导入 / 直接改库」这几种情况应用层日志全都记不到。这里只记应用层才看得见的事件：
 * 登录、登出、改密、建号、改角色、停用。
 */
async function writeAudit(client, entry) {
  await client.query(
    `INSERT INTO public.audit_logs
       (actor_id, actor_name, action, table_name, record_id, summary, changes, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      entry.actorId != null ? String(entry.actorId) : null,
      entry.actorName ?? null,
      entry.action,
      entry.tableName ?? null,
      entry.recordId ?? null,
      entry.summary ?? null,
      entry.changes ?? null,
      entry.ip ?? null,
    ],
  )
}

/**
 * 独立事务的审计写入。
 * ⚠️ 审计写失败绝不能把登录本身搞挂（比如迁移还没跑），所以只记日志不抛错。
 */
async function safeAudit(entry) {
  try {
    await withServiceRole((client) => writeAudit(client, entry))
  } catch (error) {
    console.error('[fleet-auth] 审计写入失败：', error.message)
  }
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}
const badRequest = (code, message) => new HttpError(400, code, message)

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/

function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase()
  if (email.length < 6 || email.length > 254 || !EMAIL_RE.test(email)) {
    throw badRequest('invalid_email', '请输入完整的邮箱地址')
  }
  return email
}

/**
 * 登录标识：中文姓名 或 邮箱。
 *
 * ⚠️ 这里刻意**不做**邮箱格式校验 —— 姓名当然不是邮箱。
 *    代价是「邮箱打错了」不再有专门的提示文案，但那本来也不该靠格式猜。
 */
function normalizeLogin(value) {
  const login = String(value ?? '').trim()
  if (!login) throw badRequest('invalid_request', '请输入姓名')
  if (login.length > 254) throw badRequest('invalid_request', '姓名或邮箱过长')
  return login
}

/** 与前端 AuthPage 的「密码至少 6 位」保持一致 */
function checkPassword(value) {
  const password = String(value ?? '')
  if (password.length < 6) throw badRequest('weak_password', '密码至少 6 位')
  if (password.length > 200) throw badRequest('weak_password', '密码最多 200 位')
  return password
}

function normalizeRole(value) {
  const role = String(value ?? 'editor').trim()
  if (!ROLES.has(role)) throw badRequest('invalid_role', '角色只能是 admin / editor / viewer')
  return role
}

/** 姓名：非空、不超过 40 字（与库里的 app_users_display_name_check 同一口径） */
function normalizeDisplayName(value) {
  const name = String(value ?? '').trim()
  if (!name) throw badRequest('invalid_name', '请输入姓名')
  if (name.length > 40) throw badRequest('invalid_name', '姓名最多 40 个字')
  return name
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw badRequest('invalid_request', '请求体过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw badRequest('invalid_request', '请求体不是合法 JSON')
  }
}

/**
 * 取客户端真实 IP。
 *
 * ⚠️ **必须优先读 `x-real-ip`，绝不能取 `x-forwarded-for` 的第一段**。
 *    nginx 用的是 `$proxy_add_x_forwarded_for`（= 客户端自带的值 + 真实 IP），
 *    所以 XFF 的**第一段正好是客户端能随便填**的那一段。取它会同时毁掉两件事：
 *      1. **登录限流**：攻击者每次请求带一个随机的 XFF，限流键每次都变
 *         ⇒ `app_login_attempts` 永不累加，「10 次锁 15 分钟」形同虚设；
 *      2. **审计溯源**：写进 audit_logs.ip 的是伪造值，出事时查不到人。
 *    nginx 的 fleet.conf 已下发 `X-Real-IP $remote_addr`（由 nginx 自己填，客户端改不了）。
 *
 * 兜底顺序：x-real-ip → XFF 的**最后一段**（最靠近我们的那一跳，由自家反代写入）
 * → socket 地址（直连场景）。直连时 XFF 可伪造，所以它排在最后。
 */
function clientIp(req) {
  const real = String(req.headers['x-real-ip'] ?? '').trim()
  if (real) return real.replace(/^::ffff:/, '').slice(0, 64)

  const chain = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  const forwarded = chain.length ? chain[chain.length - 1] : ''
  const raw = forwarded || req.socket?.remoteAddress || 'unknown'
  return raw.replace(/^::ffff:/, '').slice(0, 64)
}

function requireAuth(req) {
  const header = String(req.headers.authorization ?? '')
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
  const claims = verifyAccessToken(token)
  if (!claims) throw new HttpError(401, 'unauthorized', '登录已失效，请重新登录')
  // sub 必须是我们自己签出去的纯数字串；不是就没必要往下查了
  if (!/^\d+$/.test(claims.sub)) throw new HttpError(401, 'unauthorized', '登录已失效，请重新登录')
  return claims
}

/** 解析令牌 + 校验账号仍然有效，返回数据库里的账号行（含 role） */
async function requireAccount(req) {
  const claims = requireAuth(req)
  const account = await withServiceRole((client) => loadAccount(client, claims.sub))
  if (!account) throw new HttpError(401, 'unauthorized', '账号不存在或已注销')
  if (!account.active) {
    throw new HttpError(403, 'account_disabled', '该账号已被停用，请联系管理员')
  }
  return account
}

/** 管理员专用端点。判定真源是 app_members.role（与库里的 is_admin() 同口径）。 */
async function requireAdmin(req) {
  const account = await requireAccount(req)
  if (account.role !== 'admin') throw new HttpError(403, '42501', 'not_admin')
  return account
}

/**
 * 生成一个没被占用的姓名。
 *
 * 规则（方案 §13.3）：重名加 1 / 2… 后缀，且后缀要连续 ——
 * 已有「张伟」「张伟1」时，下一个给「张伟2」，不能重复落到 1。
 *
 * ⚠️ 用 `left(display_name, length($1)) = $1` 而不是 LIKE：
 *    LIKE 的 % 和 _ 在姓名里是通配符，会误判。
 */
async function uniqueDisplayName(client, desired) {
  const { rows } = await client.query(
    'SELECT display_name FROM public.app_users WHERE left(display_name, length($1)) = $1',
    [desired],
  )
  const taken = new Set(rows.map((row) => row.display_name))
  if (!taken.has(desired)) return desired
  for (let n = 1; n <= 99; n += 1) {
    const candidate = `${desired}${n}`
    if (!taken.has(candidate)) return candidate
  }
  throw new HttpError(409, 'name_taken', `「${desired}」的同名账号太多，请手动指定一个姓名`)
}

function send(res, status, body) {
  if (res.headersSent) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

// ---------------------------------------------------------------------------
// 端点
// ---------------------------------------------------------------------------

/**
 * 统一的错误出口与访问日志。
 * 日志里绝不出现密码或令牌 —— 只记 method / path / 状态码 / 耗时。
 */
async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://placeholder')
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const method = req.method ?? 'GET'
  const startedAt = Date.now()
  let status = 500

  try {
    await route(req, res, method, path)
    status = res.statusCode
  } catch (error) {
    if (error instanceof HttpError) {
      status = error.status
      send(res, error.status, { code: error.code, message: error.message })
    } else {
      console.error('[fleet-auth] 未预期的错误：', error)
      send(res, 500, { code: 'internal', message: '服务器内部错误，请稍后重试' })
    }
  } finally {
    if (path !== '/healthz') {
      console.log(`[fleet-auth] ${method} ${path} → ${status} (${Date.now() - startedAt}ms)`)
    }
  }
}

async function route(req, res, method, path) {
  if (method === 'GET' && (path === '/' || path === '/healthz')) {
    await withServiceRole((client) => client.query('SELECT 1'))
    send(res, 200, { ok: true, service: 'fleet-auth', db: 'up' })
    return
  }

  // —— 注册（自助，仅当注册开关打开）——
  if (method === 'POST' && path === '/auth/signup') {
    const body = await readJson(req)
    const email = normalizeEmail(body.email)
    const password = checkPassword(body.password)
    // 与云版一致：name 取邮箱 @ 前那段
    const wanted =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim().slice(0, 40)
        : email.split('@')[0]

    // scrypt 是 CPU 活，放在事务外算，别占着连接
    const passwordHash = await hashPassword(password)

    const session = await withServiceRole(async (client) => {
      const settings = await client.query('SELECT registration_open FROM public.app_settings WHERE id = true')
      if (settings.rows[0]?.registration_open === false) {
        // 这个串要和云端触发器抛的一模一样：前端的 friendlyAuthError 按它翻译成中文
        throw new HttpError(403, 'P0001', 'registration_closed')
      }
      const displayName = await uniqueDisplayName(client, wanted)
      let created
      try {
        created = await client.query(
          `INSERT INTO public.app_users (email, password_hash, name, display_name)
           VALUES ($1, $2, $3, $4)
           RETURNING id, email, name, display_name, active, must_change_password`,
          [email, passwordHash, displayName, displayName],
        )
      } catch (error) {
        if (error?.code === '23505') {
          throw new HttpError(409, 'email_taken', '该邮箱已注册，请直接登录')
        }
        throw error
      }
      return issueSession(client, created.rows[0])
    })

    send(res, 201, session)
    return
  }

  // —— 登录：姓名 或 邮箱 ——
  if (method === 'POST' && path === '/auth/signin') {
    const ip = clientIp(req)
    const body = await readJson(req)
    // 兼容老前端（送 email 字段）与新前端（送 login 字段）
    const loginId = normalizeLogin(body.login ?? body.email ?? body.name)
    const password = String(body.password ?? '')
    const key = loginKeyOf(ip, loginId)
    const ipKey = ipKeyOf(ip)

    // 两道锁：单键（IP + 登录名）挡「盯着一个人猜」；IP 总量桶挡「换着姓名无限刷」。
    // 任一在锁定期内都直接拒绝，提示按最长的那个算。
    const lock = await readLockState(key)
    const ipLock = await readLockState(ipKey)
    const lockedUntil = [lock?.locked_until, ipLock?.locked_until]
      .filter((value) => value != null && new Date(value) > new Date())
      .reduce((max, value) => Math.max(max, new Date(value).getTime()), 0)
    if (lockedUntil > 0) {
      const left = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 60_000))
      throw new HttpError(429, 'too_many_attempts', `登录失败次数过多，请 ${left} 分钟后再试`)
    }

    // 姓名与邮箱都能登录；lower() 让英文名不区分大小写，中文不受影响。
    // ⚠️ 必须 JOIN app_members 取 role —— 否则 this row 上没有 role 字段，
    //    publicUser() 会兜底成 'editor'，登录那一次的返回值就是错的
    //    （实测：管理员登录后 session.user.role 显示 editor，/auth/me 却是 admin）。
    const found = await withServiceRole((client) =>
      client.query(
        `SELECT u.id, u.email, u.name, u.display_name, u.active, u.must_change_password, u.password_hash,
                COALESCE(m.role, 'editor') AS role
           FROM public.app_users u
           LEFT JOIN public.app_members m ON m.user_id = u.id::text
          WHERE lower(u.email) = lower($1) OR lower(u.display_name) = lower($1)
          LIMIT 1`,
        [loginId],
      ),
    )
    const row = found.rows[0] ?? null

    // 无论账号是否存在都跑一次 scrypt，用时相当；失败文案也统一，不做账号枚举
    const passed = await verifyPassword(password, row ? row.password_hash : DUMMY_HASH)
    if (!row || !passed) {
      await Promise.all([
        registerFailure(key),
        // IP 总量桶用更宽的上限（见 ipKeyOf）；两个键各自独立计数
        registerFailure(ipKey, MAX_FAILS_PER_IP, LOCK_MINUTES),
      ])
      await safeAudit({
        actorId: null,
        actorName: loginId,
        action: 'login_failed',
        summary: `${loginId}（密码不正确）`,
        ip,
      })
      throw new HttpError(401, 'invalid_credentials', '姓名或密码不正确')
    }

    // ⚠️ 停用检查放在密码校验**之后**：密码不对时不该暴露出「这个账号存在但被停用」
    if (!row.active) {
      await safeAudit({
        actorId: row.id,
        actorName: row.display_name,
        action: 'login_failed',
        summary: `${row.display_name}（账号已停用）`,
        ip,
      })
      throw new HttpError(403, 'account_disabled', '该账号已被停用，请联系管理员')
    }

    // 登录成功只清单键，**不**清 IP 总量桶：桶代表「这个出口的失败总量」，
    // 成功一次就归零的话，攻击者交替「猜错 4 次 + 用自己账号登一次」就能无限刷。
    await clearFailures(key)
    const session = await withServiceRole((client) => issueSession(client, row))
    await safeAudit({
      actorId: row.id,
      actorName: row.display_name,
      action: 'login',
      summary: row.display_name,
      ip,
    })
    send(res, 200, session)
    return
  }

  // —— 续期（用 refresh_token 换一对新令牌，旧的立刻作废 = 轮换 + 复用检测）——
  if (method === 'POST' && path === '/auth/session') {
    const body = await readJson(req)
    const refreshToken = String(body.refresh_token ?? '')
    if (!refreshToken) throw new HttpError(401, 'unauthorized', '缺少 refresh_token')

    const hash = sha256(refreshToken)
    const outcome = await withServiceRole(async (client) => {
      // ⚠️ 这里**刻意不过滤 rotated_at**：查得到、但已经被轮换过，正是「有人在重放旧令牌」。
      //    老写法是「查到就 DELETE」，于是「重放旧令牌」与「随便编一个 hash」表现完全一样
      //    （都是查不到）—— 令牌一旦被窃取，攻击者用一次就换到全新的 90 天令牌，
      //    系统既不告警、也不作废受害者的其他会话，可以长期驻留。
      const found = await client.query(
        `SELECT t.expires_at, t.rotated_at,
                u.id, u.email, u.name, u.display_name, u.active, u.must_change_password,
                COALESCE(m.role, 'editor') AS role
           FROM public.app_refresh_tokens t
           JOIN public.app_users u ON u.id = t.user_id
           LEFT JOIN public.app_members m ON m.user_id = u.id::text
          WHERE t.token_hash = $1`,
        [hash],
      )
      const user = found.rows[0]
      // ⚠️ active 也要在这里拦：否则管理员停用某人后，他手上的刷新令牌
      //    还能一路续期到 90 天以后，停用等于没生效。
      if (!user || !user.active) return { kind: 'invalid' }
      if (new Date(user.expires_at) <= new Date()) return { kind: 'invalid' }

      if (user.rotated_at) {
        const age = Date.now() - new Date(user.rotated_at).getTime()
        // 宽限窗口内按「客户端并发续期」处理：仍然拒绝这一次，但不动其他会话
        if (age <= REFRESH_REUSE_GRACE_MS) return { kind: 'invalid' }
        // 判定为失窃：作废该用户**全部** refresh token，逼所有设备重新登录
        await client.query('DELETE FROM public.app_refresh_tokens WHERE user_id = $1', [user.id])
        return { kind: 'reuse', userId: user.id, name: user.display_name ?? user.name }
      }

      // 旧令牌**保留**，只标记「已轮换」：留着它才可能检出重放。
      // 到期后会被 issueSession 里的清理顺手删掉。
      await client.query('UPDATE public.app_refresh_tokens SET rotated_at = now() WHERE token_hash = $1', [
        hash,
      ])
      return { kind: 'ok', session: await issueSession(client, user) }
    })

    if (outcome.kind === 'reuse') {
      await safeAudit({
        actorId: outcome.userId,
        actorName: outcome.name,
        action: 'token_reuse',
        summary: `${outcome.name}（刷新令牌被重放，已作废其全部会话）`,
        ip: clientIp(req),
      })
      throw new HttpError(401, 'unauthorized', '登录状态异常，请重新登录')
    }
    if (outcome.kind !== 'ok') throw new HttpError(401, 'unauthorized', '登录已失效，请重新登录')
    send(res, 200, outcome.session)
    return
  }

  // —— 用户详情（前端 getUser 就是为拿姓名与角色）——
  if (method === 'GET' && path === '/auth/me') {
    const account = await requireAccount(req)
    send(res, 200, publicUser(account))
    return
  }

  // —— 登出 ——
  if (method === 'POST' && path === '/auth/signout') {
    const claims = requireAuth(req)
    const body = await readJson(req).catch(() => ({}))
    const refreshToken = String(body.refresh_token ?? '')
    // ⚠️ 「登出全部设备」必须**显式**要求。老写法是「没带 refresh_token 就按全量删除」，
    //    但 `readJson` 解析失败会被 catch 成 `{}` ⇒ 前端漏发 / 中间代理截断 JSON 时，
    //    用户只想登出当前设备，结果把**所有设备**都踢下线了。
    const logoutAll = body.logout_all === true
    await withServiceRole(async (client) => {
      if (refreshToken) {
        // 只登出当前设备
        await client.query('DELETE FROM public.app_refresh_tokens WHERE token_hash = $1 AND user_id = $2', [
          sha256(refreshToken),
          claims.sub,
        ])
      } else if (logoutAll) {
        await client.query('DELETE FROM public.app_refresh_tokens WHERE user_id = $1', [claims.sub])
      }
      // 两者都没有：既没给令牌、也没要求全量 —— 这个请求登不出任何东西。
      // 前端（localAuth.signOut）始终会带上 refresh_token，走到这里说明请求不完整，
      // 此时**什么都不做**比「误删全部会话」安全得多。
    })
    send(res, 200, { ok: true })
    return
  }

  // —— 改密（要旧密码）——
  if (method === 'POST' && path === '/auth/password') {
    const account = await requireAccount(req)
    const body = await readJson(req)
    const oldPassword = String(body.oldPassword ?? '')
    const newPassword = checkPassword(body.newPassword)
    if (!oldPassword) throw badRequest('invalid_request', '请输入当前密码')

    const passed = await verifyPassword(oldPassword, account.password_hash)
    if (!passed) throw new HttpError(401, 'invalid_credentials', '当前密码不正确')

    const passwordHash = await hashPassword(newPassword)
    const session = await withServiceRole(async (client) => {
      // ⚠️ 顺手把 must_change_password 清掉 —— 不清的话用户改完密码依然写不了任何数据
      //    （15 条写策略都带 NOT public.must_change_password()）。
      await client.query(
        'UPDATE public.app_users SET password_hash = $1, must_change_password = false WHERE id = $2',
        [passwordHash, account.id],
      )
      // 改密即作废全部旧会话（其他设备掉线），再给当前设备发一对新的
      await client.query('DELETE FROM public.app_refresh_tokens WHERE user_id = $1', [account.id])
      const fresh = { ...account, must_change_password: false }
      await writeAudit(client, {
        actorId: account.id,
        actorName: account.display_name,
        action: 'password_change',
        summary: `修改密码：${account.display_name}`,
        ip: clientIp(req),
      })
      return issueSession(client, fresh)
    })

    send(res, 200, { ...session, changed: true })
    return
  }

  /**
   * —— 管理员重置他人密码 ——
   * 这是「忘记密码」在无邮件服务下的兜底：本系统不发 SMTP，
   * 邮箱验证码那条路走不通，只能由管理员在前台代为重置一次。
   *
   * 目标账号用 user_id 定位（新前端）；为兼容旧前端也接受 email。
   * 重置后置 must_change_password = true —— 管理员设的密码是临时的，对方首登必须改掉。
   */
  if (method === 'POST' && path === '/auth/password/admin') {
    const admin = await requireAdmin(req)
    const body = await readJson(req)
    const newPassword = body.newPassword ? checkPassword(body.newPassword) : DEFAULT_INITIAL_PASSWORD
    const rawUserId = body.user_id != null ? String(body.user_id).trim() : ''
    const rawEmail = body.email != null ? String(body.email).trim() : ''
    if (!rawUserId && !rawEmail) throw badRequest('invalid_request', '缺少 user_id')

    // 先定位再算哈希：别让非管理员白嫖一次 scrypt
    const target = await withServiceRole(async (client) => {
      const found = rawUserId
        ? await client.query('SELECT id, email, display_name FROM public.app_users WHERE id = $1', [rawUserId])
        : await client.query('SELECT id, email, display_name FROM public.app_users WHERE email = $1', [
            rawEmail.toLowerCase(),
          ])
      if (!found.rows.length) throw new HttpError(404, 'user_not_found', '该账号不存在')
      return found.rows[0]
    })

    const passwordHash = await hashPassword(newPassword)
    await withServiceRole(async (client) => {
      await client.query(
        'UPDATE public.app_users SET password_hash = $1, must_change_password = true WHERE id = $2',
        [passwordHash, target.id],
      )
      await client.query('DELETE FROM public.app_refresh_tokens WHERE user_id = $1', [target.id])
      await writeAudit(client, {
        actorId: admin.id,
        actorName: admin.display_name,
        action: 'password_reset',
        tableName: 'app_users',
        recordId: target.id,
        summary: `重置密码：${target.display_name}`,
        ip: clientIp(req),
      })
    })

    send(res, 200, {
      ok: true,
      user_id: String(target.id),
      display_name: target.display_name,
      // 没传新密码就是用了默认初始密码，前端要把它显示给管理员（好线下告知本人）
      initial_password: body.newPassword ? null : DEFAULT_INITIAL_PASSWORD,
    })
    return
  }

  // =========================================================================
  // 账号管理（全部仅管理员；全部走 service_role，前端拿不到绕过路径）
  // =========================================================================

  /**
   * 账号列表。
   *
   * ⚠️ 必须走本服务而不是让前端直查 —— app_users 对 authenticated 是 REVOKE ALL 的
   *    （密码哈希就在里面）。这里也只返回 password_hash IS NOT NULL 这个布尔，
   *    永不返回哈希本身。
   */
  if (method === 'GET' && path === '/auth/users') {
    await requireAdmin(req)
    const users = await withServiceRole(async (client) => {
      const { rows } = await client.query(
        `SELECT u.id, u.display_name, u.email, u.active, u.must_change_password, u.created_at,
                COALESCE(m.role, 'editor') AS role,
                m.driver_id, m.last_seen_at, m.note
           FROM public.app_users u
           LEFT JOIN public.app_members m ON m.user_id = u.id::text
          ORDER BY u.active DESC, u.id`,
      )
      return rows.map((row) => ({
        id: String(row.id),
        display_name: row.display_name,
        email: row.email,
        role: row.role,
        active: row.active,
        must_change_password: row.must_change_password,
        driver_id: row.driver_id != null ? String(row.driver_id) : null,
        last_seen_at: row.last_seen_at,
        created_at: row.created_at,
        note: row.note,
      }))
    })
    send(res, 200, { users, initial_password: DEFAULT_INITIAL_PASSWORD })
    return
  }

  /**
   * 建号。
   *
   * 两条来源共用本端点：
   *   · 从驾驶员建号 —— 传 driver_id，姓名自动带出（前端填好 display_name 传过来）
   *   · 手工建号   —— 只传 display_name 与 role（管理部门只读账号、车队长管理员账号）
   *
   * email 由数据库 DEFAULT 自动生成（u00001@fleet.local），调用方不用也不能指定。
   */
  if (method === 'POST' && path === '/auth/users/create') {
    const admin = await requireAdmin(req)
    const body = await readJson(req)
    const wanted = normalizeDisplayName(body.display_name ?? body.displayName ?? body.name)
    const role = normalizeRole(body.role)
    const driverId = body.driver_id != null && String(body.driver_id).trim() !== ''
      ? String(body.driver_id).trim()
      : null
    const password = body.password ? checkPassword(body.password) : DEFAULT_INITIAL_PASSWORD
    if (driverId && !/^\d+$/.test(driverId)) throw badRequest('invalid_request', 'driver_id 不是数字')

    const passwordHash = await hashPassword(password)

    const created = await withServiceRole(async (client) => {
      if (driverId && role !== 'editor') {
        throw badRequest('invalid_role', '从驾驶员建的账号只能是录入员')
      }
      if (driverId) {
        const dup = await client.query(
          'SELECT 1 FROM public.app_members WHERE driver_id = $1 AND active',
          [driverId],
        )
        if (dup.rows.length) throw new HttpError(409, 'driver_taken', '该驾驶员已经有账号了')
      }

      const displayName = await uniqueDisplayName(client, wanted)

      // email 交给 DEFAULT；理论上序号不会撞，真撞了就重试几次
      let row = null
      for (let attempt = 0; attempt < 5 && !row; attempt += 1) {
        try {
          const inserted = await client.query(
            `INSERT INTO public.app_users (display_name, name, password_hash, must_change_password)
             VALUES ($1, $1, $2, true)
             RETURNING id, email, display_name, name, active, must_change_password`,
            [displayName, passwordHash],
          )
          row = inserted.rows[0]
        } catch (error) {
          if (error?.code === '23505' && attempt < 4) continue
          if (error?.code === '23505') {
            throw new HttpError(409, 'name_taken', `「${displayName}」已被占用，请换一个姓名`)
          }
          throw error
        }
      }

      await client.query(
        `INSERT INTO public.app_members (user_id, display_name, role, driver_id, active)
         VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (user_id) DO UPDATE
           SET display_name = EXCLUDED.display_name,
               role = EXCLUDED.role,
               driver_id = EXCLUDED.driver_id,
               active = true`,
        [String(row.id), displayName, role, driverId],
      )

      await writeAudit(client, {
        actorId: admin.id,
        actorName: admin.display_name,
        action: 'user_create',
        tableName: 'app_users',
        recordId: row.id,
        summary: `新建账号：${displayName}（${roleLabel(role)}）`,
        changes: { after: { display_name: displayName, role, driver_id: driverId } },
        ip: clientIp(req),
      })

      return { ...row, role, driver_id: driverId }
    })

    send(res, 201, {
      ok: true,
      user: {
        id: String(created.id),
        display_name: created.display_name,
        email: created.email,
        role: created.role,
        active: true,
        must_change_password: true,
        driver_id: created.driver_id,
      },
      // 只有用了默认密码才回带 —— 前端把它显示给管理员，好线下告知本人
      initial_password: body.password ? null : DEFAULT_INITIAL_PASSWORD,
    })
    return
  }

  /**
   * 改账号：角色 / 启用停用 / 改名 / 关联驾驶员。
   *
   * ⚠️ 这几件事**不能**让前端直改 app_members —— 那个模型有个提权洞：
   *    policy members_admin_update 是「管理员可 UPDATE」，任何管理员账号被冒用
   *    就能顺手改 role；而且这个项目有条铁律叫「无过滤 UPDATE 靠 RLS 收窄」会翻车。
   *    所以数据库上还加了一个 guard 触发器：带 request.jwt.claims 的连接
   *    一律不许动 role / active / driver_id。只有本服务（service_role 直连）能改。
   */
  if (method === 'POST' && path === '/auth/users/update') {
    const admin = await requireAdmin(req)
    const body = await readJson(req)
    const userId = String(body.user_id ?? '').trim()
    if (!/^\d+$/.test(userId)) throw badRequest('invalid_request', '缺少 user_id')

    const self = userId === String(admin.id)
    const patch = {}
    if (body.role != null) patch.role = normalizeRole(body.role)
    if (body.active != null) patch.active = body.active === true
    if (body.display_name != null) patch.display_name = normalizeDisplayName(body.display_name)
    if (body.driver_id !== undefined) {
      patch.driver_id =
        body.driver_id != null && String(body.driver_id).trim() !== ''
          ? String(body.driver_id).trim()
          : null
      if (patch.driver_id && !/^\d+$/.test(patch.driver_id)) {
        throw badRequest('invalid_request', 'driver_id 不是数字')
      }
    }
    if (!Object.keys(patch).length) throw badRequest('invalid_request', '没有要修改的内容')

    // 防止把自己锁在门外 —— 与界面上的禁用态是同一套规则，这里再兜一道
    if (self) {
      if (patch.role != null && patch.role !== 'admin') {
        throw badRequest('self_demote', '不能取消自己的管理员身份，请用另一个管理员账号操作')
      }
      if (patch.active === false) throw badRequest('self_disable', '不能停用自己的账号')
    }

    const result = await withServiceRole(async (client) => {
      const before = await loadAccount(client, userId)
      if (!before) throw new HttpError(404, 'user_not_found', '该账号不存在')
      if (!before.active && patch.active === false) {
        // 已经停用就别再写一遍，省得日志里全是重复条目
        return { before, skipped: true }
      }

      if (patch.display_name != null && patch.display_name !== before.display_name) {
        const name = await uniqueDisplayName(client, patch.display_name)
        await client.query('UPDATE public.app_users SET display_name = $1, name = $1 WHERE id = $2', [
          name,
          userId,
        ])
        patch.display_name = name
      }
      if (patch.driver_id) {
        const dup = await client.query(
          'SELECT 1 FROM public.app_members WHERE driver_id = $1 AND user_id <> $2 AND active',
          [patch.driver_id, userId],
        )
        if (dup.rows.length) throw new HttpError(409, 'driver_taken', '该驾驶员已经有账号了')
      }

      // 用 COALESCE 拼一条 UPDATE，只改传进来的字段
      await client.query(
        `UPDATE public.app_members
            SET role         = COALESCE($2, role),
                active       = COALESCE($3, active),
                display_name = COALESCE($4, display_name),
                driver_id    = CASE WHEN $5 THEN $6::bigint ELSE driver_id END
          WHERE user_id = $1`,
        [
          userId,
          patch.role ?? null,
          patch.active ?? null,
          patch.display_name ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'driver_id'),
          patch.driver_id ?? null,
        ],
      )

      // ⚠️ 「停用」必须两张表一起改 —— 两个 active 管的是两件事：
      //      app_users.active    → 认证层：能否登录 / 能否续期 / /auth/me
      //      app_members.active  → RLS 判定：is_admin() / is_viewer()
      //    2026-10-14 修：原先只改了 app_members.active，于是「停用」既不拦登录
      //    （登录查的是 app_users.active），用户列表也照旧显示「启用」（它也读
      //    app_users.active）—— 界面上点下去像没反应，实际等于没停用。
      //    下面那条审计特意写 tableName: 'app_users'，也说明原本的意图就是改这张表。
      if (patch.active != null) {
        await client.query('UPDATE public.app_users SET active = $2 WHERE id = $1', [
          userId,
          patch.active,
        ])
        // 停用即刻作废该账号的全部刷新令牌：否则他手上的刷新令牌还能一路续期到 90 天后。
        // （访问令牌是 JWT，最长再活 12 小时，数据层挡不住 —— 这一点见 README「自建部署的账号体系」。）
        if (patch.active === false) {
          await client.query('DELETE FROM public.app_refresh_tokens WHERE user_id = $1', [userId])
        }
      }

      // 审计：一个动作一条，action 按语义分，方便日后按类型筛
      const ip = clientIp(req)
      const label = before.display_name
      if (patch.role != null && patch.role !== before.role) {
        await writeAudit(client, {
          actorId: admin.id,
          actorName: admin.display_name,
          action: 'role_change',
          tableName: 'app_members',
          recordId: userId,
          summary: `${label}：${roleLabel(before.role)} → ${roleLabel(patch.role)}`,
          changes: { role: { before: before.role, after: patch.role } },
          ip,
        })
      }
      if (patch.active != null && patch.active !== before.active) {
        await writeAudit(client, {
          actorId: admin.id,
          actorName: admin.display_name,
          action: patch.active ? 'user_enable' : 'user_disable',
          tableName: 'app_users',
          recordId: userId,
          summary: `${patch.active ? '启用' : '停用'}账号：${label}`,
          ip,
        })
      }
      if (patch.display_name != null && patch.display_name !== before.display_name) {
        await writeAudit(client, {
          actorId: admin.id,
          actorName: admin.display_name,
          action: 'name_change',
          tableName: 'app_users',
          recordId: userId,
          summary: `改名：${before.display_name} → ${patch.display_name}`,
          changes: { display_name: { before: before.display_name, after: patch.display_name } },
          ip,
        })
      }

      return { before, skipped: false }
    })

    send(res, 200, { ok: true, skipped: result.skipped === true })
    return
  }

  /**
   * 待建号驾驶员列表。
   * drivers 表改造后全员可读，前端本来就能拉；但这里顺手把「已经建过号的」
   * 排掉并带上账号名，省得前端再拼一次。
   */
  if (method === 'GET' && path === '/auth/pending-drivers') {
    await requireAdmin(req)
    const pending = await withServiceRole(async (client) => {
      const { rows } = await client.query(
        `SELECT d.id, d.name, d.license_type, d.hire_date, d.owner_id,
                m.user_id AS account_user_id, m.display_name AS account_name, m.active AS account_active
           FROM public.drivers d
           LEFT JOIN public.app_members m ON m.driver_id = d.id
          ORDER BY d.name`,
      )
      return rows.map((row) => ({
        id: String(row.id),
        name: row.name,
        license_type: row.license_type,
        hire_date: row.hire_date,
        account_user_id: row.account_user_id,
        account_name: row.account_name,
        account_active: row.account_active,
      }))
    })
    send(res, 200, { drivers: pending })
    return
  }

  throw new HttpError(404, 'not_found', '接口不存在')
}

// ---------------------------------------------------------------------------
// 启停
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-headers', 'authorization, content-type')
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  res.setHeader('access-control-max-age', '86400')

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  // handle() 内部已经把错误全部收口，这里只留一个保险丝
  handle(req, res).catch((error) => {
    console.error('[fleet-auth] 请求处理彻底失败：', error)
    send(res, 500, { code: 'internal', message: '服务器内部错误，请稍后重试' })
  })
})

server.requestTimeout = 20_000
server.headersTimeout = 25_000

/**
 * 启动自检：宁可起不来，也不要带着一个没建表的库对外服务 ——
 * 后者表现为「注册一直报服务器内部错误」，排查成本高得多。
 *
 * ⚠️ 2026-10-13 起把 audit_logs 与 app_members 的角色列也纳入检查：
 *    漏跑 007 / 008 的症状是「能登录，但所有写入都静默失败」（RLS 缺列），
 *    那比启动失败难查得多。
 */
async function selfCheck() {
  const required = [
    'app_users',
    'app_refresh_tokens',
    'app_login_attempts',
    'app_admins',
    'app_settings',
    'app_members',
    'audit_logs',
  ]

  const info = await withServiceRole(async (client) => {
    const tables = await client.query(
      `SELECT count(*)::int AS n
         FROM unnest($1::text[]) AS name
        WHERE to_regclass('public.' || name) IS NOT NULL`,
      [required],
    )
    const columns = await client.query(
      `SELECT count(*)::int AS n
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'app_members'
          AND column_name IN ('role', 'driver_id', 'active', 'display_name')`,
    )
    const users = await client.query('SELECT count(*)::int AS n FROM public.app_users')
    const admins = await client.query(
      "SELECT count(*)::int AS n FROM public.app_members WHERE role = 'admin' AND active",
    )
    return {
      tables: tables.rows[0].n,
      columns: columns.rows[0].n,
      users: users.rows[0].n,
      admins: admins.rows[0].n,
    }
  })

  if (info.tables < required.length) {
    throw new Error(
      `数据库 schema 不完整：只找到 ${info.tables}/${required.length} 张必需的表，` +
        '请先跑 deploy/db/init/001_schema.sql 与 deploy/db/migrations/ 下的 007、008',
    )
  }
  if (info.columns < 4) {
    throw new Error(
      `app_members 缺少角色相关列（找到 ${info.columns}/4），请先跑 deploy/db/migrations/007_user_roles.sql`,
    )
  }

  console.log(
    `[fleet-auth] 自检通过：${required.length} 张必需表齐全，` +
      `app_users ${info.users} 个账号，其中管理员 ${info.admins} 个`,
  )
  if (info.admins === 0) {
    console.warn(
      '[fleet-auth] ⚠️ 当前没有任何启用的管理员，登录后将无人能进入系统管理。请执行：\n' +
        "            UPDATE public.app_members SET role = 'admin', active = true\n" +
        "             WHERE user_id = '<app_users.id>';",
    )
  }
}

await selfCheck()

server.listen(Number(PORT), '0.0.0.0', () => {
  console.log(
    `[fleet-auth] 已启动，监听 :${PORT}（access ${ACCESS_TTL} / refresh ${REFRESH_TTL}，` +
      `限流 ${MAX_FAILS} 次锁 ${LOCK_MINUTES} 分钟 / 每 IP 总量 ${MAX_FAILS_PER_IP} 次）`,
  )
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[fleet-auth] 收到 ${signal}，正在退出`)
    server.close(() => {
      pool.end().finally(() => process.exit(0))
    })
    // 兜底：连接没断干净也要退出，否则 docker stop 会等到超时才 SIGKILL
    setTimeout(() => process.exit(0), 8_000).unref()
  })
}
