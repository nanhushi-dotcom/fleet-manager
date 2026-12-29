/**
 * 四个模块的 Excel 导入模板定义。
 *
 * 刻意放在这里而不是页面组件里：① 列定义只留一份，模板、校验、说明文字不会各写各的
 * ② 这个文件零网络、零 React 依赖，单测可以直接加载它生成真实模板再校验
 * ③ 页面只管把 bulk / single 两个写入函数补上。
 */
import {
  buildTemplateNotes,
  optionalDate,
  optionalMonth,
  optionalNumber,
  optionalText,
  requiredDate,
  requiredText,
  type ImportColumn,
} from './import'
import { todayISO } from './format'
import { tireCountForPosition } from './tires'
import { buildXlsx } from './xlsx'
import type { DriverInput, InsuranceInput, MaintenanceInput, VehicleInput } from '../api/fleet'
import {
  DEFAULT_MAINTENANCE_VENDORS,
  DRIVER_LICENSE_TYPES,
  INSURANCE_KINDS,
  MAINTENANCE_KINDS,
  TIRE_KIND,
  TIRE_POSITION_DEFAULT,
  TIRE_POSITIONS,
  DEFAULT_VEHICLE_SITES,
  VEHICLE_STATUSES,
  type Vehicle,
} from '../types'

/** 表头文案、文件名与说明 —— 页面与单测共用的那一半 */
export interface ImportTemplate<T> {
  /** 模块名，出现在标题里，如「车辆」 */
  label: string
  /** 模板文件名，如「车辆导入模板」 */
  templateName: string
  /** 模板主工作表的名称 */
  sheetName: string
  /** 写进「填表说明」尾部的额外说明 */
  extraNotes?: string[]
  columns: ImportColumn<T>[]
  /**
   * 行级后处理（可选）：逐列解析完后、判定这行合格之前调用一次。
   *
   * 用途只有一个 —— 抹平「同一条业务数据在不同写入路径下的表示差异」。
   * 逐个单元格的 `parse` 看不到整行，做不了这种判断。
   * 例如维保的轮胎两列：表单保存时非换胎行显式写 `null`，而列解析留空会给默认值
   * —— 不统一的话，「导出 → 再导入」会判不出重复（详见 maintenanceImportTemplate 里的注释）。
   *
   * ⚠️ 会被调用不止一次（解析时一次、去重比对两侧各一次） ⇒ **必须幂等**。
   */
  finalize?: (data: T) => T
}

/** 模板定义 + 写入函数 = 页面实际使用的导入规格 */
export interface ImportSpec<T> extends ImportTemplate<T> {
  /** 批量写入（失败时引擎会自动退化成逐条重试以定位行号） */
  bulk: (items: T[]) => Promise<void>
  /** 单条写入 */
  single: (item: T) => Promise<void>
  /**
   * 取「系统里已有的记录」，供导入时跳过整行相同的重复数据（2.6 起）。
   *
   * ⚠️ 必须返回**全量**，不能拿列表页已经加载的那份交差 ——
   *    维保页默认只取最近 12 个月，用它比对会把更早的重复行放进来。
   * ⚠️ 只在用户点了「确认导入」之后才调用，且取不到时降级成只做文件内去重，
   *    不因为这个接口失败就挡住整个导入。
   */
  existing?: () => Promise<unknown[]>
}

/** 车牌号 → 车辆 的映射，保单与维保靠它把用户填的车牌换成外键 */
export type VehicleByPlate = Map<string, Vehicle>

/**
 * 由模板定义生成 .xlsx 字节流。
 *
 * 主表**只有表头行**：放一行示例看着直观，但用户忘了删就会多导入一条假数据。
 * 示例值与每列的填写要求全部落在「填表说明」工作表，由列定义自动推导，
 * 这样说明文字永远不会和代码里的校验规则对不上。
 */
export function buildTemplateWorkbook<T>(template: ImportTemplate<T>): Uint8Array {
  return buildXlsx({
    sheetName: template.sheetName,
    columns: template.columns.map((col) => ({
      header: col.header,
      width: col.width ?? 16,
      value: () => '',
    })),
    rows: [] as unknown[],
    notes: buildTemplateNotes(template.columns, template.extraNotes),
  })
}

/* ---------------------------------------------------------------- 车辆 */

export function vehicleImportTemplate(): ImportTemplate<VehicleInput> {
  return {
    label: '车辆',
    templateName: '车辆导入模板',
    sheetName: '车辆',
    extraNotes: [
      '列的顺序可以调整，多出来的列会被忽略；表头文字必须与上表一致。',
      '导入时**自动跳过整行完全相同的数据**：与系统里已有记录一致的、以及同一份文件里重复的，都只保留一条。',
      '判定看的是整行所有列 —— 只要有一列不同就算两条记录。所以同一辆车换一个备注重新登记，仍会各写一条，请自行核对。',
    ],
    columns: [
      {
        key: 'plate_no',
        header: '车牌号',
        required: true,
        width: 16,
        parse: requiredText,
        example: '鲁H·12345',
      },
      { key: 'model', header: '车型', width: 20, parse: optionalText, example: '江铃全顺' },
      {
        key: 'fuel_card_no',
        header: '油卡号',
        // 表头与车辆台账导出文件里的一致 ⇒ 「导出 → 改一改 → 导回来」这条路走得通
        width: 20,
        parse: optionalText,
        example: '1000 0000 0000 0000',
        note: '一车一卡；没有办卡留空',
      },
      {
        key: 'standard_fuel',
        header: '标准油耗 (升/公里)',
        // 表头与导出文件一致（同上）。⚠️ 单位是**升/公里**，
        // 填 0.12 而不是 12 —— 12 会被当成「12 升/公里」算，结余会离谱
        width: 18,
        parse: optionalNumber,
        example: '0.12',
        note: '单位是升/公里（0.12 = 12 升/百公里）；留空则该车不显示结余',
      },
      {
        key: 'site',
        header: '所属站点',
        width: 12,
        options: DEFAULT_VEHICLE_SITES,
        // 留空走默认站点，与新增表单里的默认值保持一致
        parse: (raw) => optionalText(raw) ?? DEFAULT_VEHICLE_SITES[0],
        example: DEFAULT_VEHICLE_SITES[0],
        note: `留空默认「${DEFAULT_VEHICLE_SITES[0]}」`,
      },
      {
        key: 'status',
        header: '状态',
        width: 10,
        options: VEHICLE_STATUSES,
        parse: (raw) => optionalText(raw) ?? VEHICLE_STATUSES[0],
        example: VEHICLE_STATUSES[0],
        note: `留空默认「${VEHICLE_STATUSES[0]}」`,
      },
      { key: 'purchase_date', header: '购置日期', width: 12, parse: optionalDate, example: '2020-06-15' },
      { key: 'note', header: '备注', width: 30, parse: optionalText, example: '车况、责任人等' },
    ],
  }
}

/* ---------------------------------------------------------------- 保单 */

export function insuranceImportTemplate(vehicleByPlate: VehicleByPlate): ImportTemplate<InsuranceInput> {
  return {
    label: '保单',
    templateName: '保单导入模板',
    sheetName: '保单',
    extraNotes: [
      '列的顺序可以调整，多出来的列会被忽略；表头文字必须与上表一致。',
      '「车牌号」必须是在「车辆管理」里已登记的车牌，否则该行会被判错。',
      '保单号建议把整列设置为「文本」格式，避免 Excel 把长数字转成科学计数法。',
    ],
    columns: [
      {
        key: 'vehicle_id',
        header: '车牌号',
        required: true,
        width: 16,
        parse: (raw) => {
          const plate = requiredText(raw)
          const found = vehicleByPlate.get(plate)
          if (!found) {
            throw new Error(`找不到车牌号为「${plate}」的车辆，请先在「车辆管理」里登记该车`)
          }
          return found.id
        },
        example: '鲁H·12345',
      },
      {
        key: 'kind',
        header: '险种',
        width: 14,
        options: INSURANCE_KINDS,
        parse: (raw) => optionalText(raw) ?? INSURANCE_KINDS[0],
        example: INSURANCE_KINDS[0],
        note: `留空默认「${INSURANCE_KINDS[0]}」`,
      },
      { key: 'insurer', header: '保险公司', width: 20, parse: optionalText, example: '人保' },
      {
        key: 'policy_no',
        header: '保单号',
        width: 26,
        parse: optionalText,
        example: '00881234567890123456',
        note: '整列设为文本，避免被转成科学计数法',
      },
      { key: 'start_date', header: '起保日', width: 12, parse: optionalDate, example: '2026-01-01' },
      {
        key: 'expiry_date',
        header: '到期日',
        required: true,
        width: 12,
        parse: requiredDate,
        example: '2026-12-31',
      },
      { key: 'premium', header: '保费 (元)', width: 12, parse: optionalNumber, example: '3850.00' },
      {
        key: 'contact',
        header: '联系人 / 电话',
        aliases: ['联系人/电话'],
        width: 20,
        parse: optionalText,
        example: '王经理 13800000000',
      },
      { key: 'note', header: '备注', width: 30, parse: optionalText, example: '三者险 100 万，含不计免赔' },
    ],
  }
}

/* ---------------------------------------------------------------- 保养维修 */

export function maintenanceImportTemplate(vehicleByPlate: VehicleByPlate): ImportTemplate<MaintenanceInput> {
  return {
    label: '保养维修记录',
    templateName: '保养维修导入模板',
    sheetName: '保养维修',
    extraNotes: [
      '列的顺序可以调整，多出来的列会被忽略；表头文字必须与上表一致。',
      '「车牌号」必须是在「车辆管理」里已登记的车牌，否则该行会被判错。',
      '同一辆车同一天可以有多条记录（既保养又维修），不会互相覆盖。',
      `「轮胎位置」「轮胎数量」只在类型 =「${TIRE_KIND}」时填写；其余类型留空即可。`,
      '导入时自动跳过整行完全相同的数据（与系统里已有记录一致的、同一份文件里重复的都只保留一条）。',
    ],
    /**
     * 把一行归一到**统一的表示**，两侧都用它（导入解析出来的行 + 库里读出来的记录）。
     *
     * 为什么必须做：同一条业务数据在不同写入路径下有两种存法，不去重时看不出来，
     * 一去重就暴露成「同一条记录被判成两条」：
     *   - `tire_position`：表单保存非换胎时显式写 `null`，而列解析留空会给默认值「全部」
     *   - `tire_count`：老数据（2.4 那版导入写进去的）是 `null`，表单写的是 2 / 4
     * 「导出 → 改一改 → 再导入」正是最需要判重的场景（导出的表格里，非换胎行这两列是空的，
     * 数量列则被 `tireCountOf` 补成了 4），不归一就会整批重复写入。
     *
     * 顺带把「非换胎却带着轮胎值」这种脏行清干净 —— 与其让它在列表里显示成
     * 「保养 · 全部 · 4 条」，不如落库时就不留。
     */
    finalize: (row) => {
      if (row.kind !== TIRE_KIND) return { ...row, tire_position: null, tire_count: null }
      // 换胎行：位置留空按「全部」，条数没填就按位置派生（与表单保存时算出来的数一致）
      const position = row.tire_position ?? TIRE_POSITION_DEFAULT
      return {
        ...row,
        tire_position: position,
        tire_count: row.tire_count ?? tireCountForPosition(position),
      }
    },
    columns: [
      {
        key: 'service_date',
        header: '日期',
        required: true,
        // 这一列刻意做成必填：静默按导入当天记账，会让保养周期与里程的趋势推算全错
        width: 12,
        parse: requiredDate,
        example: todayISO(),
        note: '保养/维修实际发生的日期',
      },
      {
        key: 'vehicle_id',
        header: '车牌号',
        required: true,
        width: 16,
        parse: (raw) => {
          const plate = requiredText(raw)
          const found = vehicleByPlate.get(plate)
          if (!found) {
            throw new Error(`找不到车牌号为「${plate}」的车辆，请先在「车辆管理」里登记该车`)
          }
          return found.id
        },
        example: '鲁H·12345',
      },
      {
        key: 'kind',
        header: '类型',
        width: 8,
        options: MAINTENANCE_KINDS,
        parse: (raw) => optionalText(raw) ?? MAINTENANCE_KINDS[0],
        example: MAINTENANCE_KINDS[0],
        note: `留空默认「${MAINTENANCE_KINDS[0]}」`,
      },
      // 轮胎两列紧跟「类型」：它们只在类型 =「换胎」时有意义，挨着放一眼能看出关联。
      // 表头与「导出 Excel」里的两列完全一致 ⇒「导出 → 改一改 → 导回来」走得通。
      {
        key: 'tire_position',
        header: '轮胎位置',
        width: 12,
        options: TIRE_POSITIONS,
        // 留空走「全部」，与新增表单的默认值、库里的 DEFAULT 三处一致。
        // ⚠️「全部」是覆盖前轮 + 后轮，不是并列的第三项，别在寿命计算里把它当成一个轮位。
        parse: (raw) => optionalText(raw) ?? TIRE_POSITION_DEFAULT,
        example: TIRE_POSITION_DEFAULT,
        note: `仅类型「${TIRE_KIND}」填写；留空默认「${TIRE_POSITION_DEFAULT}」`,
      },
      {
        key: 'tire_count',
        header: '轮胎数量',
        width: 10,
        parse: optionalNumber,
        example: '4',
        // 界面上这一格是**只读的**（按位置自动带出），导入是唯一的例外入口 ——
        // 留空最省事：列表/导出/表单三处都会按位置补上（前/后轮 2、全部 4）
        note: `仅类型「${TIRE_KIND}」填写，单位：条；留空按位置自动补（前轮/后轮 2、全部 4）`,
      },
      { key: 'odometer_km', header: '里程 (km)', width: 12, parse: optionalNumber, example: '86000' },
      { key: 'cost', header: '费用 (元)', width: 12, parse: optionalNumber, example: '1280.00' },
      {
        key: 'vendor',
        header: '服务商',
        width: 22,
        // 导入是**自由文本**，不再校验是否在下拉名单里：名单由管理员在系统管理里维护、
        // 随时会变，导入的往往是历史台账，卡在名单上只会逼人先去改配置。
        // 不在名单里的值照样入库，编辑那条记录时前端会把它临时补进下拉（见 lib/vendors.ts）。
        parse: optionalText,
        example: DEFAULT_MAINTENANCE_VENDORS[0],
        note: '写全称；下拉名单在「系统管理 → 服务商」里维护，导入不受该名单限制',
      },
      { key: 'handler', header: '经办人', width: 12, parse: optionalText, example: '李强' },
      { key: 'note', header: '项目', width: 30, parse: optionalText, example: '更换机油机滤' },
    ],
  }
}

/* ---------------------------------------------------------------- 驾驶员 */

export function driverImportTemplate(): ImportTemplate<DriverInput> {
  return {
    label: '驾驶员',
    templateName: '驾驶员导入模板',
    sheetName: '驾驶员',
    extraNotes: [
      '列的顺序可以调整，多出来的列会被忽略；表头文字必须与上表一致。',
      '「出生年月」「入职时间」留空不影响导入。',
      '导入时**自动跳过整行完全相同的数据**：与系统里已有记录一致的、以及同一份文件里重复的，都只保留一条。',
      '但系统**不按姓名判重** —— 同名同生日的两位驾驶员是两个人，只要出生年月、准驾车型等有一列不同就会各自写入，请自行核对。',
    ],
    columns: [
      {
        key: 'name',
        header: '姓名',
        required: true,
        width: 14,
        parse: requiredText,
        example: '张伟',
        note: '与驾驶证一致',
      },
      {
        key: 'birth_month',
        header: '出生年月',
        width: 14,
        parse: optionalMonth,
        example: '1980-05',
        note: '填到月份即可，写成 1980-05-01 也能识别',
      },
      {
        key: 'license_type',
        header: '准驾车型',
        width: 12,
        options: DRIVER_LICENSE_TYPES,
        // 留空走默认值，与新增表单里的默认选项一致
        parse: (raw) => optionalText(raw) ?? DRIVER_LICENSE_TYPES[0],
        example: DRIVER_LICENSE_TYPES[0],
        note: `留空默认「${DRIVER_LICENSE_TYPES[0]}」`,
      },
      {
        key: 'hire_date',
        header: '入职时间',
        // 「入职日期」是导出文件里的叫法，作为别名认下来，导出的台账改一改就能导回来
        aliases: ['入职日期'],
        width: 14,
        parse: optionalDate,
        example: '2020-03-01',
      },
      {
        key: 'license_expiry',
        header: '驾驶证到期时间',
        aliases: ['驾驶证到期日'],
        width: 16,
        // 填「长期」（或留空）= 长期有效，入库为 null；其余值仍按日期严格解析
        parse: (raw) => {
          const text = optionalText(raw)
          if (text === null || text.includes('长期')) return null
          return requiredDate(raw)
        },
        example: '2027-06-30',
        note: '填「长期」或留空表示长期有效，不参与到期提醒',
      },
      { key: 'note', header: '备注', width: 30, parse: optionalText, example: '从业资格证号等' },
    ],
  }
}
