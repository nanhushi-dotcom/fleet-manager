-- ============================================================
-- 002 只读用户  [对齐云端 2026-10-10 的改动]
-- ============================================================
-- 用途：把这个改动应用到**已经初始化过**的实例。
--       容器首次建库时 docker-entrypoint-initdb.d 只跑一次，
--       之后 pgdata 非空就再也不会跑 001_schema.sql，必须手工迁移。
--       全新初始化不用单独跑本文件 —— 同样的内容已并入 001_schema.sql。
--
-- 执行（注意 docker exec 必须带 -i）：
--   docker exec -i fleet-db psql -U postgres -d fleet \
--     -v ON_ERROR_STOP=1 -f - < 002_readonly_viewers.sql
--   不带 -i 时 heredoc 的 SQL 一条都不执行、也不报错、退出码还是 0。
--
-- 注意：本文件是 .sql，注释只能用 --（# 会让 psql 报 syntax error 并整体中止）。
--
-- 设计（与云端逐字对齐，便于日后 diff）：
--   身份按**邮箱**认，不存 user_id。因为平台不提供「管理员替别人开账号」的接口，
--   所以只能先把对方邮箱写进名单，等他自行注册后用同一邮箱登录即自动生效。
--   is_viewer() 里用 NOT is_admin() 兜底：管理员永不被只读限制。

BEGIN;

-- ============================================================
-- 1. 只读用户名单
-- ============================================================
CREATE TABLE IF NOT EXISTS public.app_viewers (
  email      text PRIMARY KEY,
  note       text,
  created_by text DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_viewers_email_check CHECK (email = lower(email))
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_viewers TO authenticated;
ALTER TABLE public.app_viewers ENABLE ROW LEVEL SECURITY;

-- 名单本身只有管理员能看/改：**故意不给只读用户 SELECT**，
-- 免得他们从名单里看到别人的邮箱。
-- 只读用户自己的身份判定走 is_viewer()（SECURITY DEFINER，绕过本表策略）。
DROP POLICY IF EXISTS viewers_admin_all ON public.app_viewers;
CREATE POLICY viewers_admin_all ON public.app_viewers
  FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- ============================================================
-- 2. is_viewer()
-- ============================================================
-- 邮箱口径三处必须一致：名单的 CHECK、is_viewer()、前端 normalizeViewerEmail()
-- 全部用 lower()。云端实测 auth.email() 返回 JWT 里的邮箱且大小写原样保留，
-- 少一处 lower() 就会出现「名单里有、登录却不生效」。
CREATE OR REPLACE FUNCTION public.is_viewer() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
  SELECT (NOT public.is_admin())
         AND EXISTS (SELECT 1 FROM public.app_viewers v
                     WHERE v.email = lower(COALESCE(auth.email(), '')))
$fn$;

-- ⚠️ 这里**刻意不从 PUBLIC / anon 收回 EXECUTE**。
-- 原因：九条写策略（TO anon, authenticated）里的 NOT is_viewer() 在 anon 请求时
-- 也会被求值，收回了就直接报 42501，而不是干净地「返回空」。
-- anon 调用它没有风险：is_admin() 恒 false、auth.email() 为 NULL ⇒ 结果恒为 false。
GRANT EXECUTE ON FUNCTION public.is_viewer() TO authenticated, service_role;

-- ============================================================
-- 3. 三张业务表：放行只读用户查看全站数据
-- ============================================================
-- RLS 的 permissive 策略之间取 OR：
--   只读用户  → 命中 *_select_viewer（看全部）
--   普通用户  → 只命中 *_select_own（只看自己）
--   管理员    → 不满足 is_viewer()（NOT is_admin() 兜底），行为完全不变
DROP POLICY IF EXISTS vehicles_select_viewer ON public.vehicles;
CREATE POLICY vehicles_select_viewer ON public.vehicles
  FOR SELECT TO authenticated USING (public.is_viewer());

DROP POLICY IF EXISTS insurance_select_viewer ON public.insurance_policies;
CREATE POLICY insurance_select_viewer ON public.insurance_policies
  FOR SELECT TO authenticated USING (public.is_viewer());

DROP POLICY IF EXISTS maint_select_viewer ON public.maintenance_records;
CREATE POLICY maint_select_viewer ON public.maintenance_records
  FOR SELECT TO authenticated USING (public.is_viewer());

-- ============================================================
-- 4. 九条写策略追加 AND NOT is_viewer()
-- ============================================================
-- 不加这一段的话：只读用户自己名下的 owner_id = auth.uid() 本来就能通过写检查，
-- 他就能经 API 往「能看全部」的那个视图里塞自己的数据，造成污染。
-- 用 ALTER POLICY 而不是 DROP + CREATE：保住原策略的 TO 角色设置。
ALTER POLICY vehicles_insert_own ON public.vehicles
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer());
ALTER POLICY vehicles_update_own ON public.vehicles
  USING (owner_id = auth.uid() AND NOT public.is_viewer())
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer());
ALTER POLICY vehicles_delete_own ON public.vehicles
  USING (owner_id = auth.uid() AND NOT public.is_viewer());

ALTER POLICY insurance_insert_own ON public.insurance_policies
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer());
ALTER POLICY insurance_update_own ON public.insurance_policies
  USING (owner_id = auth.uid() AND NOT public.is_viewer())
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer());
ALTER POLICY insurance_delete_own ON public.insurance_policies
  USING (owner_id = auth.uid() AND NOT public.is_viewer());

ALTER POLICY maint_insert_own ON public.maintenance_records
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer());
ALTER POLICY maint_update_own ON public.maintenance_records
  USING (owner_id = auth.uid() AND NOT public.is_viewer())
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer());
ALTER POLICY maint_delete_own ON public.maintenance_records
  USING (owner_id = auth.uid() AND NOT public.is_viewer());

-- ============================================================
-- 5. 备份函数扩到 7 张表（加 app_viewers）
-- ============================================================
-- CREATE OR REPLACE 会保留原有 ACL，所以不用重跑那两条 REVOKE / GRANT。
CREATE OR REPLACE FUNCTION public.admin_backup() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_admin' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'vehicles',            COALESCE((SELECT jsonb_agg(t ORDER BY t.id)          FROM public.vehicles t), '[]'::jsonb),
    'insurance_policies',  COALESCE((SELECT jsonb_agg(t ORDER BY t.id)          FROM public.insurance_policies t), '[]'::jsonb),
    'maintenance_records', COALESCE((SELECT jsonb_agg(t ORDER BY t.id)          FROM public.maintenance_records t), '[]'::jsonb),
    'app_members',         COALESCE((SELECT jsonb_agg(t ORDER BY t.created_at)  FROM public.app_members t), '[]'::jsonb),
    'app_admins',          COALESCE((SELECT jsonb_agg(t ORDER BY t.created_at)  FROM public.app_admins t), '[]'::jsonb),
    'app_viewers',         COALESCE((SELECT jsonb_agg(t ORDER BY t.created_at)  FROM public.app_viewers t), '[]'::jsonb),
    'app_settings',        COALESCE((SELECT jsonb_agg(t)                        FROM public.app_settings t), '[]'::jsonb)
  );
END $fn$;

-- ============================================================
-- ⚠️ 最后一步：强制 PostgREST 重载 schema 缓存
-- ============================================================
-- **漏了这一步，新表和新函数在 API 上就是不可见的**，而且症状极具误导性
-- （2026-10-10 用一张临时表专门做过对照实验，实测结果如下）：
--   · `GET  /<新表>`       → **200 + 空数组 `[]`**（不是 404！）
--   · `POST /<新表>`       → **404，响应体就一个 `{}`**（前端只能报「请求失败（HTTP 404）」）
--   · `POST /rpc/<新函数>` → 404 PGRST202「…no matches were found in the schema cache」
--   · 而老表一切正常：`POST /app_admins` → 201
-- 最坑的是第一行：GET 给 200 空数组意味着**界面不报错、只是静静地少数据**，
-- 当时「只读用户」卡片就一直显示「共 0 个」，人根本不会觉得有问题。
-- 因为老表正常，还很容易误判成权限或表结构问题 —— 其实只是缓存没刷新。
--
-- 原因：PostgREST 的 schema 缓存**只在启动时和收到 NOTIFY 时加载，DDL 不会触发刷新**
-- （v12.2.3 实测；伴随日志 `Schema cache loaded N Relations, M Functions`）。
-- 放在 COMMIT 之前也行 —— NOTIFY 在事务提交时才投递。
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================
-- 迁移后自检（预期：策略 22 条、函数 6 个、表 1 张）
-- ============================================================
--   SELECT count(*) FROM pg_policies WHERE schemaname = 'public';
--   SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY proname;
--   SELECT count(*) FROM information_schema.columns
--    WHERE table_schema = 'public' AND table_name = 'app_viewers';
--
-- 行为自检（伪造 JWT 探针，异常即回滚，不残留测试数据）：
--   BEGIN;
--   SELECT set_config('request.jwt.claims',
--     '{"sub":"<一个非管理员的 uid>","email":"<名单里的邮箱>","role":"authenticated"}', true);
--   SET LOCAL ROLE authenticated;
--   SELECT count(*) FROM public.vehicles;   -- 只读用户应看到全部车辆
--   INSERT INTO public.vehicles (plate_no) VALUES ('测试');  -- 应被 42501 拦掉
--   ROLLBACK;
