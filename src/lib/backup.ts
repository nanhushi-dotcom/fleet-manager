/**
 * 全量数据备份包。
 *
 * 为什么用 JSON 而不是 Excel：各业务页的「导出 Excel」是给人看的台账，只带业务需要的列；
 * 这份包的用途是「万一云服务被暂停（会员到期或资源点用尽，官方对暂停后的数据只保留 15 天），
 * 还能把数据原样搬回来」，所以要求一个字段不漏、且能直接回灌，因此走 JSON。
 *
 * 拿不到的部分：auth.users（邮箱、密码哈希）存放在平台侧，任何客户端导出都取不到。
 * 回灌时要重新注册账号，再把 owner_id 映射过去——所以包里保留了 owner_id 原文。
 */

import { fileStamp } from './xlsx'

export const BACKUP_FORMAT = 'fleet-manager/backup'
export const BACKUP_VERSION = 1

/** 表名 → 中文名，界面展示与回灌说明共用 */
export const BACKUP_TABLE_LABEL: Record<string, string> = {
  vehicles: '车辆',
  drivers: '驾驶员',
  insurance_policies: '保单',
  maintenance_records: '保养维修',
  fuel_records: '加油记录',
  attachments_meta: '附件清单',
  app_members: '用户档案',
  app_admins: '管理员名单',
  app_viewers: '只读用户',
  app_settings: '平台设置',
}

/**
 * 展示顺序：业务表在前，平台表在后，与建表 / 回灌的前后依赖一致。
 *
 * ⚠️ 必须与 admin_backup() 的返回键**一一对应**：少一个，界面上的「数据表」
 *    清单就会漏报一整张表（导出包里其实有，只是没显示出来，很难发现）。
 *    2.1 加 fuel_records 时两处都改了（这里 + deploy/db/migrations/009_fuel.sql §6）。
 */
export const BACKUP_TABLE_ORDER: string[] = [
  'vehicles',
  'drivers',
  'insurance_policies',
  'maintenance_records',
  'fuel_records',
  'attachments_meta',
  'app_members',
  'app_admins',
  'app_viewers',
  'app_settings',
]

/** 服务端 admin_backup() 的返回结构：表名 → 该表全部行 */
export type BackupTables = Record<string, Record<string, unknown>[]>

export interface BackupEnvelope {
  format: string
  version: number
  exported_at: string
  exported_from: string
  exporter: { user_id: string; email: string | null } | null
  counts: Record<string, number>
  total_rows: number
  notes: string[]
  tables: BackupTables
}

/** 写进包里的回灌说明：没有这段，半年后没人知道这份 JSON 该怎么用 */
const NOTES = [
  '本包由「车队管理系统 → 系统管理 → 数据备份」导出，是可回灌的原始数据，不是给人看的台账。',
  '包含 10 张表的全部字段与全部行，跨账号（含所有录入人）；行内保留 owner_id 原文 —— ' +
    '云端它是「数据归属」，自建线它是「录入人」，回灌时按各处需要映射。',
  '不含登录凭据：邮箱与密码哈希存在服务端（云端在平台侧 auth.users，自建线在 app_users），' +
    '任何客户端导出都取不到。',
  '附件只带清单（attachments_meta：文件名、类型、大小、挂靠对象），不带文件本体；' +
    '本体在自建线的 fleet-backup 每日逻辑 dump 里。',
  '回灌步骤：1) 新建云服务应用并按原结构建表（含 RLS 策略与 is_admin / is_viewer / admin_backup 等函数）；' +
    '2) 各使用者重新注册，记下邮箱与新旧 user_id 的对应关系；' +
    '3) 把 tables.*[].owner_id 以及 app_members / app_admins 的 user_id 换成新 id；' +
    '4) 按 vehicles → insurance_policies / maintenance_records / fuel_records 的顺序写入' +
    '（这三张对 vehicles 有外键，必须等父表先落地），再补 drivers / app_members / app_admins / app_viewers / app_settings' +
    '（这几张彼此独立，顺序无所谓）；' +
    '5) id 是 bigint 主键，沿用原 id 才能保住保单 / 维保 / 加油记录到车辆的引用关系。',
  'app_viewers 是只读用户名单，只有 email 与备注（不存 user_id）：回灌时直接把 email 原样写回，' +
    '对应的人重新注册后用同一邮箱登录即自动生效；注意表上有 CHECK (email = lower(email))。' +
    '自建线 2.0 起角色真源改成了 app_members.role，这张表在自建线上只作历史留档。',
  '列类型：purchase_date / start_date / expiry_date / service_date / fuel_date 是纯日期串 YYYY-MM-DD；drivers.license_expiry 可为 null（长期有效）或纯日期串；' +
    'drivers.birth_month 也是日期串，固定为当月 1 号（界面只展示到年月）；' +
    'created_at 等带时区的列是 ISO 8601 串，可直接写入 timestamptz。',
]

/** 把服务端吐回的表数据套上元信息，形成一份自解释的备份包 */
export function buildBackup(input: {
  tables: BackupTables
  /** 导出人；字段名跟 AuthUser 对齐，写进包里时换成 user_id */
  user: { id: string; email: string | null } | null
  origin?: string
  now?: Date
}): BackupEnvelope {
  const counts: Record<string, number> = {}
  let total = 0
  for (const [name, rowsList] of Object.entries(input.tables)) {
    counts[name] = rowsList.length
    total += rowsList.length
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exported_at: (input.now ?? new Date()).toISOString(),
    exported_from: input.origin ?? '',
    exporter: input.user ? { user_id: input.user.id, email: input.user.email } : null,
    counts,
    total_rows: total,
    notes: NOTES,
    tables: input.tables,
  }
}

/** 触发浏览器下载一段 JSON 文本（与 xlsx.ts 的下载逻辑同形，但那边是二进制） */
export function downloadJson(fileName: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8',
  })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  // 立刻 revoke 会让部分浏览器来不及取数据，留一点余量
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}

export function backupFileName(stamp = fileStamp()): string {
  return `车队管理系统_全量备份_${stamp}.json`
}
