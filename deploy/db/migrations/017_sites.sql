-- 017_sites.sql · 「所属站点」下拉改为管理员可维护（2.6.4）
--
-- 背景：原先「所属站点」是前端硬编码常量（src/types.ts 的 VEHICLE_SITES），
--       多一个院区就得改代码 + 重新发布。改成存库后，管理员在
--       「系统管理 → 所属站点」里自行增删排序即可 —— 与「服务商」（迁移 014）同一套做法。
--
-- 设计取舍与 014 完全一致：**不新开表，挂在 app_settings 上**（jsonb 列）。理由：
--   ① app_settings 已有 `settings_read_all`（anon + authenticated 可读）
--      与 `settings_admin_write`（is_admin() 才能写）两条策略 ⇒ **RLS 一行都不用动**，
--      登录前/只读用户也读得到（车辆表单要渲染下拉框）；
--   ② admin_backup() 里 app_settings 是 `jsonb_agg(t)` 整行聚合 ⇒ **加列自动进备份包**；
--   ③ 单行表 + boolean 主键 ⇒ 不存在「无过滤 UPDATE 覆写多行」的风险（铁律 10）。
--
-- ⚠️ 数组**有序**：第 0 项是新建车辆时默认选中的站点，也是仪表盘「车辆状态分布」
--    分列时排在最左（窄屏则最上）的站点 —— 用户 10-20 拍板「本部在前、太白湖在后」，
--    出厂顺序保持不变。
-- ⚠️ DEFAULT 必须与 src/types.ts 的 DEFAULT_VEHICLE_SITES 保持一致。
BEGIN;

ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS sites jsonb NOT NULL
    DEFAULT '["本部院区","太白湖院区"]'::jsonb;

COMMENT ON COLUMN public.app_settings.sites IS
  '车辆「所属站点」下拉选项：JSON 字符串数组，**有序**，第 0 项是新建车辆时的默认值、也是仪表盘分列的第一列。由管理员在「系统管理 → 所属站点」维护（2.6.4 起），前端不再写死。空数组会在读写两侧回退成 DEFAULT。';

-- 已存在的行（本表恒为 1 行）补上默认值，与 014 同样的兜底
UPDATE public.app_settings
   SET sites = '["本部院区","太白湖院区"]'::jsonb
 WHERE sites IS NULL;

NOTIFY pgrst, 'reload schema';

COMMIT;
