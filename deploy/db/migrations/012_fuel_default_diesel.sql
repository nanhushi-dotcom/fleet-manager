-- ============================================================
-- 012 油种默认值改为「柴油」  [2026-10-14]
-- ============================================================
-- 背景：用户要求「油种默认改为柴油」—— 车队以柴油车为主，
--       按月录入时绝大多数记录都是柴油，每次都要手动切一下太烦。
--
-- 本次只改一个 DEFAULT：
--   fuel_records.fuel_type：'汽油' → '柴油'
--
-- ⚠️ **前端也有一个默认值**，两处必须一致（否则只在「前端没传 fuel_type」时才暴露，
--    极难发现）：`src/types.ts` 的 `FUEL_DEFAULT`（= `FUEL_TYPES[0]`，下拉第一项）。
--    本迁移是**库侧**那一半；前端改动随下一次发版一起上线。
--    改的虽然是默认值而不是口径，但**默认值两边不一致本身就够隐蔽** ——
--    前端每次都显式传 fuel_type，库默认值只在直接 SQL 插入 / 回灌备份时才用得上。
--
-- 不影响历史数据：本文件**不回写任何已有行**。
--   库里现存的行（含 010 归一过的「汽油」）保持原样 —— 用户只要求「默认」变成柴油，
--   没有要求把已录的汽油记录改成柴油（那会把数据改坏）。
--
-- 执行（注意 docker exec 读 SQL **必须**带 -i，否则一条都不执行、也不报错、退出码还是 0）：
--   docker exec -i fleet-db psql -U postgres -d fleet -v ON_ERROR_STOP=1 -f - < 012_fuel_default_diesel.sql
--   动库前先备份：
--     docker exec fleet-db pg_dump -U postgres -d fleet --no-owner \
--       | gzip > /vol1/docker/fleet-export/fleet-db-<时间戳>-pre-012.sql.gz
--
-- 本文件可重复执行（幂等）。
-- 注意：本文件是 .sql，注释只能用 --（# 会让 psql 报 syntax error 并整体中止）。

BEGIN;

ALTER TABLE public.fuel_records ALTER COLUMN fuel_type SET DEFAULT '柴油';

-- 刷新 PostgREST 的 schema 缓存（项目铁律：DDL 后必须 NOTIFY）。
-- 改默认值不在 PostgREST 的读写路径上，但 OpenAPI 里会带 column default，
-- 刷新一下最省心；漏了也不会像加列那样出「存了看不到」的问题。
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================
-- 校验（跑完手动确认一眼）
-- ============================================================
-- SELECT column_default FROM information_schema.columns
--  WHERE table_schema='public' AND table_name='fuel_records' AND column_name='fuel_type';
-- 期望：'柴油'::text
--
-- 顺带确认历史数据没被动过：
-- SELECT fuel_type || ' × ' || count(*) FROM public.fuel_records GROUP BY fuel_type;
