/**
 * PostgREST 客户端。
 *
 * 存在的唯一理由：云 SDK 的 `db.from().select().eq()` 本来就是 PostgREST 协议，
 * 自建后端（PostgREST 12.2.3）说同一种话。所以这一层把链式 API 翻译成 HTTP，
 * 上层 `api/fleet.ts` / `api/admin.ts` / 7 个页面**一行都不用改**。
 *
 * 有五条行为是阶段 2 实测出来的，不是推测 —— 少一条就会出现「登录成功但什么都看不到」
 * 这类症状，所以每条都标了为什么：
 */

import { ensureFreshToken } from '../auth/localAuth'
import { API_BASE } from '../backend'
import { parseContentRange } from '../lib/format'
import type { Builder, DbError, Table } from './db'

const REST_BASE = `${API_BASE}/rest`

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'
type Row = Record<string, unknown>
type Envelope<T = unknown> = { data: T | null; error: DbError | null; count?: number | null }

interface Plan {
  method: Method
  table: string
  params: [string, string][]
  body?: Row | Row[]
  /** 写入后是否要求 PostgREST 回传受影响的行（见下方「契约 1」） */
  representation: boolean
  /** 是否要单个对象而不是数组（`single` / `maybeSingle`） */
  acceptObject: boolean
  /** 调用方是 `maybeSingle()`，0 行要当成「没有」而不是「出错」（见下方「契约 2」） */
  maybe: boolean
  /** 是否要服务端顺带数一遍总条数（`select(…, { count: 'exact' })`，见下方「契约 6」） */
  preferCount: boolean
}

// ---------------------------------------------------------------------------
// 契约 1（最重要的一条）
//
// PostgREST 的写操作默认**不回传任何 body**：POST 给 201、PATCH/DELETE 给 204，
// 全都是空的。而 db.ts 的 `affected()` 判的是 `data.length > 0` ——
// 拿不到行就恒为 false，于是每一次「更新/删除」都会被误判成
// 「没有权限操作该记录」，用户看到的是操作静默失败。
//
// 所以：只要方法不是 GET 且链上出现了 `.select()`，就必须发
// `Prefer: return=representation`。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 契约 2
//
// `maybeSingle()` 靠 `Accept: application/vnd.pgrst.object+json` 要单个对象，
// 但 0 行时 PostgREST 会返回 **406 PGRST116**，而不是空结果。
// 那语义是「没有」不是「出错」—— 这里要转成 `{data: null, error: null}`，
// 否则 `fetchRegistrationOpen()`（走的就是 maybeSingle）会直接抛错。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 契约 6
//
// 总条数走 PostgREST 的标准姿势：请求带 `Prefer: count=exact`，
// 响应头 `Content-Range: 0-4/57` 的分母就是**筛选后**的总数。
// 关键点是头要**透传得回来**：/rest 是同源反代（nginx），响应头原样过，
// 所以浏览器读 `content-range` 不受 CORS 限制；云 SDK 侧自己解析，
// 都收进 Envelope 的 `count`。拿不到（后端不支持 / 头被剥了）就是 undefined，
// 调用方必须能回退，不能把「没有」当成「0 条」。
// ---------------------------------------------------------------------------

function encodeValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return String(value)
  return encodeURIComponent(String(value))
}

/** PostgREST 的 `in.()` 里逗号是分隔符，值里含逗号必须整体加引号 */
function encodeInList(values: unknown[]): string {
  const items = values.map((value) => {
    if (value === null) return 'null'
    return encodeURIComponent(`"${String(value).replace(/"/g, '\\"')}"`)
  })
  return `(${items.join(',')})`
}

function withParam(plan: Plan, key: string, value: string): Plan {
  const params: [string, string][] = plan.params.filter(([k]) => k !== key)
  params.push([key, value])
  return { ...plan, params }
}

function addFilter(plan: Plan, column: string, operator: string, value: unknown): Plan {
  const encoded =
    operator === 'in' && Array.isArray(value)
      ? `in.${encodeInList(value)}`
      : operator === 'is'
        ? `is.${encodeValue(value)}`
        : `${operator}.${encodeValue(value)}`
  return { ...plan, params: [...plan.params, [column, encoded]] }
}

function buildUrl(plan: Plan): string {
  const query = plan.params.map(([key, value]) => `${key}=${value}`).join('&')
  return `${REST_BASE}/${plan.table}${query ? `?${query}` : ''}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readResponse(response: Response, plan: Plan): Promise<Envelope> {
  const text = await response.text()
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }

  if (response.ok) return { data: payload, error: null }

  const detail = isRecord(payload) ? payload : {}
  const code = typeof detail.code === 'string' ? detail.code : String(response.status)

  // 契约 2：0 行不是错误
  if (
    plan.maybe &&
    response.status === 406 &&
    code === 'PGRST116' &&
    typeof detail.details === 'string' &&
    detail.details.includes('0 rows')
  ) {
    return { data: null, error: null }
  }

  return {
    data: null,
    error: {
      // 契约 5：PostgREST 的错误体是 {code, details, hint, message}
      // 直接取 code + message 就够了 —— db.ts 的 describeError() 就是按 code 分派的
      message: typeof detail.message === 'string' ? detail.message : `请求失败（HTTP ${response.status}）`,
      code,
    },
  }
}

async function run(plan: Plan): Promise<Envelope> {
  const headers: Record<string, string> = {}

  // 没有会话时不带 Authorization，PostgREST 会按 PGRST_DB_ANON_ROLE=anon 处理 ——
  // 登录页读 app_settings 就靠这条路径
  const token = await ensureFreshToken()
  if (token) headers.authorization = `Bearer ${token}`
  if (plan.body !== undefined) headers['content-type'] = 'application/json'
  const prefer: string[] = []
  if (plan.method !== 'GET' && plan.representation) prefer.push('return=representation')
  if (plan.preferCount) prefer.push('count=exact')
  if (prefer.length > 0) headers.prefer = prefer.join(', ')
  if (plan.acceptObject) headers.accept = 'application/vnd.pgrst.object+json'

  let response: Response
  try {
    response = await fetch(buildUrl(plan), {
      method: plan.method,
      headers,
      body: plan.body === undefined ? undefined : JSON.stringify(plan.body),
    })
  } catch {
    // fetch 只在网络层失败时抛错（服务没起、断网、被 CORS 挡下），
    // 这类错误没有 code，交给调用方原样展示
    return { data: null, error: { message: '无法连接到数据服务，请检查服务是否已启动' } }
  }

  const envelope = await readResponse(response, plan)
  if (plan.preferCount) {
    const count = parseContentRange(response.headers.get('content-range'))
    if (count !== null) envelope.count = count
  }
  return envelope
}

function createBuilder(plan: Plan): Builder {
  // 显式标注成 Builder，让每个方法都按接口做上下文类型检查，
  // 而不是先推导成一个字面量类型再断言过去
  const builder: Builder = {
    eq: (column, value) => createBuilder(addFilter(plan, column, 'eq', value)),
    neq: (column, value) => createBuilder(addFilter(plan, column, 'neq', value)),
    in: (column, values) => createBuilder(addFilter(plan, column, 'in', values)),
    is: (column, value) => createBuilder(addFilter(plan, column, 'is', value)),
    gte: (column, value) => createBuilder(addFilter(plan, column, 'gte', value)),
    lt: (column, value) => createBuilder(addFilter(plan, column, 'lt', value)),
    lte: (column, value) => createBuilder(addFilter(plan, column, 'lte', value)),
    or: (filters) => createBuilder(withParam(plan, 'or', `(${filters})`)),

    // 契约 4：order 的语法是 `列名.方向`，不是 ascending=false
    order: (column, options) => {
      const direction = options?.ascending === false ? 'desc' : 'asc'
      const existing = plan.params.find(([key]) => key === 'order')?.[1]
      const value = existing ? `${existing},${column}.${direction}` : `${column}.${direction}`
      return createBuilder(withParam(plan, 'order', value))
    },

    limit: (count) => createBuilder(withParam(plan, 'limit', String(count))),
    range: (from, to) =>
      createBuilder(withParam(withParam(plan, 'offset', String(from)), 'limit', String(to - from + 1))),

    select: (columns, options) =>
      // 契约 1 的另一半：写操作链上出现 select()，就是要回传受影响的行
      createBuilder({
        ...withParam(plan, 'select', columns || '*'),
        representation: plan.method !== 'GET',
        preferCount: plan.preferCount || options?.count === 'exact',
      }),

    // 契约 3：要单个对象必须发 Accept: application/vnd.pgrst.object+json
    single: () => run({ ...plan, acceptObject: true, maybe: false }) as Promise<Envelope<Row>>,
    maybeSingle: () => run({ ...plan, acceptObject: true, maybe: true }) as Promise<Envelope<Row>>,

    then: (onfulfilled, onrejected) =>
      // Builder 接口把 then 的结果标成 Envelope<unknown[]>（数组），
      // 但同一份 run() 也要服务 single()/maybeSingle()（对象），
      // 所以这里只能按接口的声明断言一次 —— rows()/affected() 拿到后会自己判形状
      (run(plan) as Promise<Envelope<unknown[]>>).then(onfulfilled, onrejected),
  }
  return builder
}

function createTable(name: string): Table {
  const base: Plan = {
    method: 'GET',
    table: name,
    params: [],
    representation: false,
    acceptObject: false,
    maybe: false,
    preferCount: false,
  }
  return {
    select: (columns, options) =>
      createBuilder({
        ...base,
        params: columns ? [['select', columns]] : [],
        preferCount: options?.count === 'exact',
      }),
    insert: (row) => createBuilder({ ...base, method: 'POST', body: row }),
    update: (patch) => createBuilder({ ...base, method: 'PATCH', body: patch }),
    delete: () => createBuilder({ ...base, method: 'DELETE' }),
  }
}

export interface RestClient {
  from(table: string): Table
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<Envelope>
}

export function createRestClient(): RestClient {
  return {
    from: createTable,
    rpc: (name, args) =>
      run({
        method: 'POST',
        table: `rpc/${name}`,
        params: [],
        body: args ?? {},
        representation: false,
        acceptObject: false,
        maybe: false,
        preferCount: false,
      }),
  }
}
