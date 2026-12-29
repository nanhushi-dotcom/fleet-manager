import { isLocalBackend } from '../backend'
import { cloud } from '../cloud'
import { createRestClient } from './restClient'

export interface DbError {
  message: string
  code?: string
}

export class DataError extends Error {
  code?: string
  constructor(error: DbError) {
    super(error.message)
    this.name = 'DataError'
    this.code = error.code
  }
}

/**
 * 统一的返回形状。`count` 只在调用方显式要了总条数
 * （`select(…, { count: 'exact' })`）且后端真的给了 `Content-Range` 时才有值，
 * 其余时候是 undefined —— 调用方必须按「可能没有」处理，不能当 0 用。
 */
type Envelope<T> = { data: T | null; error: DbError | null; count?: number | null }

// SDK 的查询链是 PostgREST 构建器，逐层泛型推导会把表结构类型泄漏到每个调用点。
// 这里在数据访问层做一次收窄声明：链式方法保持原样，末尾 await 得到 { data, error }。
export interface Builder {
  eq(column: string, value: unknown): Builder
  neq(column: string, value: unknown): Builder
  in(column: string, values: unknown[]): Builder
  is(column: string, value: null | boolean): Builder
  gte(column: string, value: unknown): Builder
  lt(column: string, value: unknown): Builder
  lte(column: string, value: unknown): Builder
  or(filters: string): Builder
  order(column: string, options?: { ascending?: boolean }): Builder
  limit(count: number): Builder
  range(from: number, to: number): Builder
  select(columns?: string, options?: Record<string, unknown>): Builder
  single(): Promise<Envelope<Record<string, unknown>>>
  maybeSingle(): Promise<Envelope<Record<string, unknown>>>
  then<TResult1 = Envelope<unknown[]>, TResult2 = never>(
    onfulfilled?: ((value: Envelope<unknown[]>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>
}

export interface Table {
  select(columns?: string, options?: Record<string, unknown>): Builder
  insert(rows: Record<string, unknown> | Record<string, unknown>[]): Builder
  update(patch: Record<string, unknown>): Builder
  delete(): Builder
}

interface DatabaseClient {
  from(table: string): Table
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<Envelope<unknown>>
}

/**
 * 数据访问底座。两个后端说同一种话，所以只需要在这里换一次实现：
 *
 *   云 SDK 的 `db.from().select().eq()` 本身就是 PostgREST 协议，
 *   自建后端就是 PostgREST 12.2.3 —— 上层 api/fleet.ts、api/admin.ts
 *   与 7 个页面全部零改动。
 *
 * 选择依据见 src/backend.ts（编译期常量，不是运行时探测）。
 */
export const db: DatabaseClient = isLocalBackend
  ? (createRestClient() as DatabaseClient)
  : (cloud.database as unknown as DatabaseClient)


export function fail(error: DbError): never {
  throw new DataError(error)
}

/** 把数据库错误码翻译成人话，避免把原始错误直接甩给用户 */
export function describeError(error: unknown): string {
  if (error instanceof DataError) {
    // 云服务把 PostgreSQL 错误码包成 DATABASE_23503 这种形状，自建 PostgREST 给的是裸码。
    // 在这里剥掉前缀，两种后端才走同一套翻译。
    const code = (error.code ?? '').replace(/^DATABASE_/, '')
    const message = error.message ?? ''

    // 附件是唯一"由本项目自己的触发器/约束报错"的功能，错误码就那几个，
    // 但**先按 message 里的 token 认**：code 的形状会随后端变，token 是我们自己写死的。
    if (message.includes('attachment_target_table_invalid')) return '这个位置不支持附件'
    if (message.includes('attachment_target_not_found')) {
      return '要挂附件的这条记录不存在，或不属于当前账号'
    }
    if (message.includes('attachments_size_check')) return '文件超过 5MB 上限，请压缩后再上传'

    switch (code) {
      case '23505':
        return '记录已存在（唯一约束冲突）'
      case '23503':
        return '关联的记录不存在，请刷新后重试'
      case '23514':
        return '数据不符合校验规则'
      case '42501':
        return message.includes('not_admin') ? '需要管理员权限' : '没有权限操作该记录，或该记录不属于当前账号'
      // nginx / 云网关在**到达数据库之前**就用 413 拒掉大请求体。
      // nginx 的 413 响应是 HTML，不是 PostgREST 的 JSON，所以这里只会看到裸状态码。
      case '413':
        return '文件太大，服务器拒绝接收。请压缩后再上传（图片会自动压缩，PDF 请先拆分或压缩）'
      case '42P01':
        return '数据表尚未创建，请联系管理员'
      case 'P0001':
        return /registration_closed/i.test(message) ? '管理员已关闭注册，当前不接受新账号' : message
      default:
        return message || '操作失败，请稍后重试'
    }
  }
  if (error instanceof Error) return error.message
  return '操作失败，请稍后重试'
}

export async function rows<T>(query: Builder): Promise<T[]> {
  const { data, error } = await query
  if (error) fail(error)
  return (data ?? []) as unknown as T[]
}

/**
 * RLS 会静默过滤掉无权访问的行：更新/删除后返回空数组意味着「一行都没改」，
 * 不是成功。所有写操作都必须经这里判定。
 */
export async function affected(query: Builder): Promise<boolean> {
  const { data, error } = await query
  if (error) fail(error)
  return Array.isArray(data) && data.length > 0
}

/** 调用服务端 PostgreSQL 函数（RPC）；权限判定在函数体内完成 */
export async function rpc<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args)
  if (error) fail(error)
  return data as T
}
