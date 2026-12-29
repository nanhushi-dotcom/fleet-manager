/** 车辆状态：库里直接存中文值，与其他文本枚举字段风格一致 */
export const VEHICLE_STATUSES = ['正常', '维修', '备用'] as const
export type VehicleStatus = (typeof VEHICLE_STATUSES)[number]
export type InsuranceState = 'active' | 'expiring' | 'expired'

/**
 * 车辆所属站点的**出厂默认名单**。
 *
 * ⚠️ 2.6.4 起真源是 `app_settings.sites`（JSON 字符串数组），由管理员在
 *    「系统管理 → 所属站点」里维护（与 `DEFAULT_MAINTENANCE_VENDORS` / 服务商同一套做法）：
 *   ① 库列的 DEFAULT（迁移 `017_sites.sql` 与本数组保持一致）
 *   ② 前端读不到库时的兜底（`lib/sites.ts` 的 `normalizeSites`）
 * 本数组只在这两处当「出厂值」用，**界面一律读运行时名单**。
 *
 * ⚠️ 顺序有意义：第 0 项 = 新建车辆的默认站点、仪表盘分列的第一列
 *    （用户 2026-10-20 拍板：本部在前、太白湖在后）。
 */
export const DEFAULT_VEHICLE_SITES: string[] = ['本部院区', '太白湖院区']

/**
 * 所属站点的标识色。
 *
 * 键是站点的**字面值**（库里就是这么存的），值是 styles.css 里的 badge 修饰类。
 *
 * ⚠️ 色相与车辆状态（ok 绿 / warn 橙 / info 蓝）**刻意错开** —— 车辆列表里
 *    「所属站点」和「状态」是相邻两列，配色撞了反而更难区分。
 * ⚠️ 站点列在库里是**自由文本**（没有 CHECK 约束），直接改库、或将来新增站点，
 *    都可能出现这张表以外的值；查不到就落到灰色的 muted 兜底，不会渲染崩。
 */
export const VEHICLE_SITE_TONE: Record<string, string> = {
  本部院区: 'site-1',
  太白湖院区: 'site-2',
}

export interface Vehicle {
  id: number
  owner_id: string
  plate_no: string
  model: string | null
  /** 所属站点：库里是自由文本，运行时名单在 `app_settings.sites`（不在名单的值照常显示） */
  site: string
  status: VehicleStatus
  purchase_date: string | null
  note: string | null
  created_at: string
  /**
   * 加油卡号（一车一卡）。
   *
   * 卡号是**车辆的属性**：油料页只读它（按月录入不再往记录上抄一份卡号，
   * 少一份可能过期的副本）。列表与导出直接显示这里的最新卡号。
   * 不是每辆车都办了卡（临时车、外借车），所以可空。
   */
  fuel_card_no: string | null
  /**
   * 标准油耗，单位 **升/公里**（如 `0.12` = 12 升/百公里）。
   *
   * 用户 2026-10-14 指定的格式就是「XX升/公里」。它在月度油料里用来算结余：
   *   标准应耗(升) = 本期里程 × standard_fuel
   *   结余(升)     = 标准应耗 − 本期实际加油量      （正 = 省油，负 = 超支）
   * 可空：没设标准的车只显示平均油耗、不显示结余（界面写「未设标准油耗」）。
   */
  standard_fuel: number | null
}

export interface InsurancePolicy {
  id: number
  owner_id: string
  vehicle_id: number | null
  kind: string
  insurer: string | null
  policy_no: string | null
  start_date: string | null
  expiry_date: string
  premium: number | null
  contact: string | null
  note: string | null
  created_at: string
}

export interface MaintenanceRecord {
  id: number
  owner_id: string
  vehicle_id: number | null
  /** 类型：保养 / 维修 / 年检 / 事故 / 换胎（自由文本，库里无 CHECK） */
  kind: string
  service_date: string
  odometer_km: number | null
  cost: number | null
  vendor: string | null
  /** 经办人 */
  handler: string | null
  /**
   * 轮胎位置：`全部` / `前轮` / `后轮`，**只在 `kind = '换胎'` 时有意义**。
   *
   * ⚠️「全部」是**覆盖范围**，不是并列的第三项 —— 它同时重置前轮与后轮两条寿命线。
   * 其余类型（保养 / 年检…）这一列留空或留在默认值都可以，页面不显示、寿命也不看。
   */
  tire_position?: string | null
  /** 轮胎数量（条），只对换胎有意义；可空 */
  tire_count?: number | null
  note: string | null
  created_at: string
}

/**
 * 加油记录（2026-10-14 / 2.1 油料管理；**2.3 起改为按月录入**）。
 *
 * ⚠️ **一条记录 = 某车某月的加油汇总**，不是每次加油一条 ——
 * 用户线下用纸质记录，每个月录一次。所以字段收敛成
 * 「车号 + 日期 + 油种 + 当前里程 + 加油量 + 总金额 + 备注」。
 *
 * 两个派生量**不落库**（与「年龄/工龄」同一原则：口径调整不用回填历史）：
 *   平均油耗(升/公里) = 本期加油量 ÷ 本期里程
 *   结余(升)          = 本期里程 × 车辆标准油耗 − 本期加油量
 * 「本期里程」= 本次读数 − 同一辆车上一期的读数（见 lib/fuel.ts）。
 *
 * 油卡号也**不在本表**：一律读车辆档案的 `vehicles.fuel_card_no`
 * （按月录入，换卡的历史差异没有保留价值，少一份可能过期的副本）。
 *
 * 表里**没有任何 CHECK 约束** —— 与 `vehicles.site`、`maintenance_records.kind` 同一风格：
 * 库里存自由文本，下拉选项只在前端给（`FUEL_TYPES`，只有柴油 / 汽油两类）。
 * 迁移 010 已把历史标号（92#汽油 / 0#柴油 …）归一到这两个词；不加约束是为了
 * 「临时加一桶散装油」这类边角情况不会被卡死。
 * `fuel_type` 的**库默认值是「柴油」**（用户 2026-10-14 定的，迁移 012 改的），
 * 与前端 `FUEL_DEFAULT` 一致。
 */
export interface FuelRecord {
  id: number
  owner_id: string
  vehicle_id: number | null
  /** 结算日期：每月录一次，填该月月末（或纸质表上的日期） */
  fuel_date: string
  /** 油种：库里现在只有「柴油 / 汽油」两类（历史标号已归一），默认柴油 */
  fuel_type: string
  /** 本期加油量（升） */
  liters: number | null
  /** 本期总金额（元） */
  amount: number | null
  /**
   * 期末里程表读数 —— **平均油耗与结余的地基**。
   * 缺失、或比上一期还小的记录算不出本期里程（显示「—」，不当作 0 参与运算）。
   */
  odometer_km: number | null
  note: string | null
  created_at: string
}

/** 驾驶员档案 */
export interface Driver {
  id: number
  owner_id: string
  name: string
  /**
   * 出生年月。库里是 date 列，固定存当月 1 号；界面只展示到月。
   * 之所以不存 text：date 列在库里可排序、可比较，将来要做「按年龄段统计」不用改写。
   */
  birth_month: string | null
  /** 准驾车型（A1/A2/C1…）。用 string 而不是联合类型：库里可能存着列表之外的历史值 */
  license_type: string
  /**
   * 驾驶证到期日；**null = 长期有效**。
   * 换证后核发标注「长期」的驾驶证没有具体到期日：列表与导出显示「长期」，
   * 派生状态恒为「有效」，所有到期提醒（仪表盘卡片 / 每日企微推送）按日期比较
   * 对 NULL 天然不命中，不需要任何特判。
   */
  license_expiry: string | null
  /**
   * 入职时间。列表里按「已满 X 年 X 个月」展示（与年龄、车龄同一套算法），
   * 所以要的是**入职那个日期**，不是工龄数字 —— 工龄是派生的、不落库。
   */
  hire_date: string | null
  note: string | null
  created_at: string
}

export const VEHICLE_STATUS_LABEL: Record<VehicleStatus, string> = {
  正常: '正常',
  维修: '维修',
  备用: '备用',
}

/**
 * 保养维修的类型。
 *
 * ⚠️ **第一个是新建表单的默认类型**（页面上 `EMPTY_FORM.kind` 用的是 `MAINTENANCE_KINDS[0]`），
 * 也是导入模板里「留空时的默认值」。往数组里加值请**追加到末尾**，别插到最前面。
 *
 * `'换胎'` 是用户 2026-10-14 拍板的类型名（不叫「更换轮胎」，与其余四项都是 2 字更整齐）。
 * 它同时是一个「功能开关」：只有这个类型会显示轮胎位置 / 数量字段，也只有它参与
 * 仪表盘的轮胎寿命计算（见 lib/tires.ts 的 `TIRE_KIND`）。
 */
export const MAINTENANCE_KINDS = ['保养', '维修', '年检', '事故', '换胎'] as const

/**
 * 保养维修类型的标识色。
 *
 * 与 `VEHICLE_SITE_TONE`（站点）、`TONE_BY_VALUE`（状态）**各用一张表** ——
 * 三者的取值域不重叠，共用一张迟早互相踩到。类型徽标会出现在维保台账、
 * 仪表盘「最近维保记录」这些列表里，同一屏上可能同时有站点徽标与状态徽标，
 * 所以色调也刻意错开（换胎用紫、年检用青绿，都不与绿/橙/蓝/红重复）。
 *
 * 值是 CSS 里的色调类（`.badge.kind-1` … `.badge.kind-5`），定义在 `src/styles.css`。
 * 库里 `kind` 是**自由文本、无 CHECK 约束**（与 `vehicles.site` 同一风格），
 * 认不出的值在组件里落灰色兜底，不会变成无色块。
 *
 * ⚠️ 颜色与类型的对应关系是**人肉约定**（保养最「平」、事故最「重」），
 * 改色前先看一眼 README 的模块表，别把「事故」改成绿色。
 */
export const MAINTENANCE_KIND_TONE: Record<string, string> = {
  保养: 'kind-1', // 蓝：例行养护，中性
  维修: 'kind-2', // 橙：故障送修，要留意
  年检: 'kind-3', // 青绿：例行合规
  事故: 'kind-4', // 红：最重
  换胎: 'kind-5', // 紫：2.4 新增，紫是整站唯一留给它的色
}

/**
 * 「换胎」这个类型名在代码里的**唯一出处**。
 *
 * 用带类型的常量而不是到处写字符串字面量：两个模块要靠它判断「这一条是不是换胎」，
 * 哪天用户想改名，改这里一处就能让 TS 报出所有引用的位置。
 */
export const TIRE_KIND: (typeof MAINTENANCE_KINDS)[number] = '换胎'

/**
 * 轮胎位置的下拉选项。
 *
 * ⚠️ **数组顺序有意义**：第一位是新建表单的默认值（`TIRE_POSITION_DEFAULT`），
 * 也是下拉框第一项，**还必须与库里 `maintenance_records.tire_position` 的 DEFAULT 一致**。
 * 用户 2026-10-14 原话是「下拉框分为前轮，后轮，全部，**默认全部**」——
 * 把「全部」提到第一位，是为了让「默认值 = 数组第一项」这条规矩继续成立
 * （油种那边也是这么处理的）。实际换胎也多是四条一起换，放第一位更顺手。
 *
 * ⚠️ 但**它不等于寿命计算的两个轮位** —— 那是 `lib/tires.ts` 的 `TIRE_AXLES`。
 * 后者只有前轮 / 后轮，因为「全部」是覆盖范围而不是一个可以单独盯的轮位。
 */
export const TIRE_POSITIONS = ['全部', '前轮', '后轮'] as const

export type TirePosition = (typeof TIRE_POSITIONS)[number]

/** 新建换胎记录时的默认位置（= 下拉第一项 = 库默认值，三处必须一致） */
export const TIRE_POSITION_DEFAULT: TirePosition = TIRE_POSITIONS[0]

/**
 * 油种下拉选项（2026-10-14 / 2.1 油料管理；**2.3 收敛为两类**）。
 *
 * 用户 2026-10-14：「油种类只需要汽油和柴油两个类别」——
 * 按月录入后不再细分标号（92#/95#/0#/-10# 这类）。
 * 与库里一致：**不加 CHECK 约束**；列表之外的历史值照样能存、能显示
 * （页面的下拉会把现有值补进选项，编辑老数据不会变成空白）。
 *
 * ⚠️ **这个数组的顺序有意义**：第一位是**新建表单的默认油种**（见 `FUEL_DEFAULT`），
 * 也是下拉框里的第一项。用户 2026-10-14 要求默认改成**柴油**（车队以柴油车为主），
 * 所以柴油排前面；改顺序前先确认这不是无意中改了默认值。
 * **库侧的 `fuel_records.fuel_type` DEFAULT 必须与它一致** ——
 * 三处（本数组 / `FUEL_DEFAULT` / 迁移 012）任一漂移都会让「前端默认」与
 * 「库里默认」对不上，排查时只能看到「新建的记录油种莫名其妙变了」。
 */
export const FUEL_TYPES = ['柴油', '汽油'] as const

export type FuelType = (typeof FUEL_TYPES)[number]

/** 新建记录时的默认油种（= 下拉第一项 = 库默认值，三处必须一致） */
export const FUEL_DEFAULT: FuelType = FUEL_TYPES[0]

/**
 * 服务商下拉的**出厂默认值** —— ⚠️ 它**不是**运行时的真源。
 *
 * 2.5.0 起真源是 `app_settings.vendors`（JSON 字符串数组），由管理员在
 * 「系统管理 → 服务商」里增删排序；前端进维保页时现拉（`api/settings.ts`）。
 * 这个常量只在三处还有用：
 *   ① 库列的 DEFAULT（迁移 `014_vendors.sql` 与本数组保持一致）
 *   ② 读取失败 / 名单为空时的兜底（下拉框整个空白比沿用旧默认值糟得多）
 *   ③ 导入模板里「服务商」列的示例值
 * ⇒ **要加一家服务商请去系统管理页，改这里不会影响已经跑起来的系统。**
 */
export const DEFAULT_MAINTENANCE_VENDORS: string[] = ['济宁圣德汽车维修服务有限公司']

export const INSURANCE_KINDS = ['交强险', '商业险'] as const

/** 准驾车型下拉选项，后续有需要再往下追加 */
export const DRIVER_LICENSE_TYPES = ['A1', 'A2', 'A3', 'B1', 'B2', 'C1'] as const

/** 驾驶证到期提醒阈值（天），与保险同口径：不足这个天数即视为「即将到期」 */
export const LICENSE_WARN_DAYS = 30

/** 到期类状态的中文标签：保单与驾驶证共用同一套派生状态 */
export const EXPIRY_STATE_LABEL: Record<InsuranceState, string> = {
  active: '有效',
  expiring: '即将到期',
  expired: '已过期',
}

/** 旧名，保单页一直用它，保留以免大面积改动 */
export const INSURANCE_STATE_LABEL = EXPIRY_STATE_LABEL

/** 距到期不足这个天数即视为「即将到期」 */
export const INSURANCE_WARN_DAYS = 30

/** 由剩余天数派生保单状态；daysLeft 为 null 表示到期日缺失，按有效处理 */
export function insuranceState(daysLeft: number | null): InsuranceState {
  if (daysLeft === null) return 'active'
  if (daysLeft < 0) return 'expired'
  if (daysLeft <= INSURANCE_WARN_DAYS) return 'expiring'
  return 'active'
}

/**
 * 车辆列表里那行的保险剩余文案。
 * days 为 null 表示这辆车没有可用的保单（未投保，或到期日缺失）。
 */
export function insuranceDaysLabel(days: number | null): string {
  if (days === null) return '未投保'
  if (days < 0) return `保险已过期 ${-days} 天`
  return `保险剩余 ${days} 天`
}

/**
 * 驾驶证到期状态。
 *
 * 派生规则与 insuranceState() 同构，但阈值用独立的 LICENSE_WARN_DAYS ——
 * 换证提醒和保险续保是两件事，将来要分开调不会互相牵连。
 */
export function licenseState(daysLeft: number | null): InsuranceState {
  if (daysLeft === null) return 'active'
  if (daysLeft < 0) return 'expired'
  if (daysLeft <= LICENSE_WARN_DAYS) return 'expiring'
  return 'active'
}

/** 驾驶员列表里那行的到期文案。days 为 null 表示长期有效（不参与到期提醒） */
export function licenseDaysLabel(days: number | null): string {
  if (days === null) return '长期有效'
  if (days < 0) return `已过期 ${-days} 天`
  return `剩 ${days} 天`
}

/* ------------------------------------------------------------------ 账号角色
 *
 * 2026-10-13 用户体系改造起，权限从「按 owner_id 隔离」改成「按角色授权」。
 * 这里的三个值与数据库的 app_members_role_check 必须逐字一致 ——
 * 服务端的 is_admin() / is_viewer() 也是按这三个值判的。
 */

export const ROLES = ['admin', 'editor', 'viewer'] as const
export type Role = (typeof ROLES)[number]

export const ROLE_LABEL: Record<Role, string> = {
  admin: '管理员',
  editor: '录入员',
  viewer: '只读',
}

/** 角色徽标配色，与 ui.tsx 的 TONE_BY_VALUE 用同一套色名 */
export const ROLE_TONE: Record<Role, string> = {
  admin: 'info',
  editor: 'ok',
  viewer: 'muted',
}

/** 角色的一句话说明，给管理员在建号 / 改角色时看 */
export const ROLE_HINT: Record<Role, string> = {
  admin: '可管理全部数据与账号（系统管理入口）',
  editor: '可查看全部数据并录入；只能改删自己录的',
  viewer: '只能查看全部数据，不能新增或修改',
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value)
}

/** 由角色派生「是不是只读」——与前端原有的 isViewer 门禁同一口径 */
export function isViewerRole(role: Role | null | undefined): boolean {
  return role === 'viewer'
}

/* ------------------------------------------------------------------ 审计日志 */

/** 动作类型 → 中文。表里存英文 token，界面上一律显示中文 */
export const AUDIT_ACTION_LABEL: Record<string, string> = {
  insert: '新增',
  update: '修改',
  delete: '删除',
  login: '登录',
  login_failed: '登录失败',
  password_change: '修改密码',
  password_reset: '重置密码',
  user_create: '新建账号',
  user_disable: '停用账号',
  user_enable: '启用账号',
  role_change: '变更角色',
  name_change: '改名',
}

/** 审计里出现的表名 → 中文 */
export const AUDIT_TABLE_LABEL: Record<string, string> = {
  vehicles: '车辆',
  drivers: '驾驶员',
  insurance_policies: '保单',
  maintenance_records: '保养维修',
  fuel_records: '加油记录',
  attachments: '附件',
  app_users: '账号',
  app_members: '用户档案',
}

/**
 * 审计明细里的列名 → 中文。
 *
 * 库里的 changes 用的是**原始列名**（触发器逐字段比对时拿到的就是列名），
 * 直接显示会变成「plate_no 鲁H12345 → 鲁H54321」，没人看得懂。
 * 故意不做成「按表区分」的二维结构：列名在五张业务表之间不冲突（kind 在保单里是
 * 险种、在维保里是类型，统一显示成「类型」两边都读得通），
 * 一张平表更好维护，漏了字段也只是退回原始列名，不会显示错。
 */
export const AUDIT_FIELD_LABEL: Record<string, string> = {
  // 各表通用
  note: '备注',
  owner_id: '录入人',
  created_at: '创建时间',
  updated_at: '更新时间',
  // 车辆
  plate_no: '车牌号',
  model: '车型',
  status: '状态',
  purchase_date: '购置日期',
  site: '所属站点',
  // 驾驶员
  name: '姓名',
  birth_month: '出生年月',
  license_type: '准驾车型',
  license_expiry: '驾驶证到期',
  hire_date: '入职时间',
  // 保单 / 维保共有的
  vehicle_id: '所属车辆',
  kind: '类型',
  // 保单独有
  insurer: '保险公司',
  policy_no: '保单号',
  start_date: '起保日期',
  expiry_date: '到期日期',
  premium: '保费',
  contact: '联系人',
  phone: '联系电话',
  // 维保独有
  service_date: '日期',
  odometer_km: '里程',
  cost: '费用',
  vendor: '维修厂',
  handler: '经办人',
  tire_position: '轮胎位置',
  tire_count: '轮胎数量',
  // 加油记录独有（2.1；2.3 起按月录入）—— kind 在保单里是险种、在维保里是类型，
  // 这里 fuel_type 单列一个
  fuel_date: '结算日期',
  fuel_type: '油种',
  liters: '加油量',
  amount: '总金额',
  fuel_card_no: '油卡号',
  standard_fuel: '标准油耗',
  // 附件
  target_table: '挂靠对象',
  target_id: '挂靠记录',
  file_name: '文件名',
  mime_type: '文件类型',
  size_bytes: '文件大小',
  // 账号 / 用户档案
  display_name: '姓名',
  role: '角色',
  active: '状态',
  driver_id: '关联驾驶员',
}

/** 动作 → 徽标色，让日志列表一眼能扫出「危险动作」 */export function auditActionTone(action: string): string {
  if (action === 'delete' || action === 'login_failed' || action === 'user_disable') return 'danger'
  if (action === 'insert' || action === 'user_create' || action === 'login') return 'ok'
  if (action === 'update' || action === 'role_change' || action === 'name_change') return 'warn'
  return 'info'
}
