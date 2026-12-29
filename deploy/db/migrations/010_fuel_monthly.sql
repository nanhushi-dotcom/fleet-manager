-- ============================================================
-- 010 油料按月录入 + 车辆标准油耗  [2026-10-14]
-- 背景：油料改为**线下纸质记录、每月录入一次**（不再是每次加油一条）。
--       随之新增两个口径：平均油耗（升/公里）与结余（升），
--       后者需要车辆有「标准油耗」。
-- ============================================================
-- 用途：把这个改动应用到**已经初始化过**的实例。
--       容器首次建库时 docker-entrypoint-initdb.d 只跑一次，
--       之后 pgdata 非空就再也不会跑 001_schema.sql，必须手工迁移。
--       全新初始化不用单独跑本文件 —— 同样的内容已并入 001_schema.sql。
--
-- 本次只做两件事（**都不删列**）：
--   1. vehicles 加 standard_fuel（标准油耗，升/公里）
--   2. fuel_records.fuel_type 的历史值归一成「汽油 / 柴油」两类
--
-- ⚠️ **删列（station / card_no / handler / unit_price）刻意不在本文件里**，
--    见 011_fuel_drop_cols.sql。铁律：**删列必须先发代码、再删库** ——
--    先删库的话，还在用旧版本 APK 的手机一保存就会撞
--    「column does not exist」，而网页端已经好了，排查起来很费劲。
--
-- 执行（注意 docker exec 读 SQL **必须**带 -i，否则一条都不执行、也不报错、退出码还是 0）：
--   docker exec -i fleet-db psql -U postgres -d fleet -v ON_ERROR_STOP=1 -f - < 010_fuel_monthly.sql
--   ⚠️ 更稳的做法：先 scp 落到远端文件，再 docker cp 进去 psql -f ——
--      宿主机上 `sudo -S` 会从 stdin 抢密码，与 `psql < 文件` 冲突，会把文件截断写坏。
--   动库前先备份：
--     docker exec fleet-db pg_dump -U postgres -d fleet --no-owner \
--       | gzip > /vol1/docker/fleet-export/fleet-db-<时间戳>-pre-2.3.0.sql.gz
--
-- 本文件可重复执行（幂等）。
-- 注意：本文件是 .sql，注释只能用 --（# 会让 psql 报 syntax error 并整体中止）。

BEGIN;

-- ============================================================
-- 1. 车辆加「标准油耗」
-- ============================================================
-- 单位 **升/公里**（用户 2026-10-14 指定的格式，如 0.120 = 12 升/百公里）。
-- 界面按「XX升/公里」展示与录入；用它算「本月标准应耗油量」：
--   标准应耗 = 本期里程(km) × standard_fuel(升/公里)
--   结余(升) = 标准应耗 − 本期实际加油量       ← 正数 = 省油，负数 = 超支
--
-- 可空：没设标准的车只算平均油耗，不显示结余（界面上写「未设标准油耗」）。
-- 不加 CHECK（与 site / status / fuel_type 同风格：数值合法与否由前端拦，
-- 免得历史数据或临时车型被约束卡死）。
ALTER TABLE public.vehicles ADD COLUMN IF NOT EXISTS standard_fuel numeric;

-- ============================================================
-- 2. 油种归一成两类
-- ============================================================
-- 改为按月录入后，油种只需区分汽油 / 柴油两类，不再细分标号。
-- 历史值是 '0#柴油' / '-10#柴油' / '92#汽油' / '95#汽油' 四种，全部映射到两类。
-- 认不出来的（如散装油、手输的怪值）**原样保留** —— 前端下拉会把
-- 现有值补进选项，编辑老数据时不会变成空白。
UPDATE public.fuel_records
   SET fuel_type = CASE
         WHEN fuel_type ILIKE '%柴油%' THEN '柴油'
         WHEN fuel_type ILIKE '%汽油%' THEN '汽油'
         ELSE fuel_type
       END
 WHERE fuel_type IS NOT NULL
   AND fuel_type NOT IN ('汽油', '柴油');

-- 新记录的默认值也跟着改（原来是 '0#柴油'）。
-- ⚠️ 这里定的是「汽油」；**012_fuel_default_diesel.sql 之后又把它改成了「柴油」**
--    （用户 2026-10-14 追加要求）。本行保留原样不改 —— 迁移是**历史记录**，
--    按顺序跑下来最终态才对；要看最终值就看 012 或 001_schema.sql。
ALTER TABLE public.fuel_records ALTER COLUMN fuel_type SET DEFAULT '汽油';

-- ============================================================
-- 3. 刷新 PostgREST 的 schema 缓存
-- ============================================================
-- ⚠️ 必须：PostgREST 缓存**列清单**，不刷新的话前端 select('*') 取回来的行里
--    没有 standard_fuel，表现是「填进去的标准油耗看不到」。
--    漏了它也可能表现为 GET 200 空数组 / POST 404（H1）。
NOTIFY pgrst, 'reload schema';

COMMIT;
