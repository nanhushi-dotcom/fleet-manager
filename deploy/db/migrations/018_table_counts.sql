-- 018_table_counts.sql
-- 「系统管理 → 数据备份」卡片里那张表的「当前行数」。
--
-- 背景（2026-11-08 排查）：界面原来只填了 vehicles / insurance_policies /
-- maintenance_records / app_settings 四个键，其余（drivers、fuel_records、
-- attachments_meta）显示「—」。用户看到「加油记录 · —」以为备份里没有加油数据，
-- 实际 admin_backup() 一直带着（实测 6 行）。显示「—」比显示错数字好，但同样误导。
--
-- 为什么放服务端：业务表在云端是 owner-only 的，前端逐表 count 只能数到自己名下；
-- 这里用 SECURITY DEFINER + is_admin() 校验，一次往返数全站 10 张表。
--
-- ⚠️ 表目必须与 src/lib/backup.ts 的 BACKUP_TABLE_ORDER 一一对应（10 项）。

CREATE OR REPLACE FUNCTION public.admin_table_counts() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_admin' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'vehicles',            (SELECT count(*) FROM public.vehicles),
    'drivers',             (SELECT count(*) FROM public.drivers),
    'insurance_policies',  (SELECT count(*) FROM public.insurance_policies),
    'maintenance_records', (SELECT count(*) FROM public.maintenance_records),
    'fuel_records',        (SELECT count(*) FROM public.fuel_records),
    -- 附件只数「清单」（与备份包口径一致：带元数据不带二进制）
    'attachments_meta',    (SELECT count(*) FROM public.attachments),
    'app_members',         (SELECT count(*) FROM public.app_members),
    'app_admins',          (SELECT count(*) FROM public.app_admins),
    'app_viewers',         (SELECT count(*) FROM public.app_viewers),
    'app_settings',        (SELECT count(*) FROM public.app_settings)
  );
END $fn$;

REVOKE EXECUTE ON FUNCTION public.admin_table_counts() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.admin_table_counts() TO authenticated;

NOTIFY pgrst, 'reload schema';
