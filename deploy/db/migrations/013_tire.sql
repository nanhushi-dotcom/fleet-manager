-- ============================================================================
-- 013 轮胎更换（2026-10-14 / 2.4）
-- ----------------------------------------------------------------------------
-- 用户需求：救护车定期换胎，要在「保养维修」里记一次换胎，并在仪表盘看到
-- 「这条轮胎已经用了多少公里 / 多久」。
--
-- 设计取舍（详见 docs/轮胎更换与寿命方案.md）：
--   * **不新开 tire_records 表** —— 塞进 maintenance_records 之后，列表 / 搜索 /
--     筛选 / 导出 / 导入 / 附件 / 审计 / 备份 / RLS **全部零改动**白送。
--   * 类型用一个新值「换胎」表示（kind 是自由文本、无 CHECK，不用改约束）。
--   * 真正要新增的只有「轮胎位置」；「轮胎数量」是用户 2026-10-14 拍板顺带加的。
--
-- 两列都可空 / 有默认值，属于**纯加列**，对既有数据无影响（铁律 4：加列安全，
-- 不必等发版；这里仍按发布批次一起跑）。
--
-- ⚠️ 末尾必须 NOTIFY pgrst（铁律 2）—— 漏了 PostgREST 的 schema 缓存不会刷新，
--    前端 select 这两列会静默返回空数组 / 写入 404。
-- ============================================================================

BEGIN;

-- 轮胎位置：'全部' / '前轮' / '后轮'。
--
-- ⭐ 关键口径：「全部」**不是一个并列的第三项，而是同时覆盖前轮 + 后轮**
--    （用户原话：「轮胎位置下拉框分为前轮，后轮，全部，默认全部」）。
--    算寿命时每个轮位各取「最近一条覆盖到它的记录」，所以「全部」会同时
--    把前轮和后轮两条寿命线一起重置。详见 src/lib/tires.ts。
--
-- 与 vehicles.site / maintenance_records.kind 同一风格：**不加 CHECK 约束**，
-- 库里存自由文本，下拉选项只在前端 types.ts 里给（TIRE_POSITIONS）。
-- 默认值与前端 TIRE_POSITION_DEFAULT 必须一致（同铁律「三处漂移」的坑）。
ALTER TABLE public.maintenance_records
  ADD COLUMN IF NOT EXISTS tire_position text DEFAULT '全部';

-- 轮胎数量（条）。「全部」到底是 2 条还是 4 条，年检/审计时最常被问；
-- 配合现成的 cost 还能反推单条价。可空 —— 历史行与「保养/年检」用不上。
ALTER TABLE public.maintenance_records
  ADD COLUMN IF NOT EXISTS tire_count numeric;

COMMENT ON COLUMN public.maintenance_records.tire_position IS
  '轮胎位置：全部 / 前轮 / 后轮（仅「换胎」类型有意义；无 CHECK 约束）';
COMMENT ON COLUMN public.maintenance_records.tire_count IS
  '轮胎数量（条），仅换胎记录填写；可空';

NOTIFY pgrst, 'reload schema';

COMMIT;
