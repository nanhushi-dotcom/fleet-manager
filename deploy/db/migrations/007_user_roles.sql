-- ============================================================
-- 007 用户体系改造  [2026-10-13]
-- 方案文档：docs/用户体系与审计日志改造方案.md
-- ============================================================
-- 本次改造把授权模型从「按 owner_id 严格隔离」换成「按角色授权」：
--   登录标识：邮箱 → 中文姓名（服务端解析，同时兼容邮箱）
--   数据可见：各看各的 → 全员共享
--   可改可删：本人 → 本人录入的 或 管理员
--   角色真源：app_admins / app_viewers 两张表 → app_members.role
--
-- ⚠️ owner_id 列**保留**，语义从「数据归属」改成「录入人」（审计线索）。
--    「前端永不下发 owner_id」这条约定不变。
--
-- ⚠️ 执行完必须 `NOTIFY pgrst, 'reload schema';`（文件末尾已带）。
--    漏了 = 新列 / 新函数在 API 上不可见，症状是 GET 返回 200+空数组、POST 返回 404。
--
-- 执行（docker exec 读 SQL **必须**带 -i，否则一条都不执行、也不报错、退出码还是 0）：
--   docker exec -i fleet-db psql -U postgres -d fleet -v ON_ERROR_STOP=1 -f - < 007_user_roles.sql
--
-- 本文件可重复执行（幂等）。例外见 §2 回填段的警告。
-- 注释只能用 --（# 会让 psql 报 syntax error 并整体中止）。

BEGIN;

-- ============================================================
-- 1. app_users：加 display_name / active / must_change_password
-- ============================================================
ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS display_name         text;
ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS active               boolean NOT NULL DEFAULT true;
ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;

-- 内部邮箱的序号发生器。用户完全看不到邮箱，所以用序号而不是拼音 ——
-- 拼音要多引一个库，且「单 / 解 / 仇 / 查」这类多音字会转错。
CREATE SEQUENCE IF NOT EXISTS public.app_user_no_seq;

ALTER TABLE public.app_users
  ALTER COLUMN email SET DEFAULT
    ('u' || lpad(nextval('public.app_user_no_seq')::text, 5, '0') || '@fleet.local');

-- display_name 回填：优先 name，回退邮箱 @ 前那段；重名的加 1 / 2… 后缀（与方案 §13.3 同规则）。
-- 先删约束再回填再建约束，这样本文件可以重复执行。
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_display_name_key;
UPDATE public.app_users u
   SET display_name = CASE WHEN b.rn = 1 THEN b.base ELSE b.base || (b.rn - 1)::text END
  FROM (
    SELECT id,
           COALESCE(NULLIF(btrim(name), ''), split_part(email, '@', 1)) AS base,
           row_number() OVER (
             PARTITION BY COALESCE(NULLIF(btrim(name), ''), split_part(email, '@', 1))
             ORDER BY id
           ) AS rn
      FROM public.app_users
     WHERE display_name IS NULL
  ) b
 WHERE u.id = b.id;

ALTER TABLE public.app_users ALTER COLUMN display_name SET NOT NULL;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_display_name_key UNIQUE (display_name);

-- UNIQUE 挡不住空串和纯空格，但那种名字会让登录框无从下手，所以显式禁掉。
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_display_name_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_display_name_check
  CHECK (btrim(display_name) <> '' AND length(display_name) <= 40);

-- ============================================================
-- 2. app_members：加 role / driver_id / active / display_name（角色真源）
-- ============================================================
ALTER TABLE public.app_members ADD COLUMN IF NOT EXISTS role         text NOT NULL DEFAULT 'editor';
ALTER TABLE public.app_members ADD COLUMN IF NOT EXISTS driver_id    bigint;
ALTER TABLE public.app_members ADD COLUMN IF NOT EXISTS active       boolean NOT NULL DEFAULT true;
ALTER TABLE public.app_members ADD COLUMN IF NOT EXISTS display_name text;

ALTER TABLE public.app_members DROP CONSTRAINT IF EXISTS app_members_role_check;
ALTER TABLE public.app_members ADD CONSTRAINT app_members_role_check
  CHECK (role IN ('admin', 'editor', 'viewer'));

-- ON DELETE SET NULL：驾驶员档案删了，账号还在（只是不再关联）。
ALTER TABLE public.app_members DROP CONSTRAINT IF EXISTS app_members_driver_id_fkey;
ALTER TABLE public.app_members ADD CONSTRAINT app_members_driver_id_fkey
  FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS app_members_role_idx   ON public.app_members (role) WHERE active;
CREATE INDEX IF NOT EXISTS app_members_driver_idx ON public.app_members (driver_id);

-- ---- 把两张旧名单搬进 role ----
--
-- ⚠️ 这两条 UPDATE 只在**首次执行**时有意义。重跑时：
--      · role='viewer' 那条会把「执行完迁移后被手工降级成 editor 的人」重新提回 viewer；
--      · 所以如果你是重跑，跑完请到系统管理页核对一遍角色。
--    口径必须与旧 is_viewer() 一致（lower(email)），否则会出现「名单里有、搬过来却不是只读」。
UPDATE public.app_members m
   SET role = 'admin'
 WHERE m.role <> 'admin'
   AND EXISTS (SELECT 1 FROM public.app_admins a WHERE a.user_id = m.user_id);

UPDATE public.app_members m
   SET role = 'viewer'
 WHERE m.role = 'editor'
   AND EXISTS (SELECT 1 FROM public.app_viewers v
                WHERE v.email = lower(COALESCE(m.email, '')));

-- 补齐 display_name。
-- ⚠️ app_members.user_id 是 text、app_users.id 是 bigint，转换方向很重要：
--    写成 `m.user_id::bigint` 遇到非数字 user_id 会直接抛错，而 `u.id::text` 永远安全。
UPDATE public.app_members m
   SET display_name = u.display_name
  FROM public.app_users u
 WHERE m.display_name IS NULL
   AND u.id::text = m.user_id;

-- ============================================================
-- 3. 角色判定收进 is_admin() / is_viewer()
-- ============================================================
-- 这是本方案省掉一大半工作量的关键：平台表 6 条 + 业务表写策略里的
-- is_admin() / is_viewer() 调用点一行都不用改，改的只是这两个函数的实现。
--
-- ⚠️ SECURITY DEFINER 在这里是**必须**的：函数体要读 app_members，
--    而 app_members 自己的策略就写着 is_admin() —— 不绕过 RLS 会无限递归。
--    函数属主（postgres）是表属主，天然 bypass RLS，递归在此断开。
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
  SELECT EXISTS (SELECT 1 FROM public.app_members
                  WHERE user_id = auth.uid() AND role = 'admin' AND active)
$fn$;

-- 语义从「在 app_viewers 名单里的邮箱」改成「角色是 viewer 的账号」。
-- 旧实现里的 NOT is_admin() 前缀不再需要 —— 三种角色互斥，天然排除。
CREATE OR REPLACE FUNCTION public.is_viewer() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
  SELECT EXISTS (SELECT 1 FROM public.app_members
                  WHERE user_id = auth.uid() AND role = 'viewer' AND active)
$fn$;

-- 首登强制改密的**服务端收口**。
--
-- ⚠️ 这条是实施时才想明白的：方案原文说「服务端也必须拦」，但业务数据的读写
--    **根本不经过 fleet-auth** —— 它们走 PostgREST + RLS。所以在 fleet-auth 里拦
--    等于没拦：用户改一下 localStorage 就能继续写业务数据。
--    真正的收口必须落在 RLS 上，于是写策略统一追加 NOT public.must_change_password()。
--    （只拦写、不拦读：初始密码登录后应该能先看一眼系统，只是不能提交任何东西。）
CREATE OR REPLACE FUNCTION public.must_change_password() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
  SELECT COALESCE(
    (SELECT u.must_change_password FROM public.app_users u WHERE u.id::text = auth.uid()),
    false)
$fn$;

-- ============================================================
-- 4. app_members 的策略：拆掉提权炸弹
-- ============================================================
-- 🔴 原来这条是 `FOR ALL`：
--      CREATE POLICY members_self ON public.app_members FOR ALL TO authenticated
--        USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
--    改造后 role 就存在这张表里 ⇒ 任何登录用户都能把自己的 role 改成 admin。
--    必须拆成「只读自己那一行」。
DROP POLICY IF EXISTS members_self  ON public.app_members;
DROP POLICY IF EXISTS members_admin ON public.app_members;
DROP POLICY IF EXISTS members_self_read    ON public.app_members;
DROP POLICY IF EXISTS members_admin_read   ON public.app_members;
DROP POLICY IF EXISTS members_admin_update ON public.app_members;

CREATE POLICY members_self_read ON public.app_members
  FOR SELECT TO authenticated USING (user_id = auth.uid());

CREATE POLICY members_admin_read ON public.app_members
  FOR SELECT TO authenticated USING (public.is_admin());

-- 管理员仍可改备注（前端带 WHERE + .select() 判行数，见项目铁律 1）；
-- role / active / driver_id 三列由下面的 guard 触发器单独锁死。
CREATE POLICY members_admin_update ON public.app_members
  FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());

-- ⚠️ 不再有 INSERT / DELETE 策略：
--    建号、禁用、改角色全部由 fleet-auth 以 service_role 直连完成（那条路 bypass RLS）。
--    前端永远拿不到「往 app_members 插一行」的能力。

-- ---- guard 触发器：非 service_role 一律不许动权限列 ----
-- 判据：PostgREST 的每个请求都会设 request.jwt.claims；
--      fleet-auth 是 pg 直连 + SET LOCAL ROLE service_role，不会设这个 GUC。
--      所以「claims 非空 且 动了权限列」= 客户端想提权，一律拦下。
-- 手工 psql 运维（同样没有 claims）不受影响 —— 那正是我们想要的。
CREATE OR REPLACE FUNCTION public.app_members_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
BEGIN
  IF nullif(current_setting('request.jwt.claims', true), '') IS NOT NULL
     AND (   NEW.role      IS DISTINCT FROM OLD.role
          OR NEW.active    IS DISTINCT FROM OLD.active
          OR NEW.driver_id IS DISTINCT FROM OLD.driver_id) THEN
    RAISE EXCEPTION 'role_change_requires_service' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_app_members_guard ON public.app_members;
CREATE TRIGGER trg_app_members_guard
  BEFORE UPDATE ON public.app_members
  FOR EACH ROW EXECUTE FUNCTION public.app_members_guard();

-- ============================================================
-- 5. 业务表 RLS：15 条改、5 条 INSERT 保留（只去掉 anon）
-- ============================================================
-- 通用口径（5 张表一致）：
--   SELECT  全员可读（authenticated 即可；anon 拿不到，登录页也不需要业务数据）
--   INSERT  登录即可，owner_id 自动落成录入人；只读用户与「首登未改密」排除
--   UPDATE  本人录入的 或 管理员；只读用户与「首登未改密」排除
--   DELETE  同上
--
-- ⚠️ 铁律 1 依然生效：管理员现在能 UPDATE / DELETE 全表，
--    「无过滤 UPDATE 靠 RLS 收窄」会静默覆写别人的数据。前端务必带 WHERE + .select()。
-- ⚠️ UPDATE 的 WITH CHECK 只能是 NOT is_viewer()：Postgres 的 WITH CHECK 里
--    **引用不到 OLD**，没法在这里断言「owner_id 没被改」。这条靠前端不下发 owner_id 保证。

-- ---- vehicles ----
DROP POLICY IF EXISTS vehicles_select_own         ON public.vehicles;
DROP POLICY IF EXISTS vehicles_select_viewer      ON public.vehicles;
DROP POLICY IF EXISTS vehicles_insert_own         ON public.vehicles;
DROP POLICY IF EXISTS vehicles_update_own         ON public.vehicles;
DROP POLICY IF EXISTS vehicles_delete_own         ON public.vehicles;
DROP POLICY IF EXISTS vehicles_select_all         ON public.vehicles;
DROP POLICY IF EXISTS vehicles_insert_all         ON public.vehicles;
DROP POLICY IF EXISTS vehicles_update_own_or_admin ON public.vehicles;
DROP POLICY IF EXISTS vehicles_delete_own_or_admin ON public.vehicles;

CREATE POLICY vehicles_select_all ON public.vehicles
  FOR SELECT TO authenticated USING (true);
CREATE POLICY vehicles_insert_all ON public.vehicles
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY vehicles_update_own_or_admin ON public.vehicles
  FOR UPDATE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password())
  WITH CHECK (NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY vehicles_delete_own_or_admin ON public.vehicles
  FOR DELETE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password());

-- ---- insurance_policies ----
DROP POLICY IF EXISTS insurance_select_own         ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_select_viewer      ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_insert_own         ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_update_own         ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_delete_own         ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_select_all         ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_insert_all         ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_update_own_or_admin ON public.insurance_policies;
DROP POLICY IF EXISTS insurance_delete_own_or_admin ON public.insurance_policies;

CREATE POLICY insurance_select_all ON public.insurance_policies
  FOR SELECT TO authenticated USING (true);
CREATE POLICY insurance_insert_all ON public.insurance_policies
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY insurance_update_own_or_admin ON public.insurance_policies
  FOR UPDATE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password())
  WITH CHECK (NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY insurance_delete_own_or_admin ON public.insurance_policies
  FOR DELETE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password());

-- ---- maintenance_records ----
DROP POLICY IF EXISTS maint_select_own         ON public.maintenance_records;
DROP POLICY IF EXISTS maint_select_viewer      ON public.maintenance_records;
DROP POLICY IF EXISTS maint_insert_own         ON public.maintenance_records;
DROP POLICY IF EXISTS maint_update_own         ON public.maintenance_records;
DROP POLICY IF EXISTS maint_delete_own         ON public.maintenance_records;
DROP POLICY IF EXISTS maint_select_all         ON public.maintenance_records;
DROP POLICY IF EXISTS maint_insert_all         ON public.maintenance_records;
DROP POLICY IF EXISTS maint_update_own_or_admin ON public.maintenance_records;
DROP POLICY IF EXISTS maint_delete_own_or_admin ON public.maintenance_records;

CREATE POLICY maint_select_all ON public.maintenance_records
  FOR SELECT TO authenticated USING (true);
CREATE POLICY maint_insert_all ON public.maintenance_records
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY maint_update_own_or_admin ON public.maintenance_records
  FOR UPDATE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password())
  WITH CHECK (NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY maint_delete_own_or_admin ON public.maintenance_records
  FOR DELETE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password());

-- ---- drivers ----
DROP POLICY IF EXISTS drivers_select_own         ON public.drivers;
DROP POLICY IF EXISTS drivers_select_viewer      ON public.drivers;
DROP POLICY IF EXISTS drivers_insert_own         ON public.drivers;
DROP POLICY IF EXISTS drivers_update_own         ON public.drivers;
DROP POLICY IF EXISTS drivers_delete_own         ON public.drivers;
DROP POLICY IF EXISTS drivers_select_all         ON public.drivers;
DROP POLICY IF EXISTS drivers_insert_all         ON public.drivers;
DROP POLICY IF EXISTS drivers_update_own_or_admin ON public.drivers;
DROP POLICY IF EXISTS drivers_delete_own_or_admin ON public.drivers;

CREATE POLICY drivers_select_all ON public.drivers
  FOR SELECT TO authenticated USING (true);
CREATE POLICY drivers_insert_all ON public.drivers
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY drivers_update_own_or_admin ON public.drivers
  FOR UPDATE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password())
  WITH CHECK (NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY drivers_delete_own_or_admin ON public.drivers
  FOR DELETE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password());

-- ---- attachments ----
-- 只读用户能看全部附件（否则他看得到车却点不开行驶证），但一个字节也写不了。
DROP POLICY IF EXISTS attachments_select_own         ON public.attachments;
DROP POLICY IF EXISTS attachments_select_viewer      ON public.attachments;
DROP POLICY IF EXISTS attachments_insert_own         ON public.attachments;
DROP POLICY IF EXISTS attachments_update_own         ON public.attachments;
DROP POLICY IF EXISTS attachments_delete_own         ON public.attachments;
DROP POLICY IF EXISTS attachments_select_all         ON public.attachments;
DROP POLICY IF EXISTS attachments_insert_all         ON public.attachments;
DROP POLICY IF EXISTS attachments_update_own_or_admin ON public.attachments;
DROP POLICY IF EXISTS attachments_delete_own_or_admin ON public.attachments;

CREATE POLICY attachments_select_all ON public.attachments
  FOR SELECT TO authenticated USING (true);
CREATE POLICY attachments_insert_all ON public.attachments
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid() AND NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY attachments_update_own_or_admin ON public.attachments
  FOR UPDATE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password())
  WITH CHECK (NOT public.is_viewer() AND NOT public.must_change_password());
CREATE POLICY attachments_delete_own_or_admin ON public.attachments
  FOR DELETE TO authenticated
  USING ((owner_id = auth.uid() OR public.is_admin()) AND NOT public.is_viewer()
         AND NOT public.must_change_password());

-- ============================================================
-- 6. 附件目标校验：去掉「同 owner」限制
-- ============================================================
-- 旧条件要求「附件的 owner 与被挂靠的行同属一人」，那是 owner 隔离模型下的产物。
-- 改造后数据全员共享，司机要给管理员录入的车辆传加油小票 —— 再按 owner 卡就传不上去了。
-- 现在只校验「目标行存在」（target_id 是多态列，建不了外键）。
-- ⛔ 【历史快照 · 请勿重放】
-- 本文件里的 attachments_check_target() 是 **007 当时的版本**，白名单只有 4 张表
-- （**不含 fuel_records**，油料表 2.1 才加）。在已经跑过 001 / 009 的库上重跑本文件，
-- 函数会被改回 4 表的旧版，后果是：**加油小票上传被 attachment_target_table_invalid 拦死**。
-- ⇒ 最终态见 `001_schema.sql`（5 张表）；这里只作历史记录，不需要改。
CREATE OR REPLACE FUNCTION public.attachments_check_target() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $fn$
DECLARE
  found integer;
BEGIN
  -- ⚠️ 必须先自己判表名，不能指望表上的 CHECK 兜底：
  --    BEFORE INSERT 触发器在 CHECK 之前执行，而 EXECUTE 拼出来的语句
  --    会先撞上「column does not exist」(42703)，把一次干净的参数校验变成看不懂的内部错误。
  IF NEW.target_table NOT IN ('vehicles', 'insurance_policies', 'maintenance_records', 'drivers') THEN
    RAISE EXCEPTION 'attachment_target_table_invalid' USING ERRCODE = '23514';
  END IF;

  EXECUTE format('SELECT count(*) FROM public.%I WHERE id = $1', NEW.target_table)
    INTO found USING NEW.target_id;
  IF found = 0 THEN
    -- ⚠️ 不要写 USING ... MESSAGE = '...'：RAISE 的第一个位置参数**就是** MESSAGE，
    --    再指定一次会抛 "RAISE option already specified: MESSAGE"（运行时 42601）。
    RAISE EXCEPTION 'attachment_target_not_found' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $fn$;

-- ============================================================
-- 7. touch_member：补上 display_name
-- ============================================================
-- 登录时由前端调用，登记 / 刷新本人档案。函数体内用 auth.uid() 定位本人那一行，
-- 满足「前端永不下发 user_id」这条既有约定。
--
-- ⚠️ 这是本项目一条铁律的来源：**绝不「无过滤 UPDATE 靠 RLS 收窄」**。
--    RLS 是 permissive 策略取 OR。普通用户只有 members_self_read 会收窄，
--    但管理员另有 members_admin_update（is_admin() → 全表）⇒ 每次登录都会把
--    **所有**成员行的 email / nickname / last_seen_at 覆写成管理员自己的值（静默、无报错）。
--    10-10 真踩过。所以这里必须用 WHERE user_id = auth.uid() 显式限定。
CREATE OR REPLACE FUNCTION public.touch_member(p_email text, p_nickname text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
DECLARE
  v_name text;
BEGIN
  -- app_users 对 authenticated 是 REVOKE ALL 的，但本函数是 DEFINER，读得到。
  -- `id::text = auth.uid()` 这个方向是安全的；反过来的 user_id::bigint 遇到非数字会抛错。
  SELECT u.display_name INTO v_name FROM public.app_users u WHERE u.id::text = auth.uid();

  UPDATE public.app_members
     SET email        = p_email,
         nickname     = p_nickname,
         display_name = COALESCE(v_name, display_name, p_nickname),
         last_seen_at = now()
   WHERE user_id = auth.uid();

  IF NOT FOUND THEN
    INSERT INTO public.app_members (user_id, email, nickname, display_name, role, active)
    VALUES (auth.uid(), p_email, p_nickname, COALESCE(v_name, p_nickname), 'editor', true);
  END IF;
END $fn$;

-- ============================================================
-- 8. 登录限流键：IP → IP + 姓名
-- ============================================================
-- 旧口径按 IP 限流。改成姓名登录后，同一个单位 NAT 出口 IP 相同，
-- 一个人连输 10 次会把全单位锁 15 分钟。键改成「IP|姓名」后互不牵连。
-- 旧记录是纯 IP 格式，格式不一致只会让人困惑，直接清掉（顺带解除可能存在的锁定）。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public'
                AND table_name   = 'app_login_attempts'
                AND column_name  = 'ip') THEN
    ALTER TABLE public.app_login_attempts RENAME COLUMN ip TO login_key;
  END IF;
END $$;

DELETE FROM public.app_login_attempts;

-- ============================================================
-- 9. 权限补齐
-- ============================================================
-- 新建的 sequence 不在 001 的 `GRANT ... ON ALL SEQUENCES` 覆盖范围内
-- （那条只覆盖执行那一刻已存在的对象，见 005 的说明）。
-- ⚠️ 刻意只动 service_role：重放 authenticated 的 GRANT 会把三张自建认证表
--    重新开给登录用户（密码哈希、refresh token 全在里面），那是一条静默的安全回归。
GRANT ALL ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- is_admin / is_viewer 既有的 REVOKE ... FROM PUBLIC 仍然有效
-- （CREATE OR REPLACE 不会重置权限）。is_viewer 刻意**不**从 PUBLIC / anon 收回：
-- 策略里的 NOT is_viewer() 在 anon 请求时也会被求值，收回了会报 42501 而不是干净地返回空。

COMMIT;

-- 让 PostgREST 重载 schema 缓存（新列、新函数、策略都在重载范围内）
NOTIFY pgrst, 'reload schema';
