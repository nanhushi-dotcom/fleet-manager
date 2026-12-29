-- ============================================================
-- 011 油料表删掉用不上的四列  [2026-10-14]
-- ============================================================
-- ⚠️⚠️ **本文件必须等 2.3.0 的网页与 APK 都发布完再执行。**
--     铁律：删列先发代码、再删库。反过来的话，还在跑旧版本 APK 的手机会在
--     保存加油记录时撞 PostgREST 的「column does not exist」，而网页端一切正常，
--     非常难往「库比代码跑得快」这个方向想。
--
-- 删的四列与理由：
--   unit_price —— 单价改为「总金额 ÷ 加油量」由前端算出来展示，不单独录入
--   station    —— 按月录入后不再区分加油站（用户 2026-10-14 明确去掉）
--   handler    —— 同上，去掉经办人
--   card_no    —— 油卡号改为一律**读车辆档案**的 vehicles.fuel_card_no，
--                 记录上不再存一份（按月录入，换卡的历史差异没有保留价值）
--
-- 执行：
--   docker exec -i fleet-db psql -U postgres -d fleet -v ON_ERROR_STOP=1 -f - < 011_fuel_drop_cols.sql
--   动库前先备份（同 010 的备份命令）。
--
-- 本文件可重复执行（幂等）。
-- 注意：本文件是 .sql，注释只能用 --（# 会让 psql 报 syntax error 并整体中止）。

BEGIN;

ALTER TABLE public.fuel_records DROP COLUMN IF EXISTS unit_price;
ALTER TABLE public.fuel_records DROP COLUMN IF EXISTS station;
ALTER TABLE public.fuel_records DROP COLUMN IF EXISTS handler;
ALTER TABLE public.fuel_records DROP COLUMN IF EXISTS card_no;

-- 同上：PostgREST 缓存的是列清单，删列后不刷新的话前端 select('*') 可能还在
-- 按旧列清单返回，甚至报 PGRST 的列不存在。
NOTIFY pgrst, 'reload schema';

COMMIT;
