-- 014_vendors.sql · 服务商下拉改为管理员可维护（2.5.0）
--
-- 背景：原先「服务商」是前端硬编码常量（src/types.ts 的 MAINTENANCE_VENDORS），
--       多一家供应商就得改代码 + 重新发布。改成存库后，管理员在
--       「系统管理 → 服务商」里自行增删排序即可。
--
-- 设计取舍：**不新开表，挂在 app_settings 上**（jsonb 列）。理由：
--   ① app_settings 是现成的单行表，已有 `settings_read_all`（anon + authenticated 可读）
--      与 `settings_admin_write`（is_admin() 才能写）两条策略 ⇒ **RLS 一行都不用动**，
--      登录前/只读用户也读得到（维保表单要渲染下拉框）；
--   ② admin_backup() 里 app_settings 是 `jsonb_agg(t)` 整行聚合 ⇒ **加列自动进备份包**，
--      不必像加表那样扩函数（铁律：加表必须扩函数，加列自动进包）；
--   ③ 单行表 + boolean 主键 ⇒ 不存在「无过滤 UPDATE 覆写多行」的风险（铁律 10）。
--
-- ⚠️ 数组**有序**：第 0 项是新建维保记录时默认选中的服务商。
-- ⚠️ DEFAULT 必须与 src/types.ts 的 DEFAULT_MAINTENANCE_VENDORS 保持一致
--    （它是前端读不到库时的兜底，两者漂移会让「库里没配」和「配了」表现不一致）。
BEGIN;

ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS vendors jsonb NOT NULL
    DEFAULT '["济宁圣德汽车维修服务有限公司"]'::jsonb;

COMMENT ON COLUMN public.app_settings.vendors IS
  '维保记录「服务商」下拉选项：JSON 字符串数组，**有序**，第 0 项是新建记录时的默认值。由管理员在「系统管理 → 服务商」维护（2.5.0 起），前端不再写死。空数组会在读写两侧回退成 DEFAULT。';

-- 已存在的行（本表恒为 1 行）补上默认值 —— ADD COLUMN ... DEFAULT 在 PG 11+
-- 走 fast default，不重写表，这里再显式兜一次以防历史上该列曾以可空形态存在过。
UPDATE public.app_settings
   SET vendors = '["济宁圣德汽车维修服务有限公司"]'::jsonb
 WHERE vendors IS NULL;

NOTIFY pgrst, 'reload schema';

COMMIT;
