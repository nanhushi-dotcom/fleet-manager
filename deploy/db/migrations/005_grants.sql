-- ============================================================
-- 005 service_role 授权补齐  [2026-10-11]
-- ============================================================
-- 背景（这是「全新初始化 ≠ 逐次迁移」被发现的第一处真实偏差）：
--   001_schema.sql 的授权块用的是
--     GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
--   这种「ALL ... IN SCHEMA」只覆盖**执行那一刻已存在**的对象。
--   之后 002 建的 app_viewers、003 建的 drivers（以及它们的 id 序列）
--   是在授权块**之后**才出现的，于是 live 库上：
--     service_role 对 app_viewers / drivers 无任何权限；
--     对 drivers_id_seq 无权限（004 的 attachments_id_seq 因为显式补过，是对的）。
--   表现：以 service_role 身份 SELECT app_viewers 会 42501 permission denied。
--   线上未被触发（前端 JWT 的角色是 authenticated，service_role 那条路没人走），
--   但「schema 指纹」这种回归手段会被它一直挂红，且将来写运维脚本时容易踩。
--
-- ⚠️ 本文件**刻意只动 service_role**，不重放 authenticated 的 GRANT。
--   原因：001 的授权块之后紧跟一条
--     REVOKE ALL ON public.app_users, app_refresh_tokens, app_login_attempts
--       FROM anon, authenticated, PUBLIC;
--   重放 `GRANT ... TO authenticated` 会把这三张自建认证表**重新开给登录用户**
--   （密码哈希、refresh token 全在里面）。那是一条静默的安全回归。
--   authenticated 在 live 上本来就是对的，不需要补。
--
-- 只 GRANT、不 REVOKE 任何东西 —— 可重复执行，不会让权限变紧。
-- 执行（注意 docker exec 必须带 -i）：
--   docker exec -i fleet-db psql -U postgres -d fleet \
--     -v ON_ERROR_STOP=1 -f - < 005_grants.sql
--   不带 -i 时 heredoc 的 SQL 一条都不执行、也不报错、退出码还是 0。
--
-- 注意：本文件是 .sql，注释只能用 --（# 会让 psql 报 syntax error 并整体中止）。

BEGIN;

GRANT ALL ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

COMMIT;

-- 让 PostgREST 重载（权限缓存也在重载范围内）。
NOTIFY pgrst, 'reload schema';
