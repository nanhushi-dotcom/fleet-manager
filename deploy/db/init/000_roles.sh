#!/bin/sh
# 建角色。放在 .sh 里是因为 docker-entrypoint-initdb.d 的 .sql 拿不到 psql 变量，
# 没法把 AUTHENTICATOR_PASSWORD 传进去。
#
# 跑在 postgres 超级用户下（PG 的 initdb 流程），所以能 CREATE ROLE ... BYPASSRLS。
# 文件名以 000_ 开头，保证早于 001_schema.sql 执行（entrypoint 按字典序跑）。
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  CREATE ROLE anon          NOLOGIN NOINHERIT;
  CREATE ROLE authenticated NOLOGIN NOINHERIT;
  CREATE ROLE service_role  NOLOGIN NOINHERIT BYPASSRLS;
  CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD '$AUTHENTICATOR_PASSWORD';
  GRANT anon, authenticated, service_role TO authenticator;
EOSQL
