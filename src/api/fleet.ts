import type { Driver, FuelRecord, InsurancePolicy, MaintenanceRecord, Vehicle } from '../types'
import { affected, db, fail, rows } from './db'

// 错误类型与描述函数集中在 api/db.ts，这里转出以保持既有引用路径不变
export { DataError, describeError } from './db'

const TABLE = {
  vehicles: 'vehicles',
  insurance: 'insurance_policies',
  maintenance: 'maintenance_records',
  drivers: 'drivers',
  fuel: 'fuel_records',
} as const

// ---------------------------------------------------------------- 车辆

export interface VehicleInput {
  plate_no: string
  model: string | null
  site: string
  status: string
  purchase_date: string | null
  note: string | null
  /** 加油卡号（一车一卡）。没有办卡的车留空 */
  fuel_card_no: string | null
  /**
   * 标准油耗，单位 **升/公里**（如 0.12 = 12 升/百公里）。
   * 月度油料的结余靠它：结余(升) = 本期里程 × 标准油耗 − 本期加油量。
   */
  standard_fuel: number | null
}

export function listVehicles(): Promise<Vehicle[]> {
  return rows<Vehicle>(db.from(TABLE.vehicles).select('*').order('created_at', { ascending: false }))
}

export async function createVehicle(input: VehicleInput): Promise<void> {
  // owner_id 一律不传：由 DEFAULT auth.uid() 在服务端填充，RLS 会拒绝伪造的归属
  const { error } = await db.from(TABLE.vehicles).insert({ ...input })
  if (error) fail(error)
}

export function updateVehicle(id: number, input: Partial<VehicleInput>): Promise<boolean> {
  return affected(db.from(TABLE.vehicles).update({ ...input }).eq('id', id).select())
}

/** 批量插入，供 Excel 导入使用。空数组直接返回，不发无谓的请求 */
export async function createVehicles(inputs: VehicleInput[]): Promise<void> {
  if (inputs.length === 0) return
  const { error } = await db.from(TABLE.vehicles).insert(inputs.map((item) => ({ ...item })))
  if (error) fail(error)
}

export function deleteVehicle(id: number): Promise<boolean> {
  return affected(db.from(TABLE.vehicles).delete().eq('id', id).select())
}

// ---------------------------------------------------------------- 保险

export interface InsuranceInput {
  vehicle_id: number | null
  kind: string
  insurer: string | null
  policy_no: string | null
  start_date: string | null
  expiry_date: string
  premium: number | null
  contact: string | null
  note: string | null
}

export function listInsurance(): Promise<InsurancePolicy[]> {
  return rows<InsurancePolicy>(
    db.from(TABLE.insurance).select('*').order('expiry_date', { ascending: true }),
  )
}

export async function createInsurance(input: InsuranceInput): Promise<void> {
  const { error } = await db.from(TABLE.insurance).insert({ ...input })
  if (error) fail(error)
}

export function updateInsurance(id: number, input: Partial<InsuranceInput>): Promise<boolean> {
  return affected(db.from(TABLE.insurance).update({ ...input }).eq('id', id).select())
}

/** 批量插入，供 Excel 导入使用 */
export async function createInsurances(inputs: InsuranceInput[]): Promise<void> {
  if (inputs.length === 0) return
  const { error } = await db.from(TABLE.insurance).insert(inputs.map((item) => ({ ...item })))
  if (error) fail(error)
}

export function deleteInsurance(id: number): Promise<boolean> {
  return affected(db.from(TABLE.insurance).delete().eq('id', id).select())
}

// ---------------------------------------------------------------- 保养维修

export interface MaintenanceInput {
  vehicle_id: number | null
  kind: string
  service_date: string
  odometer_km: number | null
  cost: number | null
  vendor: string | null
  handler: string | null
  /**
   * 轮胎位置（全部 / 前轮 / 后轮）与数量（条）。
   *
   * 只有 `kind = '换胎'` 时才写入有效值；其余类型页面会显式送 `null`
   * —— 换类型后残留的旧值必须在保存时清掉，否则会出现「一条保养记录带着
   * 前轮的位置」，寿命计算就会把保养日期当成轮胎起点。
   */
  tire_position: string | null
  tire_count: number | null
  note: string | null
}

/**
 * 单批取多少行。
 *
 * 服务端（NAS 的 PostgREST / 云服务）都配了单次响应上限 2000 行，
 * 这里取 500 留足余量，也让每一批都不会把移动端的内存顶起来。
 */
const FETCH_BATCH = 500

/**
 * 取保养维修记录。
 *
 * 比「一次 `.select('*')` 拉全库」多做了两件事，都是为了让台账攒到几千条以后还能用：
 *
 * 1. **分批取完，不依赖单次响应**。单次请求超过服务端上限的部分会被**静默丢掉**
 *    —— 页面会显示「共 1999 条」却没有任何报错，这是最难发现的一类错。
 *    这里用 `.range()` 一直取到某一批不足 `FETCH_BATCH` 为止。
 *    调用方拿到的是**全量**，聚合与导出因此不会少算。
 * 2. **可按起始日期收窄**。仪表盘与车辆页要用全量做聚合，走默认（不限）；
 *    维保页默认只取最近 12 个月，移动端首屏不必等全库。
 *
 * ⚠️ 排序必须带 `id` 兜底：只按 `service_date` 排时，同一天的多条记录在两次请求之间
 * 顺序可能不同，分页会**重复或漏掉**行（这类错误只在大数据量下才显形，很难复现）。
 */
export async function listMaintenance(options?: {
  /** YYYY-MM-DD 闭区间下界；不传或传 null 表示不限 */
  since?: string | null
}): Promise<MaintenanceRecord[]> {
  const since = options?.since ?? null
  const all: MaintenanceRecord[] = []

  for (let offset = 0; ; offset += FETCH_BATCH) {
    let query = db
      .from(TABLE.maintenance)
      .select('*')
      .order('service_date', { ascending: false })
      .order('id', { ascending: false })
    if (since) query = query.gte('service_date', since)

    const batch = await rows<MaintenanceRecord>(query.range(offset, offset + FETCH_BATCH - 1))
    all.push(...batch)
    if (batch.length < FETCH_BATCH) return all
  }
}

export async function createMaintenance(input: MaintenanceInput): Promise<void> {
  const { error } = await db.from(TABLE.maintenance).insert({ ...input })
  if (error) fail(error)
}

export function updateMaintenance(id: number, input: Partial<MaintenanceInput>): Promise<boolean> {
  return affected(db.from(TABLE.maintenance).update({ ...input }).eq('id', id).select())
}

/** 批量插入，供 Excel 导入使用 */
export async function createMaintenances(inputs: MaintenanceInput[]): Promise<void> {
  if (inputs.length === 0) return
  const { error } = await db.from(TABLE.maintenance).insert(inputs.map((item) => ({ ...item })))
  if (error) fail(error)
}

export function deleteMaintenance(id: number): Promise<boolean> {
  return affected(db.from(TABLE.maintenance).delete().eq('id', id).select())
}

// ---------------------------------------------------------------- 驾驶员

export interface DriverInput {
  name: string
  /** 出生年月，库里存当月 1 号 */
  birth_month: string | null
  license_type: string
  /** 驾驶证到期日；null = 长期有效，不参与到期提醒 */
  license_expiry: string | null
  /** 入职日期；列表里的「工龄 X年X个月」由它派生，不落库 */
  hire_date: string | null
  note: string | null
}

/** 新登记的排在前面（与车辆管理一致）；到期提醒靠状态筛选与汇总行，不靠排序 */
export function listDrivers(): Promise<Driver[]> {
  return rows<Driver>(db.from(TABLE.drivers).select('*').order('created_at', { ascending: false }))
}

export async function createDriver(input: DriverInput): Promise<void> {
  // owner_id 一律不传：由 DEFAULT auth.uid() 在服务端填充，RLS 会拒绝伪造的归属
  const { error } = await db.from(TABLE.drivers).insert({ ...input })
  if (error) fail(error)
}

export function updateDriver(id: number, input: Partial<DriverInput>): Promise<boolean> {
  return affected(db.from(TABLE.drivers).update({ ...input }).eq('id', id).select())
}

/** 批量插入，供 Excel 导入使用 */
export async function createDrivers(inputs: DriverInput[]): Promise<void> {
  if (inputs.length === 0) return
  const { error } = await db.from(TABLE.drivers).insert(inputs.map((item) => ({ ...item })))
  if (error) fail(error)
}

export function deleteDriver(id: number): Promise<boolean> {
  return affected(db.from(TABLE.drivers).delete().eq('id', id).select())
}

// ---------------------------------------------------------------- 加油记录

/**
 * 加油记录（2.3 起**按月录入**）。
 *
 * 只有这 7 个字段会写库；平均油耗与结余是派生的（见 lib/fuel.ts），
 * 油卡号读车辆档案，都不落库。
 */
export interface FuelInput {
  vehicle_id: number | null
  fuel_date: string
  fuel_type: string
  liters: number | null
  amount: number | null
  odometer_km: number | null
  note: string | null
}

/**
 * 取加油记录。
 *
 * 与 `listMaintenance` 同形（同一个理由）：服务端单次响应有上限，超出部分会被
 * **静默丢掉** —— 页面会显示「共 1999 条」却没有任何报错。这里用 `.range()` 分批取到
 * 某一批不足 `FETCH_BATCH` 为止，调用方拿到的是全量，合计与导出因此不会少算。
 *
 * 改成按月录入后条数本来就少（一辆车一年 12 条），但**照样保留分批** ——
 * 「先照抄同一套、别留一个会在大数据量下静默出错的分支」更省心。
 *
 * ⚠️ 排序必须带 `id` 兜底：只按 `fuel_date` 排时，同一天的多条记录在两次请求之间
 * 顺序可能不同，分页会重复或漏掉行。
 */
export async function listFuel(options?: {
  /** YYYY-MM-DD 闭区间下界；不传或传 null 表示不限 */
  since?: string | null
}): Promise<FuelRecord[]> {
  const since = options?.since ?? null
  const all: FuelRecord[] = []

  for (let offset = 0; ; offset += FETCH_BATCH) {
    let query = db
      .from(TABLE.fuel)
      .select('*')
      .order('fuel_date', { ascending: false })
      .order('id', { ascending: false })
    if (since) query = query.gte('fuel_date', since)

    const batch = await rows<FuelRecord>(query.range(offset, offset + FETCH_BATCH - 1))
    all.push(...batch)
    if (batch.length < FETCH_BATCH) return all
  }
}

/**
 * 取「窗口之前」每辆车最近的一条加油记录 —— 用作分期视图的**上期基线**。
 *
 * 为什么需要：`scope='recent'` 时服务端按 `fuel_date >= since` 过滤，窗口内
 * **最早那一期**的上期若落在窗口外就取不到 ⇒ 它的平均油耗与结余显示「—」，
 * 结余合计也漏掉这一期 ⇒ 数字比「全部年份」口径偏小。
 * 油料页顶部注释承诺的「取数时额外往前多要 1 条」原本只写在注释里、
 * `load` 里并没有实现（只有 `listFuel({ since })`），这个函数就是把它补上。
 *
 * 只对 `vehicleIds` 里出现过的车辆查（窗口内没有记录的车不需要基线），
 * 每车一条、并发发出 —— 车辆数是个位到十位数，`.eq + .lt + limit 1` 是主键级的
 * 小查询，比「把窗口外整段拉回来再在前端挑」省得多。
 *
 * ⚠️ 基线**不进列表**：调用方要把它单独交给 `buildFuelPeriods` 当上期用，
 *    那边只拿它算 prev、不输出（否则「最近 12 个月」的范围里会冒出一条一年前的记录）。
 */
export async function listFuelBaselines(
  before: string,
  vehicleIds: readonly number[],
): Promise<FuelRecord[]> {
  const ids = [...new Set(vehicleIds)]
  const found = await Promise.all(
    ids.map((id) =>
      // 排序口径与 listFuel 一致：fuel_date 倒序、同日取 id 大的
      rows<FuelRecord>(
        db
          .from(TABLE.fuel)
          .select('*')
          .eq('vehicle_id', id)
          .lt('fuel_date', before)
          .order('fuel_date', { ascending: false })
          .order('id', { ascending: false })
          .limit(1),
      ),
    ),
  )
  return found.flat()
}

export async function createFuel(input: FuelInput): Promise<void> {
  // owner_id 一律不传：由 DEFAULT auth.uid() 在服务端填充，RLS 会拒绝伪造的归属
  const { error } = await db.from(TABLE.fuel).insert({ ...input })
  if (error) fail(error)
}

export function updateFuel(id: number, input: Partial<FuelInput>): Promise<boolean> {
  return affected(db.from(TABLE.fuel).update({ ...input }).eq('id', id).select())
}

export function deleteFuel(id: number): Promise<boolean> {
  return affected(db.from(TABLE.fuel).delete().eq('id', id).select())
}
