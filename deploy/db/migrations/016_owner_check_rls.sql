-- ============================================================================
-- 016 UPDATE 策略补 `owner_id` 断言（2026-10-16）
-- ----------------------------------------------------------------------------
-- 背景（原实现的口径漏洞）：
--   6 张业务表的 UPDATE 策略，`USING` 写的是 `owner_id = auth.uid() OR is_admin()`，
--   而 `WITH CHECK` 只写 `NOT is_viewer() AND NOT must_change_password()`。
--   两侧不一致 ⇒ **编辑者可以把自己那行的 owner_id 改成任意别人的 id**
--   （USING 只看旧行、放行；WITH CHECK 完全不看归属、也放行），
--   一改就把「这行谁录的」这条审计线索改断了 —— 而且不报错。
--
--   001_schema.sql 里当时的注释解释成「WITH CHECK 引用不到 OLD，因此没法断言」，
--   这句话把两件事混在了一起：确实引用不到 **OLD**，但 `owner_id` 在 WITH CHECK 里
--   指的是 **NEW**，本来就能断言。PostgreSQL 的语义是：
--     USING      → 旧行（决定「能不能改这一行」）
--     WITH CHECK → 新行（决定「改成什么样才合法」）
--
-- 改法：把 WITH CHECK 与 USING 对齐，两侧都是「自己的 或 管理员 的」。
--   编辑者改自己的行：NEW.owner_id 仍是自己 ⇒ 通过。
--   管理员改任何行：is_admin() ⇒ 通过。
--   想把归属改成别人：拒绝。
--
-- 幂等：ALTER POLICY 可重复执行。
-- ⚠️ 执行后**不需要** NOTIFY pgrst reload schema（策略不属于 schema 缓存的内容），
--    但随后的构建/发布若涉及 DDL 变更，仍按铁律 2 处理。
-- ============================================================================
BEGIN;

ALTER POLICY vehicles_update_own_or_admin ON public.vehicles
  WITH CHECK ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
              AND NOT public.must_change_password());

ALTER POLICY insurance_update_own_or_admin ON public.insurance_policies
  WITH CHECK ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
              AND NOT public.must_change_password());

ALTER POLICY maint_update_own_or_admin ON public.maintenance_records
  WITH CHECK ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
              AND NOT public.must_change_password());

ALTER POLICY fuel_update_own_or_admin ON public.fuel_records
  WITH CHECK ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
              AND NOT public.must_change_password());

ALTER POLICY drivers_update_own_or_admin ON public.drivers
  WITH CHECK ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
              AND NOT public.must_change_password());

ALTER POLICY attachments_update_own_or_admin ON public.attachments
  WITH CHECK ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
              AND NOT public.must_change_password());

-- 注册开关的列默认值改成 false（与 001_schema.sql 一致）。
-- ⚠️ 这一句**只改列默认值**，不碰现有行的运行值 —— NAS 上当前是开是关，
--    是管理员在「系统管理 → 注册开关」里的选择，迁移不该擅自改它。
ALTER TABLE public.app_settings ALTER COLUMN registration_open SET DEFAULT false;

COMMIT;
