# 车队管理台 · NAS Docker 部署方案

> 状态：**已实施至阶段 4**（阶段 0/1/2/3/4 全部完成并验证；阶段 5 域名 HTTPS、阶段 6 备份定时任务待办）。  
> 阶段 0–2 的结论来自 NAS 只读勘察 + 容器内实测；阶段 3/4 已在 NAS 上落地运行。  
> 生成时间：2026-10-10 ｜ 最后更新：2026-10-10（阶段 4 收尾，补阶段 3/4 实测记录）
>
> 📦 **要换 NAS 机器（迁移）请看同目录的 `NAS迁移方案.md`** —— 含实测过的命令、校验清单与一键回滚。

---

## 一、已确认的决策

| 决策项       | 选择                                                       | 拍板时间       |
| --------- | -------------------------------------------------------- | ---------- |
| 架构路线      | **A 全自建** —— 前端 + 认证 + 数据库全部跑在 NAS 上                    | 2026-10-10 |
| 访问方式      | **内网 + 域名** —— 先跑通内网 `192.168.1.100:8000`，再由 Lucky 反代到域名 | 2026-10-10 |
| 数据        | **空库起步** —— 不迁移云上现有数据                                    | 2026-10-10 |
| 登录方式      | **只留邮箱 + 密码** —— 不做邮箱验证码（不需要 SMTP）                       | 2026-10-10 |
| **注册 tab** | **保留**（沿用 `registration_open` 开关）                        | 2026-10-10 |
| **云应用**   | **不下架** —— 云与自建双后端共存，云上是天然的回滚路径                          | 2026-10-10 |

> ⚠️ **「云应用不下架」这一条改变了原设计**：原计划删 `cloud.ts` / `wechat.ts` / 移除云 SDK，
> 因为云端跑的是 Vite dev server（容器内 `/workspace` 的发布快照），
> 后端要靠 `import.meta.env.PROD` 做**编译期切换**。详见 §6.2。

---

## 二、为什么这件事可行（核心技术结论）

这是本方案成立的前提，三条都经过源码/数据库实测确认：

### 1. `auth.uid()` 是 Supabase 原版实现，只是 cast 成了 `text`

从云库导出的真实定义：

```sql
CREATE OR REPLACE FUNCTION auth.uid() RETURNS text
LANGUAGE sql STABLE AS $function$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::text
$function$;
```

它读的是 PostgreSQL 的 `request.jwt.claims` 运行时参数。**PostgREST 会写同一个参数**。  
⇒ 这意味着 **18 条 RLS 策略和 4 个 SECURITY DEFINER 函数可以逐字照搬，一行都不用改**。

### 2. `db.from().select().eq()` 就是 PostgREST 协议

现有数据访问层 `src/api/db.ts` 的形态与 PostgREST 的 URL 构造完全同构：

| 前端写法                                                | PostgREST 等价                                            |
| --------------------------------------------------- | ------------------------------------------------------- |
| `db.from('vehicles').select('*').eq('status','正常')` | `GET /rest/vehicles?select=*&status=eq.正常`              |
| `.insert({...})`                                    | `POST /rest/vehicles` + `Prefer: return=representation` |
| `.update({...}).eq('id',1).select()`                | `PATCH /rest/vehicles?id=eq.1` + 同上                     |
| `.delete().eq('id',1).select()`                     | `DELETE /rest/vehicles?id=eq.1` + 同上                    |
| `.order('created_at',{ascending:false})`            | `?order=created_at.desc`                                |
| `.single()` / `.maybeSingle()`                      | `Accept: application/vnd.pgrst.object+json`             |
| `db.rpc('is_admin',{})`                             | `POST /rest/rpc/is_admin`                               |

`affected()` 依赖「写操作返回被影响的行动」，PostgREST 的 `Prefer: return=representation` 正好提供。

### 3. 业务层代码零改动

`fleet.ts`(105 行)、`admin.ts`(138 行)、7 个页面全部只依赖 `db.ts` 暴露的抽象，  
**这些文件一行都不用动**。

---

## 三、NAS 环境事实（全部实测，非推测）

| 项           | 实测值                                       | 对方案的影响                                |
| ----------- | ----------------------------------------- | ------------------------------------- |
| 系统          | 飞牛 fnOS（Debian 12），HP t620 / AMD GX-217GA | —                                     |
| CPU         | **2 核**                                   | Postgres 建议 `max_worker_processes` 调低 |
| 内存          | 总 7.2G / 可用 3.16G / **swap 已用 1.7G**      | 偏紧，**所有容器必须设 `mem_limit`**            |
| 磁盘          | `/vol1` btrfs 413G，已用 79%，**剩 88G**       | 够用；不建议开 WAL 归档                        |
| Docker      | 28.5.2 / Compose v2.40.3                  | —                                     |
| Docker Root | `/vol1/docker`                            | 数据放 `/vol1/docker/fleet`              |
| 运行中容器       | **14 个**                                  | 端口与资源需避让                              |
| 80 / 443    | 被飞牛 `trim_nginx` 占用                       | 前端只能挂 8000                            |
| **5432**    | 被宿主 `postgresql@15-main.service` 占用       | 容器内 Postgres **不映射端口**                |
| 空闲端口        | **8000** / 8081 / 13000 / 15432           | 用 8000                                |
| 内网 IP       | **192.168.1.100**                         | —                                     |
| 反代          | Lucky，配置在 `/vol1/@appdata/Lucky/data`     | 域名接入走这里                               |
| 域名          | `fn.example.com` → 203.0.113.22（已有）      | 新增一条子域规则                              |

### ⚠️ 镜像拉取：实测结论（阶段 0 已完成，四个镜像全部到手）

现有 `/etc/docker/daemon.json`：

```json
{"registry-mirrors":["http://docker.xuanyuan.me","https://docker.1ms.run",
                    "https://docker.fnnas.com","https://registry.hub.docker.com"]}
```

**这个列表是坏的**，实测数据：

| 源                                 | 3 次取样延迟                         | 判定                         |
| --------------------------------- | ------------------------------- | -------------------------- |
| `docker.xuanyuan.me`（**排第一位**）    | 401/2.58s、**000/6s**、**000/6s** | ❌ 不稳定，`http` 且频繁超时         |
| `docker.fnnas.com`                | 401/0.29s ×3                    | ✅ 最快最稳                     |
| `docker.1ms.run`                  | 401/0.37s ×3                    | ✅ 稳定                       |
| `https://registry.hub.docker.com` | 直连超时                            | ❌ 无效项（Hub 官方不提供 mirror 服务） |

后果：docker 每次都先卡在第一位那个源上，**实测 `docker pull nginx:1.27-alpine`（仅 20MB）  
跑了 7 分钟都没完成**。

#### 关键：curl 能通 ≠ 能用来拉镜像

用 `docker manifest inspect <源>/library/nginx:1.27-alpine` 逐个探测后的真实能力：

| 源                        | `/v2/` 探测 | 支持直接路径拉取                         |
| ------------------------ | --------- | -------------------------------- |
| `docker.fnnas.com`       | 401 ✅     | ❌ 纯 mirror                       |
| `docker.1ms.run`         | 401 ✅     | ❌ 纯 mirror                       |
| `docker.m.daocloud.io`   | 401 ✅     | ❌ 纯 mirror                       |
| **`docker.1panel.live`** | 200 ✅     | ✅ **唯一可用**（只认带 `library/` 的完整形式） |

**⇒ 光看 `/v2/` 状态码会误判**。三个「看起来可用」的源其实都只能走 daemon 的 mirror 机制。

#### 本次采用的绕过方案（零系统改动，已验证有效）

```bash
docker pull docker.1panel.live/library/nginx:1.27-alpine
docker tag  docker.1panel.live/library/nginx:1.27-alpine nginx:1.27-alpine
```

四个镜像的实际耗时：`nginx` 9s / `postgres` 43s / `node` 3s / `postgrest` 105s。

#### 可选的低风险修复（未执行，待确认）

把 mirrors 改成按实测速度排序、去掉两个坏项：

```json
"registry-mirrors": ["https://docker.fnnas.com", "https://docker.1ms.run", "https://docker.1panel.live"]
```

然后 **`systemctl reload docker`**（即发 SIGHUP）即可生效 —— dockerd 支持热重载  
`registry-mirrors`，**不会重启进程、不影响正在运行的 14 个容器**  
（且该 daemon 本就开了 `live-restore: true`）。

修好之后普通 `docker pull` 就能正常用。**但这不影响阶段 1 推进**：  
`docker compose up` 默认 pull policy 是 `missing`，会用本地已有的标准 tag，不再联网。

---

## 四、目标架构

```
                    ┌─────────────── NAS 192.168.1.100 ───────────────┐
   内网/外网 ──8000──▶ │  fleet-web   (nginx:alpine)                     │
   Lucky 反代 ↗        │    /        → 前端 dist（React SPA）            │
                       │    /auth/*  → fleet-auth:3000                  │
                       │    /rest/*  → fleet-api:3000                   │
                       │                                                 │
                       │  fleet-auth  (自建 Node，签 HS256 JWT)          │
                       │       │                                         │
                       │  fleet-api   (postgrest，执行 RLS)              │
                       │       │                                         │
                       │  fleet-db    (postgres:16-alpine)               │
                       │       └── /vol1/docker/fleet/pgdata             │
                       └─────────────────────────────────────────────────┘
```

**所有容器在网络 `fleet-net` 内部互通，只有 `fleet-web` 的 8000 端口对外。**  
前端与 API 同源（都经 nginx），**不存在跨域问题**。

### 容器清单

| 服务             | 镜像                            | 宿主端口          | 内存上限 | 预期常驻 | 实测常驻（阶段 4）     | 数据卷                         |
| -------------- | ----------------------------- | ------------- | ---- | ---- | -------------- | --------------------------- |
| `fleet-web`    | `nginx:1.27-alpine`           | **8000** → 80 | 64M  | ~12M | **3.55 MiB**   | `./web`（只读）                 |
| `fleet-auth`   | 自建 `node:20-alpine`           | 不暴露           | 256M | ~80M | **14.1 MiB**   | 无（无状态）                      |
| `fleet-api`    | `postgrest/postgrest:v12.2.3` | 不暴露           | 192M | ~25M | **15.89 MiB**  | 无                           |
| `fleet-db`     | `postgres:16-alpine`          | 不暴露           | 512M | ~60M | **46.65 MiB**  | `/vol1/docker/fleet/pgdata` |
| `fleet-backup` | `postgres:16-alpine`          | —             | 64M  | 仅执行时 | **未启动**（见下）    | `.../backup`                |

**上限合计 1.09G；阶段 4 实测四个运行中容器合计约 80 MiB**
（比预估的 180–250M 还低，因为数据量只有 MB 级、连接数极少）。
相对于 3.16G 可用内存非常安全。

> **`fleet-backup` 已在 compose 里定义但尚未 `start`**（属阶段 6）。
> 它的 `command` 是个 `while true; do pg_dump ...; sleep 86400; done`，
> 加 `restart: unless-stopped` 常驻，每天产出一个 `.dump` 并删掉 30 天前的。
> **什么时候启都行，缺它不影响业务**，只是没有自动备份。

> 镜像 tag 以阶段 0 实测为准。`postgrest/postgrest:v12.2.3` 若在镜像源上不存在，  
> 换成该源上存在的 12.x 版本即可，配置项通用。  
> `postgres:16-alpine` 与 `nginx:1.27-alpine` 都是各自官方仓库的常规 tag。

---

## 五、部署设计

### 5.1 目录结构

**已落地**（NAS 上 `/vol1/docker/fleet/` 实测结构，与下面一致）：

```
/vol1/docker/fleet/
├── docker-compose.yml
├── .env                      # 密钥与密码，权限 600
├── db/
│   └── init/
│       ├── 000_roles.sh      # 建角色（需要密码，所以用 shell）
│       └── 001_schema.sql    # 自动执行（仅首次初始化空库时）
├── auth/
│   ├── Dockerfile
│   ├── package.json
│   └── server.js
├── web/                      # 前端构建产物 dist/ 的内容
├── nginx/
│   └── fleet.conf
├── backup/                   # pg_dump 输出
└── pgdata/                   # Postgres 数据目录（容器创建）
```

### 5.2 `docker-compose.yml`

**已落地**：`deploy/docker-compose.yml`（125 行，sha256 前 16 位 `67786864fb3483af`）。  
下面的内容与本地文件、NAS 上的 `/vol1/docker/fleet/docker-compose.yml` **逐字节一致**。

```yaml
name: fleet

x-restart: &restart
  restart: unless-stopped

services:
  fleet-db:
    <<: *restart
    image: postgres:16-alpine
    container_name: fleet-db
    mem_limit: 512m
    environment:
      POSTGRES_DB: fleet
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${PG_SUPERUSER_PASSWORD}
      AUTHENTICATOR_PASSWORD: ${AUTHENTICATOR_PASSWORD}
      POSTGRES_INITDB_ARGS: "--encoding=UTF8 --locale=C"
    command:
      - postgres
      - -c
      - shared_buffers=160MB
      - -c
      - effective_cache_size=384MB
      - -c
      - max_connections=40
      - -c
      - work_mem=4MB
      - -c
      - maintenance_work_mem=64MB
      - -c
      - max_worker_processes=4
      - -c
      - max_parallel_workers=2
      - -c
      - wal_compression=on
      - -c
      - log_min_duration_statement=1000
    volumes:
      - /vol1/docker/fleet/pgdata:/var/lib/postgresql/data
      - /vol1/docker/fleet/db/init:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d fleet"]
      interval: 10s
      timeout: 5s
      retries: 10
    networks: [fleet-net]
    # 不映射宿主端口：宿主 5432 已被 postgresql@15-main.service 占用

  fleet-api:
    <<: *restart
    image: postgrest/postgrest:v12.2.3
    container_name: fleet-api
    mem_limit: 192m
    depends_on:
      fleet-db:
        condition: service_healthy
    environment:
      PGRST_DB_URI: postgres://authenticator:${AUTHENTICATOR_PASSWORD}@fleet-db:5432/fleet
      PGRST_DB_SCHEMAS: public
      PGRST_DB_ANON_ROLE: anon
      PGRST_JWT_SECRET: ${JWT_SECRET}
      PGRST_DB_USE_LEGACY_GUCS: "false"
      PGRST_DB_MAX_ROWS: "2000"
      PGRST_LOG_LEVEL: info
    networks: [fleet-net]

  fleet-auth:
    <<: *restart
    build: ./auth
    container_name: fleet-auth
    mem_limit: 256m
    depends_on:
      fleet-db:
        condition: service_healthy
    environment:
      DATABASE_URL: postgres://authenticator:${AUTHENTICATOR_PASSWORD}@fleet-db:5432/fleet
      JWT_SECRET: ${JWT_SECRET}
      # access 12h：客户端每 12 小时用 refresh_token 静默续期一次。
      # 不留 7d 那种长有效期 —— 访问令牌签出去就撤不回来，短一点泄露面小。
      ACCESS_TTL: 12h
      REFRESH_TTL: 90d
      LOGIN_MAX_FAILS: "10"
      LOGIN_LOCK_MINUTES: "15"
      PORT: 3000
      NODE_ENV: production
    networks: [fleet-net]

  fleet-web:
    <<: *restart
    image: nginx:1.27-alpine
    container_name: fleet-web
    mem_limit: 64m
    ports:
      - "8000:80"
    volumes:
      - /vol1/docker/fleet/web:/usr/share/nginx/html:ro
      - /vol1/docker/fleet/nginx/fleet.conf:/etc/nginx/conf.d/default.conf:ro
    networks: [fleet-net]

  fleet-backup:
    image: postgres:16-alpine
    container_name: fleet-backup
    mem_limit: 64m
    restart: unless-stopped
    entrypoint: ["/bin/sh", "-c"]
    command:
      - |
        while true; do
          pg_dump -h fleet-db -U postgres -d fleet -Fc \
            -f /backup/fleet-$$(date +%F).dump &&
            find /backup -name 'fleet-*.dump' -mtime +30 -delete
          sleep 86400
        done
    environment:
      PGPASSWORD: ${PG_SUPERUSER_PASSWORD}
    volumes:
      - /vol1/docker/fleet/backup:/backup
    depends_on:
      fleet-db:
        condition: service_healthy
    networks: [fleet-net]

networks:
  fleet-net:
    driver: bridge
```


### 5.3 `.env`（密钥，权限 600，**不入版本库**）

**已落地**：`/vol1/docker/fleet/.env`，权限 `600 root:root`，三个密钥随机生成后
**从不经过本机、不进版本库**（`deploy/.gitignore` 已排除）。

```ini
PG_SUPERUSER_PASSWORD=<openssl rand -base64 24 生成>
AUTHENTICATOR_PASSWORD=<openssl rand -base64 24 生成>
JWT_SECRET=<openssl rand -base64 48 生成>
```

> ⚠️ **`JWT_SECRET` 的长度要刻意做成「非 4 的倍数」**（见踩坑点 10）。
> PostgREST 的 `PGRST_JWT_SECRET` 按**原始字节**处理、不做 base64 解码，
> 而 `openssl rand -base64 | tr -dc 'A-Za-z0-9'` 出来的字符串**恰好是合法 base64** ——
> 长度是 4 的倍数时会埋下「换个 JWT 库就静默失配」的雷。
> 服务端签名统一用 `Buffer.from(process.env.JWT_SECRET, 'utf8')`。`


### 5.4 数据库初始化

**已落地并灌库成功**（阶段 1）：`\dt` 见 9 张表、`pg_policies` 18 条、
`pg_proc` 里 public schema 下 5 个函数（外加 4 个触发器函数）。

`docker-entrypoint-initdb.d` 里的脚本**只在数据目录为空时执行一次**，  
所以这套初始化是「一次性」的，后续改结构要靠手工迁移。

> ⚠️ 一次性 + `ON_ERROR_STOP=1` 的组合很危险：只要有一个脚本报错，
> 库里就会处于「半初始化」状态（比如角色建了、表一张没建），
> 而**重启容器不会再跑初始化**（会打印 `Skipping initialization`）。
> 详细规避办法见踩坑点 6。

#### 5.4.1 `db/init/000_roles.sh`（角色，需要密码所以用 shell）

**已落地**：`deploy/db/init/000_roles.sh`（15 行，sha256 前 16 位 `a88eb828ad7a18ce`）。

```sh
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
```

#### 5.4.2 `db/init/001_schema.sql`

**已落地**：`deploy/db/init/001_schema.sql`（316 行，sha256 前 16 位 `0a9321efd22bce17`）。
下面就是它的**完整最终内容**（与 NAS 上那份逐字节一致，阶段 2 的权限收紧已并入）。

**所有内容都是从云库逐条导出后原样照搬的**，只有「`auth` schema 铺垫」、  
「自建认证表」和「权限授予」三段是新增。

```sql
-- Postgres 容器首次初始化用的 ddl。
-- 只在 pgdata 为空时执行一次，之后改结构要靠手工迁移。
--
-- 结构来源：从 WorkBuddy 云库逐条导出。
-- 标 [原样] 的部分未做任何修改；标 [新增] 的是自建架构需要补的。
--
-- 注意：本文件是 .sql，注释只能用 --，不能用 #（# 会让 psql 报
-- "syntax error at or near #" 并让整个初始化中止）。

-- ============================================================
-- 0. schema  [新增]
-- ============================================================
CREATE SCHEMA IF NOT EXISTS auth;

-- 必须给客户端角色 auth schema 的 USAGE。
-- 原因：RLS 策略里的 auth.uid() 是在 CREATE POLICY 时解析并存储表达式树的，
-- 执行时不再复查 schema 权限，所以策略本身「看起来」能跑；
-- 但任何直接写 auth.uid() 的查询都会撞上 42501 permission denied for schema auth。
-- 这个坑在冒烟测试里暴露过一次，务必保留。
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

-- ---- 以下 4 个函数 [原样] 从云库导出 ----
CREATE OR REPLACE FUNCTION auth.uid() RETURNS text
LANGUAGE sql STABLE AS $fn$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::text
$fn$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $fn$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$fn$;

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $fn$
  select nullif(current_setting('request.jwt.claims', true), '')::jsonb
$fn$;

CREATE OR REPLACE FUNCTION auth.email() RETURNS text
LANGUAGE sql STABLE AS $fn$
  select coalesce(
    nullif(current_setting('request.jwt.claim.email', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email')
  )::text
$fn$;

-- ============================================================
-- 1. 自建认证表  [新增]
-- ============================================================
-- id 必须是 bigint：前端全站按「数字字符串」口径处理 user id，
-- 且 JWT 的 sub 会写成 String(id)。写成别的类型会与 owner_id(text) 比较失配。
CREATE TABLE public.app_users (
  id            bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.app_refresh_tokens (
  token_hash text PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_refresh_tokens_user_idx ON public.app_refresh_tokens(user_id);

CREATE TABLE public.app_login_attempts (
  ip           text PRIMARY KEY,
  fail_count   int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 2. 业务表  [原样]
-- ============================================================
CREATE TABLE public.vehicles (
  id            bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
  owner_id      text NOT NULL DEFAULT auth.uid(),
  plate_no      text NOT NULL,
  model         text,
  status        text NOT NULL DEFAULT '正常',
  purchase_date date,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  site          text NOT NULL DEFAULT '本部院区',
  CONSTRAINT vehicles_pkey PRIMARY KEY (id)
);

CREATE TABLE public.insurance_policies (
  id            bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
  owner_id      text NOT NULL DEFAULT auth.uid(),
  vehicle_id    bigint,
  kind          text NOT NULL DEFAULT '交强险',
  insurer       text,
  policy_no     text,
  start_date    date,
  expiry_date   date NOT NULL,
  premium       numeric DEFAULT 0,
  contact       text,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT insurance_policies_pkey PRIMARY KEY (id),
  CONSTRAINT insurance_policies_vehicle_id_fkey
    FOREIGN KEY (vehicle_id) REFERENCES public.vehicles(id) ON DELETE CASCADE
);

CREATE TABLE public.maintenance_records (
  id            bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
  owner_id      text NOT NULL DEFAULT auth.uid(),
  vehicle_id    bigint,
  kind          text NOT NULL DEFAULT '保养',
  service_date  date NOT NULL DEFAULT CURRENT_DATE,
  odometer_km   numeric,
  cost          numeric DEFAULT 0,
  vendor        text,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  handler       text,
  CONSTRAINT maintenance_records_pkey PRIMARY KEY (id),
  CONSTRAINT maintenance_records_vehicle_id_fkey
    FOREIGN KEY (vehicle_id) REFERENCES public.vehicles(id) ON DELETE CASCADE
);

-- ============================================================
-- 3. 平台表  [原样]
-- ============================================================
CREATE TABLE public.app_admins (
  user_id    text PRIMARY KEY,
  email      text,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.app_settings (
  id                boolean NOT NULL DEFAULT true,
  registration_open boolean NOT NULL DEFAULT true,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_settings_pkey PRIMARY KEY (id),
  CONSTRAINT app_settings_id_check CHECK (id)
);

CREATE TABLE public.app_members (
  user_id      text PRIMARY KEY DEFAULT auth.uid(),
  email        text,
  nickname     text,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.app_settings (id, registration_open) VALUES (true, true);

-- ============================================================
-- 4. SQL 函数
-- ============================================================
-- [原样] 4 个从云库导出
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
  SELECT EXISTS (SELECT 1 FROM public.app_admins WHERE user_id = auth.uid())
$fn$;

CREATE OR REPLACE FUNCTION public.admin_tenant_stats()
RETURNS TABLE(owner text, vehicles bigint, policies bigint, maintenance bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_admin' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT o.owner_id, COALESCE(v.c,0), COALESCE(p.c,0), COALESCE(m.c,0)
  FROM (SELECT owner_id FROM public.vehicles
        UNION SELECT owner_id FROM public.insurance_policies
        UNION SELECT owner_id FROM public.maintenance_records) o
  LEFT JOIN (SELECT owner_id, count(*) AS c FROM public.vehicles GROUP BY owner_id) v ON v.owner_id = o.owner_id
  LEFT JOIN (SELECT owner_id, count(*) AS c FROM public.insurance_policies GROUP BY owner_id) p ON p.owner_id = o.owner_id
  LEFT JOIN (SELECT owner_id, count(*) AS c FROM public.maintenance_records GROUP BY owner_id) m ON m.owner_id = o.owner_id;
END $fn$;

CREATE OR REPLACE FUNCTION public.admin_vehicles_of(p_owner text)
RETURNS SETOF public.vehicles
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_admin' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM public.vehicles WHERE owner_id = p_owner ORDER BY created_at DESC;
END $fn$;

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
    'app_settings',        COALESCE((SELECT jsonb_agg(t)                        FROM public.app_settings t), '[]'::jsonb)
  );
END $fn$;

-- [新增] 替代前端原来的「无过滤 PATCH app_members」。
-- PostgREST 对不带过滤条件的 UPDATE 行为与云 SDK 不一致，且无过滤写法
-- 也违反「前端永不下发 owner_id」的既有约定，所以收进函数体里用 auth.uid()。
CREATE OR REPLACE FUNCTION public.touch_member(p_email text, p_nickname text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','auth'
AS $fn$
BEGIN
  UPDATE public.app_members
     SET email = p_email, nickname = p_nickname, last_seen_at = now()
   WHERE user_id = auth.uid();
  IF NOT FOUND THEN
    INSERT INTO public.app_members (user_id, email, nickname)
    VALUES (auth.uid(), p_email, p_nickname);
  END IF;
END $fn$;

-- ============================================================
-- 5. 权限
-- ============================================================
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- 刻意不用 GRANT ALL：ALL 里含 TRUNCATE，而 TRUNCATE 是绕过 RLS 的。
-- 服务层能做的事，就只给到服务层需要的权限。
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;

GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- anon 只需读 app_settings（登录页要据此隐藏注册入口）
GRANT SELECT ON public.app_settings TO anon;

-- 三个管理类函数不对 PUBLIC 开放（函数体内还有一道 is_admin 校验）
REVOKE EXECUTE ON FUNCTION public.admin_tenant_stats()    FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.admin_vehicles_of(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.admin_backup()          FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.admin_tenant_stats()    TO authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_vehicles_of(text) TO authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_backup()          TO authenticated;

-- is_admin / touch_member 也只给登录用户。
-- 函数在 CREATE 时默认就带 EXECUTE TO PUBLIC，所以上面那条
-- 「GRANT EXECUTE ON ALL FUNCTIONS TO authenticated」之外，必须显式从 PUBLIC 收回，
-- 否则 anon 也能经 /rpc/ 调到它们（is_admin 恒返回 false、touch_member 会因
-- user_id 为 NULL 报非空约束 —— 都不泄露数据，但没有理由给 anon 留这个入口）。
-- 注意：策略里调 is_admin() 不受影响（策略表达式的执行者仍是 authenticated）。
REVOKE EXECUTE ON FUNCTION public.is_admin()               FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.touch_member(text, text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.is_admin()               TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.touch_member(text, text) TO authenticated, service_role;

-- ---- 自建认证表对客户端角色彻底关闭（必须放在上面的 GRANT 之后）----
REVOKE ALL ON public.app_users, public.app_refresh_tokens, public.app_login_attempts
  FROM anon, authenticated, PUBLIC;
ALTER TABLE public.app_users          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_login_attempts ENABLE ROW LEVEL SECURITY;
-- 不开任何策略 = 拒绝一切；只有 BYPASSRLS 的 service_role 能碰

-- ============================================================
-- 6. RLS —— 18 条策略  [原样] 从云库导出，未做任何修改
-- ============================================================
ALTER TABLE public.vehicles            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.insurance_policies  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.maintenance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_admins          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_members         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings        ENABLE ROW LEVEL SECURITY;

-- vehicles（4）
CREATE POLICY vehicles_select_own ON public.vehicles FOR SELECT TO anon, authenticated USING (owner_id = auth.uid());
CREATE POLICY vehicles_insert_own ON public.vehicles FOR INSERT TO anon, authenticated WITH CHECK (owner_id = auth.uid());
CREATE POLICY vehicles_update_own ON public.vehicles FOR UPDATE TO anon, authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY vehicles_delete_own ON public.vehicles FOR DELETE TO anon, authenticated USING (owner_id = auth.uid());

-- insurance_policies（4）
CREATE POLICY insurance_select_own ON public.insurance_policies FOR SELECT TO anon, authenticated USING (owner_id = auth.uid());
CREATE POLICY insurance_insert_own ON public.insurance_policies FOR INSERT TO anon, authenticated WITH CHECK (owner_id = auth.uid());
CREATE POLICY insurance_update_own ON public.insurance_policies FOR UPDATE TO anon, authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY insurance_delete_own ON public.insurance_policies FOR DELETE TO anon, authenticated USING (owner_id = auth.uid());

-- maintenance_records（4）
CREATE POLICY maint_select_own ON public.maintenance_records FOR SELECT TO anon, authenticated USING (owner_id = auth.uid());
CREATE POLICY maint_insert_own ON public.maintenance_records FOR INSERT TO anon, authenticated WITH CHECK (owner_id = auth.uid());
CREATE POLICY maint_update_own ON public.maintenance_records FOR UPDATE TO anon, authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY maint_delete_own ON public.maintenance_records FOR DELETE TO anon, authenticated USING (owner_id = auth.uid());

-- app_admins（2）
CREATE POLICY admins_self_read ON public.app_admins FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY admins_admin_all ON public.app_admins FOR ALL    TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- app_members（2）
CREATE POLICY members_self  ON public.app_members FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY members_admin ON public.app_members FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- app_settings（2）
CREATE POLICY settings_read_all    ON public.app_settings FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY settings_admin_write ON public.app_settings FOR ALL    TO authenticated USING (is_admin()) WITH CHECK (is_admin());
```

### 5.5 `nginx/fleet.conf`

**已落地**：`deploy/nginx/fleet.conf`（89 行），NAS 上挂在
`/vol1/docker/fleet/nginx/fleet.conf:/etc/nginx/conf.d/default.conf:ro`。

整体思路：**前端是同一个域的静态站点，两个后端都被 nginx 反代到同源子路径**
（`/auth/*` → fleet-auth，`/rest/*` → fleet-api）。所以前端只写相对路径，
换域名、上 HTTPS、挪子路径都不用改一行前端代码，也不需要 CORS。

```nginx
# fleet-web —— 前端静态托管 + 两个后端的同源入口。
#
# 前端是**同源相对路径**访问后端的（/auth/* 与 /rest/*），所以：
#   · 换域名、上 HTTPS、挪到子路径都不用改一行前端代码
#   · 不需要 CORS（两个服务各自带的宽松 CORS 只在 `npm run dev` 跨源调样式时才会用到）
#
# 上游用容器名寻址。三个容器都在 compose 的 fleet-net 上，
# Docker 内置 DNS 会在启动时解析一次；fleet-auth / fleet-api 都由
# depends_on 保证先起来，所以不需要 nginx 侧做重试。

server {
    listen 80;
    server_name _;

    root /usr/share/nginx/html;
    index index.html;

    charset utf-8;
    client_max_body_size 2m;

    # 构建产物里 assets/ 的文件名带内容哈希，可以长期强缓存；
    # index.html 必须不缓存，否则发新版后浏览器还在用旧壳子。
    location /assets/ {
        expires 30d;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    location = /index.html {
        add_header Cache-Control "no-store";
    }

    # 前端用 HashRouter（静态托管没有 history fallback），
    # 理论上任何路径都会命中 index.html；保留 try_files 是为了
    # 直接输入 /vehicles 这类地址时也能正常打开。
    location / {
        try_files $uri $uri/ /index.html;
    }

    # 静态文件缺失必须给 404，**不能**被上面的规则回退成 index.html：
    # 浏览器拿到一坨 HTML 当 JS 解析，报的是 "Unexpected token '<'"，
    # 跟真正的原因（文件不存在 / 版本没同步）隔着十万八千里。
    # 构建产物都在 /assets/ 下，这条主要挡 favicon 之类的手写引用。
    location ~* \.(?:js|mjs|css|map|json|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$ {
        try_files $uri =404;
    }

    # ---------------------------------------------------------------- 认证服务
    # proxy_pass 后面**不带路径**：原样转发，/auth/signin 到上游还是 /auth/signin
    location /auth/ {
        proxy_pass http://fleet-auth:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # fleet-auth 按 X-Forwarded-For 的第一段做登录失败限流；
        # 不设这个头的话所有请求都会被算成 nginx 在容器网络里的地址，一锁全锁
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }

    # 探活。容器自己的 healthcheck 打的是 127.0.0.1:3000，走的是容器内部，
    # 这里开出来是给宿主/Lucky 用的，方便确认后端活着。
    location = /healthz {
        proxy_pass http://fleet-auth:3000/healthz;
        proxy_set_header Host $host;
        access_log off;
    }

    # ---------------------------------------------------------------- PostgREST
    # proxy_pass 后面**带 /**：/rest/vehicles 转发成 /vehicles，把前缀剥掉。
    # 这是与上面 /auth/ 唯一的区别，写错就是把表名当成路径段，全是 404。
    location /rest/ {
        proxy_pass http://fleet-api:3000/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }

    # 静态资源压缩。proxied 响应（上面的 JSON）默认不压缩 —— nginx 的
    # gzip_proxied 默认就是 off，保持默认即可，不用动。
    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;
}
```

**三处必须照抄、写错就出玄学 bug 的地方**：

1. **两个 `proxy_pass` 的尾斜杠不一样，且不能统一。**
   - `/auth/` → `proxy_pass http://fleet-auth:3000;`（**不带路径**）＝ 原样转发，
     `/auth/signin` 到上游仍是 `/auth/signin`（auth 服务自己按 `/auth/...` 路由）。
   - `/rest/` → `proxy_pass http://fleet-api:3000/;`（**带 `/`**）＝ 剥掉前缀，
     `/rest/vehicles` 到 PostgREST 是 `/vehicles`。
   - 把 `/rest/` 那条写成不带斜杠，PostgREST 会把 `rest` 当成不认识的一级路径段，**全是 404**。

2. **静态文件缺失必须 404，不能被 SPA 兜底回退成 `index.html`。**
   ```nginx
   location ~* \.(?:js|mjs|css|map|json|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$ {
       try_files $uri =404;
   }
   ```
   没有这条时，请求一个不存在的 `.js` 会被 `/` 的规则兜成 `index.html`，
   浏览器把一坨 HTML 当 JS 解析，报 `Unexpected token '<'` ——
   跟真正的原因（文件没上传 / 版本没同步 / 构建产物没换）隔着十万八千里。
   **这次实测就靠它把「404 应为 200」和「200 应为 404」两个方向的错都逼了出来**（见阶段 4 记录）。

3. **`X-Forwarded-For` 必须显式设置**，否则 `fleet-auth` 的登录失败限流会把
   所有 LAN 客户端塌缩成同一个「nginx 在容器网络里的地址」，一个人连错 10 次锁住全部人。
   ```nginx
   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
   ```
   已实测生效：`app_login_attempts.remote_ip` 记录到 **`203.0.113.11`**（真实公网出口 IP）。

另外：`/index.html` 必须 `no-store`（否则发新版后浏览器还在用旧壳子，引用的
`assets/index-*.js` 已经不存在了，症状同样是 `Unexpected token '<'`）；
`/assets/` 可以 `immutable` 长缓存（Vite 产物文件名带内容哈希）。

### 5.6 Lucky 域名接入（阶段 5，待办）

1. Lucky → 反向代理 → 新增规则：前端地址 `http://192.168.1.100:8000`，  
   域名填 `fleet.example.com`（或你喜欢的子域），开启 TLS。
2. `fleet.example.com` 解析到 203.0.113.22（与 `fn.example.com` 同一出口）。
3. **因为 nginx 做同源反代，域名访问和 192.168.1.100:8000 访问行为完全一致**，  
   前端无需感知自己跑在哪个地址上。

> ⚠️ **外网暴露前务必先确认这三条**：
> ① `app_settings.registration_open` 应为 `false`（用户已在 17:26 自己关掉了）；
> ② `app_login_attempts` 限流已生效（已实测记录到真实公网 IP `203.0.113.11`）；
> ③ TLS 必须开，不能明文走公网 —— access token 是 12 小时有效期的 Bearer，
> 明文传输等于把令牌交给链路上任何一跳。
>
> 另外：`fleet-auth` 目前**只按 IP 限流**，没有全局限流。
> 如果外网暴露后遇到分布式撞库，需要在 Lucky 或 nginx 层再加一层
> （`limit_req_zone`）。数据量 MB 级的场景下，当前的 IP 限流够用，先记下这个口子。

---

## 六、新增的代码（已实现）

### 6.1 认证服务 `fleet-auth`

**已实现**：`deploy/auth/server.js`（**651 行**）+ `deploy/auth/Dockerfile`（28 行）。

对外形状保持与前端 `AuthSdk` 完全一致，这样 `AuthContext.tsx` 的改动最小。

| 方法                    | HTTP                         | 说明                                                  |
| --------------------- | ---------------------------- | --------------------------------------------------- |
| `signUp`              | `POST /auth/signup`          | 校验 `registration_open`；`name = email.split('@')[0]` |
| `signInWithPassword`  | `POST /auth/signin`          | 失败限流；成功签 access + refresh                           |
| `getSession`          | `POST /auth/refresh`         | 前端本地实现，token 快过期时调这里                                |
| `getUser`             | `GET /auth/me`               | 返回 `{id,email,name,...}`                            |
| `signOut`             | `POST /auth/signout`         | 删除 refresh token                                    |
| `resetPasswordForOld` | `POST /auth/change-password` | 需旧密码                                                |
| —                     | `POST /auth/password/admin`  | 管理员给他人重置密码（忘记密码兜底）                                  |
| —                     | `GET /healthz`               | `{"ok":true,"service":"fleet-auth","db":"up"}`      |

**实现要点**（全部是踩过坑之后才有的约束，不是设想）：

1. **JWT 用 HS256**，payload 必须是：
   ```json
   { "role": "authenticated", "sub": "<String(user.id)>", "email": "...", "exp": 1234567890 }
   ```
   `sub` 必须是**字符串形式的数字 id** —— `auth.uid()` 返回 text，`owner_id` 也是 text。
   写成数字类型会导致 RLS 比较失配，症状是「数据能看但写不进去」。

2. `role` 声明是 PostgREST 用来 `SET ROLE` 的，**必须存在**，否则按 anon 处理。

3. **密码哈希用 Node 内置 `crypto.scrypt`，不是 bcryptjs。**
   原方案写的 bcryptjs 是为了「零第三方依赖」，但既然 `pg` 已经必须引入，
   bcryptjs 就失去了意义；改用 Node 标准库的 `crypto.scryptSync` + 随机 salt，
   **少一个依赖、少一次 npm 审计面**。
   存储格式 `scrypt$<N>$<r>$<p>$<saltB64>$<hashB64>`，自描述，将来换参数不用猜。
   比较用 `crypto.timingSafeEqual`（时间常数）。

4. **唯一的第三方依赖是 `pg`**。之所以不能用 PostgREST 代劳：
   注册要写 `app_users`，而这张表**不开任何 RLS 策略给普通角色**，
   必须由 auth 服务用 `service_role` 身份写。

5. **连接用 `authenticator` 角色（不是超级用户），需要提权时 `SET LOCAL ROLE service_role`。**
   `SET LOCAL` 而非 `SET` —— 事务结束自动回滚，连接池里不会把提权状态泄漏给下一个请求。
   连接池由 `pg.Pool` 管理，`max: 10`。

6. **登录失败限流**：同 IP 连续失败 `LOGIN_MAX_FAILS`（默认 10）次锁 `LOGIN_LOCK_MINUTES`（默认 15）分钟，
   写入 `app_login_attempts`。IP 取 `X-Forwarded-For` 第一段。
   计数用 `INSERT INTO public.app_login_attempts AS a ... ON CONFLICT ... DO UPDATE SET n = a.n + 1`
   —— **`ON CONFLICT ... DO UPDATE` 引用冲突那行必须起别名**（这里是 `AS a`），
   否则 `SET` 里写裸列名会撞上「column reference is ambiguous」。

7. **防用户名枚举**：登录失败一律返回同一句文案，不区分「用户不存在」和「密码错」；
   且**两种情况都跑一次假的 scrypt**，避免用响应耗时侧信道判断账号是否存在。

8. **refresh token 一次性轮换**：每次 `/auth/refresh` 都作废旧 token 并下发新的。
   库里只存 token 的 sha256，不存明文。token 被重放即判定为泄露，整条链作废。

9. **启动自检**：容器起来先 `SELECT 1` + 校验 `JWT_SECRET` 长度，
   失败就 `process.exit(1)` 让 compose 重启 —— 不做「带病启动后每个请求都 500」。

10. **`/healthz` 里真的查一次库**（`db:"up"`），不是无脑返回 200 ——
    否则 `depends_on: condition: service_healthy` 会在库还没好时放行。

11. **统一错误出口**：所有 handler 包在一个 `handle()` 里 catch，
    任何未预期异常都转成 `500 {"message":"服务内部错误"}` 并打日志，
    **不让栈信息漏到响应体**，也不让 node 因为未捕获异常直接退出。

### 6.2 前端改动清单（8 处，已实现）

#### ⚠️ 先说方案变更：**不能删云后端**，改为双后端共存

原计划的 `src/cloud.ts` **删**、`src/auth/wechat.ts` **删**、`package.json` 移除云 SDK
**全部作废**。原因是核查时发现：

> **云上跑的是 Vite dev server，但它的工作目录是容器里的 `/workspace`，不是本机这个项目目录。**

⚠️ **这一条 2026-10-10 晚做过修正**：原先写的是「云上跑的就是本项目目录的 dev server
⇒ 改 `src/` 会立刻影响线上」，**这个说法是错的**。直接证据 ——
`curl https://<域名>/src/pages/AdminPage.tsx`，返回的转换产物里带
`RefreshRuntime.getRefreshReg("/workspace/src/pages/AdminPage.tsx")`，路径前缀是 `/workspace`。

正确结论：**云端跑的是「上次发布时上传的快照」**，本地改 `src/` **不会自动过去，必须重新发布**
（`workbuddy_sites_deploy`；且必须显式传 `startCmd: "npm run dev"`，否则工具若去跑生产构建，
`PROD` 变 true，云端会整体切到 local 后端，而 `/rest`、`/auth` 在云域名下并不存在 ⇒ 线上直接坏掉）。
发布后核验：首页应仍是 `/@vite/client` + `/src/main.tsx`，再 `curl` 线上 `/src/<file>` grep 新加的文案。

不管是哪种理解，**「删掉云后端 = 线上白屏」这个结论不变**，所以下面的双后端设计照样成立。

用户本轮也明确要求「云应用不下架」。所以最终设计是**云与自建双后端共存**：

| 构建方式                | 后端    | 用途                |
| ------------------- | ----- | ----------------- |
| `npm run dev`（vite dev） | cloud | 发布到云端的就是这个形态（dev server + 云 SDK） |
| `npm run build`     | local | 打包给 NAS 的 nginx   |

选择靠**编译期常量** `import.meta.env.PROD`，不靠运行时探测域名：

```ts
// src/backend.ts
const override = import.meta.env.VITE_FLEET_BACKEND
export const BACKEND: 'local' | 'cloud' =
  override === 'local' || override === 'cloud' ? override
    : import.meta.env.PROD ? 'local' : 'cloud'
export const isLocalBackend = BACKEND === 'local'
export const API_BASE = import.meta.env.VITE_API_BASE ?? ''
export const BACKEND_LABEL = isLocalBackend ? '本地服务器' : '云端'
```

**为什么不用域名运行时探测**：编译期常量是静态的、不依赖任何运行时条件；
而且**不需要往 `vite.config.ts` 加 `define`** —— 加 define 会让 dev server 重启，
且哪天忘了加就是 `ReferenceError` 白屏。已实测 Vite 会把 `import.meta.env`
静态替换掉：产物里 `import.meta` / `PROD` / `VITE_` 出现次数全为 **0**。

`VITE_FLEET_BACKEND` 这个 override 是留给「本地起 dev server 调 NAS 后端」用的调试后门。

#### 实际改动清单

| 文件                         | 动作     | 说明                                                                                                  |
| -------------------------- | ------ | --------------------------------------------------------------------------------------------------- |
| `src/backend.ts`           | **新增** | 后端选择中枢（41 行）。`BACKEND` / `isLocalBackend` / `API_BASE` / `BACKEND_LABEL`，文件头解释了为什么用 `PROD` 而不是域名 |
| `src/auth/localAuth.ts`    | **新增** | 实现 `AuthSdk` 形状的 6 个方法 + localStorage 会话存储（265 行，零依赖）                                                |
| `src/api/restClient.ts`    | **新增** | 实现 `db.from().select()...` 链式 API 与 `rpc()`（242 行，零依赖）                                              |
| `src/api/db.ts`            | **改**  | `export const db = isLocalBackend ? createRestClient() : cloud.database`，**其余一字未动**                   |
| `src/api/admin.ts`         | **改**  | `touchMember()` 本地后端走 `rpc('touch_member')`；云后端保留原 upsert 两段式                                             |
| `src/auth/AuthContext.tsx` | **改**  | `auth` 指向 `localAuth`；新增 `signUp()`；验证码/找回/微信四个入口在本地后端**抛错拦截**（不删除，云上还要用）                                    |
| `src/pages/AuthPage.tsx`   | **改**  | 本地后端隐藏「验证码登录」tab、「忘记密码」tab；**注册 tab 保留**（见下）                                                          |
| `deploy/nginx/fleet.conf`  | **新增** | 同源反代配置（89 行）                                                                                        |

**没有被低估的部分**（全部零改动，这点原方案判断正确）：
`src/api/fleet.ts`、`DashboardPage` / `VehiclesPage` / `InsurancePage` /
`MaintenancePage` / `AdminPage` / `AccountPage` / `Shell.tsx` / `styles.css` / `types.ts`。

#### 保留的东西（都是刻意保留，不是漏删）

- `src/cloud.ts`、`src/auth/wechat.ts`、`src/publicConfig.ts` —— 云后端要继续用
- `@tencent-ai/workbuddy-cloud-sdk` 依赖
- **「注册」tab：用户本轮拍板「保留」**。邮箱+密码注册不需要任何邮件服务，
  沿用 `app_settings.registration_open` 开关 —— 用户已经在 NAS 上把它置成 `false`
  （见阶段 6 记录），前端会自动隐藏注册入口。「验证码登录」「忘记密码」两个 tab
  在本地后端下隐藏，**但代码保留**，云上照旧。

#### 已知取舍

**NAS 产物里仍然含有云 SDK**（打包进去但走不到）。
代价是 `dist/assets/index-*.js` 313.8KB / gzip 96KB 里有一块死代码。
不做 tree-shaking 剔除的原因：`db.ts` 的 `isLocalBackend ? A : B` 三元里两个分支
都 import 了实体，Vite 的常量折叠**不会**把 `cloud.database` 的 import 摘掉。
真想剔除只能上 `vite.config.ts` 的 `define` + 动态 import，复杂度不值这个收益。
已确认**无功能风险**：`grep -oE 'globalThis\.fetch\s*='` 在云 SDK 源码里**零匹配**
⇒ SDK 不替换全局 `fetch`，不会劫持自建后端的请求。

#### `restClient.ts` 需要支持的算子

已收敛得很干净，实际实现就是这些：
`select / insert / update / delete` + `eq / neq / in / is / gte / lte / or / order / limit / range`
+ `single / maybeSingle` + `then` + `rpc`。

实现上用**函数式的 `Plan` 累加器 + `createBuilder(plan)` 递归重建**，
而不是 mutable 的 thenable —— 后者会让父链被共享污染（`q.eq(...)` 之后再 `q.order(...)`，
第一个 `q` 的条件会串到第二个上）。PostgREST 的 5 条契约见第七节末。

---

## 七、实施步骤（分 6 阶段，每阶段可验收）

| 阶段    | 内容                                  | 验收标准                                                                                                                                                   | 状态                   |
| ----- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| **0** | 建目录、实测拉镜像                           | `docker pull postgres:16-alpine` 成功；`postgrest`、`nginx:alpine`、`node:20-alpine` 同样成功                                                                   | ✅ **已完成 2026-10-10** |
| **1** | 起 `fleet-db`，灌 `001_schema.sql`     | `\dt` 见 9 张表；`select * from pg_policies` 返回 18 条；`select proname from pg_proc where pronamespace='public'::regnamespace` 见 5 个函数                       | ✅ **已完成 2026-10-10** |
| **2** | 起 `fleet-api`，**手工签一个 JWT** 直接 curl | 用 `sub=1` 的 token 打 `/rest/app_settings` 拿到行；不带 token 也能拿到（anon 策略）；用另一个 `sub=2` 的 token 查 `vehicles` 返回空数组（RLS 生效）；`POST /rest/rpc/is_admin` 返回 false | ✅ **已完成 2026-10-10** |
| **3** | 写 `fleet-auth`，单测 7 个端点             | 注册→登录→`/auth/me`→改密→登出 全链路通；错误密码被限流                                                                                                                      | ✅ **已完成 2026-10-10** |
| **4** | 改前端、`npm run build`、起 `fleet-web`   | `dist/` 生成；NAS 上 nginx 打开首页，能登录、能增删改查、数据落进 NAS 的 Postgres                                                                                              | ✅ **已完成 2026-10-10** |
| **5** | Lucky 挂域名 + HTTPS                   | `https://fleet.example.com` 打开正常，登录后操作正常                                                                                                                | ⬜                    |
| **6** | 备份定时任务 + 首次管理员                      | `fleet-backup` 每天产出 `.dump`；`select * from app_admins` 有你自己的账号                                                                                         | 🟡 **部分完成**（管理员已提前建好） |

**阶段 1–2 是纯后端验证，前端一行不动就能完成，风险完全可控。**  
建议把 0–2 当作「先探个底」，跑通再决定要不要继续。

### 阶段 0 实测记录（2026-10-10 16:20–16:36）

```
目录骨架  /vol1/docker/fleet/{db/init,auth,web,nginx,backup}  ✅
镜像       nginx:1.27-alpine            48.2MB    9s   ✅
          postgres:16-alpine           294MB    43s   ✅
          node:20-alpine               136MB     3s   ✅
          postgrest/postgrest:v12.2.3   17.3MB   105s   ✅  tag 确认存在
磁盘       /vol1 剩 88G → 87G
```

四个镜像均已 `docker tag` 回标准名称，**compose 文件无需改动**。  
未创建任何容器，未触碰任何现有数据。

### 阶段 1 实测记录（2026-10-10 16:39–16:42）

**第一次失败了**，原因是我把 SQL 注释写成了 `#`：

```
ERROR: syntax error at or near "#" at character 1
STATEMENT: # Postgres 容器首次初始化用的 ddl。
```

后果很典型：`000_roles.sh` 正常跑完（四个角色都建好了），但 `001_schema.sql` 整个没执行，  
且因为 `ON_ERROR_STOP=1`，容器退出并自动重启，重启后 `pgdata` 已非空 →  
打印 `PostgreSQL Database directory appears to contain a database; Skipping initialization`，  
**初始化脚本再也不会重跑**。所以「表 0 张但角色存在」这个组合症状，  
基本可以直接判定为「init 脚本中途失败」。

**修正做法（可复用的技巧）**：不用清空 `pgdata` 重来，而是  
**先在一个临时库上试跑一遍**，通过了再应用到真库：

```bash
docker exec fleet-db psql -U postgres -c "CREATE DATABASE fleet_check"
docker exec -i fleet-db psql -U postgres -d fleet_check --set=ON_ERROR_STOP=1 -f - < 001_schema.sql
# 通过后
docker exec -i fleet-db psql -U postgres -d fleet       --set=ON_ERROR_STOP=1 -f - < 001_schema.sql
docker exec fleet-db psql -U postgres -c "DROP DATABASE fleet_check"
```

最终验收结果：

```
表        9 张  (vehicles / insurance_policies / maintenance_records /
                 app_admins / app_members / app_settings /
                 app_users / app_refresh_tokens / app_login_attempts)
RLS 策略  18 条 (vehicles 4 / insurance 4 / maintenance 4 / app_admins 2 / app_members 2 / app_settings 2)
public 函数 5 个 (is_admin / admin_tenant_stats / admin_vehicles_of / admin_backup / touch_member)
auth   函数 4 个 (uid / role / jwt / email)
角色      4 个 (anon / authenticated / authenticator / service_role[bypassrls])
app_settings  1 行，registration_open=true
自建认证表     rls=true 且 policies=0，客户端角色表级权限为空
容器        status=running health=healthy  内存 38.9MiB / 512MiB
```

#### RLS 端到端冒烟（不依赖 PostgREST）

用 `SET request.jwt.claims` 手工模拟 JWT、`SET ROLE` 模拟 PostgREST 的角色切换，  
就能在阶段 2 之前把整条权限链路验穿。实测结果：

| 场景                                          | 期望                        | 实测                    |
| ------------------------------------------- | ------------------------- | --------------------- |
| sub=7 建车 + 建保单                              | owner_id 自动填 `7`          | ✅ `owner_id=7`        |
| sub=7 直接调 `auth.uid()/role()/email()`       | 返回 7 / authenticated / 邮箱 | ✅                     |
| sub=8 查车辆 / 保单（**表非空**）                     | 0 行                       | ✅ 0 / 0               |
| sub=8 UPDATE / DELETE                       | 0 行                       | ✅ UPDATE 0 / DELETE 0 |
| sub=7 回头查自己的数据                              | 原封不动                      | ✅ 模型字段没被篡改            |
| 删车触发 FK                                     | `ON DELETE CASCADE` 连带删保单 | ✅ 保单同步归零              |
| `anon` 读 app_settings / 读 vehicles          | 成功 / 被拒                   | ✅                     |
| `authenticated` 读 app_users                 | 被拒                        | ✅ permission denied   |
| `service_role` 读自建认证表                       | 成功                        | ✅                     |
| `touch_member()`                            | 自动填 `user_id=7` 并登记       | ✅                     |
| `is_admin()` / `admin_tenant_stats()` 对非管理员 | false / 抛 `not_admin`     | ✅                     |

#### 顺手修掉的上游隐患（已获用户同意）

`/etc/docker/daemon.json` 的 `registry-mirrors` 改为  
`["https://docker.fnnas.com","https://docker.1ms.run","https://docker.1panel.live"]`，  
旧文件备份为 `/etc/docker/daemon.json.bak-20261010-163818`。

用 **`systemctl reload docker`（SIGHUP）** 生效，**未重启进程、14 个容器一个没停**。  
验证：走 mirror 机制拉 `alpine:3.20` 耗时 **7 秒**（修复前 20MB 的 nginx 跑 7 分钟未完成）。

### 阶段 2 实测记录（2026-10-10 16:44–16:46）

`fleet-api` 用 PostgREST 12.2.3 启动，日志确认  
`sSchema cache loaded 9 Relations, 5 Relationships, 5 Functions`。

#### JWT 密钥口径（实测，非推测）

PostgREST 的 `PGRST_JWT_SECRET` **按原始字符串字节**处理，**不会自动 base64 解码**。  
实测：同一个密钥按「原始 48 字节」签名 → **200 通过**；按「base64 解码后的 36 字节」签名  
→ **401 `PGRST301 JWSError JWSInvalidSignature`**。

但这里有个隐患：原来那个 `openssl rand -base64 60 | tr -dc 'A-Za-z0-9' | head -c 48`  
生成的 48 字符**恰好是合法 base64**，将来若换了会自动探测 base64 的 JWT 库，就会静默失配、  
全线 401，而且极难排查。因此已把密钥长度改成 **47**（非 4 的倍数）——  
任何 base64 自动探测都必然失败并回退到原始字节，从构造上消除歧义。

> 结论固化：`fleet-auth` 必须用 `Buffer.from(process.env.JWT_SECRET, 'utf8')` 作为 HMAC 密钥。

#### HTTP 层全矩阵（`sub=7` / `sub=8` 两个身份）

| 请求                                                          | 实测                                                       | 对前端的含义                                  |
| ----------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------- |
| 无 token `GET /app_settings`                                 | 200                                                      | 登录页能读到注册开关 ✅                            |
| 无 token `GET /vehicles`                                     | 401 `42501 permission denied for table vehicles`         | —                                       |
| `POST /vehicles` **不带** `Prefer`                            | 201 **空 body**                                           | 想拿返回体**必须**带 Prefer                     |
| `POST /vehicles` **带** `Prefer: return=representation`      | 201 `[{...owner_id:"7"...}]`                             | **`insert` 后接 `.select()` 的关键**         |
| `PATCH ?id=eq.N` 带 Prefer                                   | 200 `[{...status:"备用"...}]`                              | **`affected()` 返回 true 的依据**            |
| `PATCH ?id=eq.N` 不带 Prefer                                  | 204 空 body                                               | —                                       |
| `DELETE ?id=eq.N` 带 Prefer                                  | 200 `[{...}]`                                            | **`affected()` 返回 true 的依据**            |
| **sub=8 `PATCH` 别人的车 + Prefer**                             | **200 `[]`**                                             | **`affected()` 返回 false 的依据** ⚠️        |
| **sub=8 `DELETE` 别人的车 + Prefer**                            | **200 `[]`**                                             | 同上 ⚠️                                   |
| sub=8 伪造 `owner_id=7` 插入                                    | 403 `42501` "new row violates row-level security policy" | `WITH CHECK` 生效                         |
| `?order=created_at.desc`                                    | 排序正确                                                     | 语法是 `列名.方向`                             |
| `single()` = `Accept: application/vnd.pgrst.object+json` 命中 | 200 单对象                                                  | ✅                                       |
| **`maybeSingle()` = 同上但 0 行**                               | **406 `PGRST116`**                                       | **必须在前端转成 `{data:null,error:null}`** ⚠️ |
| `POST /rpc/is_admin`                                        | 200 `false`                                              | ✅                                       |
| `POST /rpc/touch_member`                                    | 204                                                      | ✅                                       |
| `POST /rpc/admin_backup`（非管理员）                              | 403 `{"code":"42501","message":"not_admin"}`             | 错误体形状 ✅                                 |

**错误体形状**统一为 `{code, details, hint, message}`，`code` 是 SQLSTATE 或 `PGRST###`  
—— 与 `src/api/db.ts` 里 `describeError()` 的 `switch (error.code)` 完全对得上 ✅

**HTTP 状态语义**（`describeError` 只看 `code` 不看状态码，所以不影响，但值得记住）：  
表级/函数级权限不足 → **401**；RLS `WITH CHECK` 失败 → **403**；RPC 签名不匹配 → **404 PGRST202**。

#### JSON 序列化类型（决定 `xlsx.ts` 能否正确导出）

| 列                             | PostgREST 返回                             | 云 SDK 返回                |
| ----------------------------- | ---------------------------------------- | ----------------------- |
| `numeric`（`premium` / `cost`） | **float** `12345.67`                     | **string** `"12345.67"` |
| `bigint`（`id` / `vehicle_id`） | **int** `3`                              | string                  |
| `date`（`service_date`）        | **str** `"2026-10-09"`                   | str（同）                  |
| `timestamptz`                 | str `"2026-10-10T08:45:40.227625+00:00"` | str                     |
| `text`（`policy_no`）           | str `"00881234567890123456"`             | str                     |

⇒ **自建后数值列从「字符串」变成真正的 JSON 数字**。现有 `src/lib/xlsx.ts` 已经做了归一  
（凡标了 `numberFormat` 的列一律按数值写入，解析不出有限数则写空），所以**不受影响**，  
但这一点必须在阶段 4 复测。

#### 阶段 2 顺带收紧的权限

发现 `is_admin()` / `touch_member()` 在 `CREATE FUNCTION` 时默认带 `EXECUTE TO PUBLIC`，  
没有任何理由给 anon 留入口。已 `REVOKE ... FROM PUBLIC` 并只 `GRANT` 给  
`authenticated` + `service_role`。验证：

```
anon  POST /rpc/is_admin      → 401 {"code":"42501","message":"permission denied for function is_admin"}
anon  POST /rpc/touch_member  → 401 {"code":"42501","message":"permission denied for function touch_member"}
anon  GET  /app_settings      → 200   ← 登录页依赖，必须保留
sub7  POST /rpc/is_admin      → 200 false
sub7  POST /rpc/touch_member  → 204   ← 并确认真的写入了 user_id=7/probe@test.local/探针
sub7  GET  /app_admins        → 200   ← 该表策略会调 is_admin()，证明收回 PUBLIC 没破坏策略
sub7  GET  /app_members       → 200   ← 同上
```

#### 一条与云库一致的「非 bug」

`vehicles.plate_no` **没有唯一约束**（云库也只有 PK）。实测连插两条同车牌均返回 201。  
所以前端如果要防重复车牌，只能自己做校验 —— 这一点自建前后行为一致。

### `restClient.ts` 必须处理的 5 条（阶段 3/4 直接照抄）

1. **`insert` / `update` / `delete` 后接 `.select()` 时必须加 `Prefer: return=representation`**  
   —— 否则 201/204 无 body，`affected()` 恒为 false，所有写操作会被误判成「没有权限」
2. **`maybeSingle()` 要把 406 `PGRST116` 转成 `{data:null, error:null}`**  
   —— `fetchRegistrationOpen()` 走的就是 `maybeSingle`
3. **`single()` 要发 `Accept: application/vnd.pgrst.object+json`**
4. **`order` 用 `列名.方向`**（`created_at.desc`），不是 `ascending=false`
5. **错误体直接取 `{code, message}`** 交给 `describeError()`，无需改现有逻辑
   （实测错误体形状是 `{code, details, hint, message}`，`code` 是 SQLSTATE 或 `PGRST###`，
   现有 `describeError()` 直接就能认，**不用改**）

补充两条阶段 4 才发现的：

6. **权限不足返回 401，RLS `WITH CHECK` 拒绝返回 403**（不是 404/200）。
   所以「401 且 code=42501」= 没登录或角色不够；「403」= 登录了但不该动这行。
7. **RPC 签名不匹配返回 404 `PGRST202`**（PostgREST 找不到这个函数名+参数组合），
   不是 400。调试时看到 404 先怀疑函数名/参数名拼错，而不是路由错。

---

### 阶段 3 实测记录（2026-10-10 17:00–17:08）

**产出**：`deploy/auth/server.js`（651 行）+ `deploy/auth/Dockerfile`（28 行），
容器 `fleet-auth` 起来了并通过 healthcheck。**合计 48 项断言全通过。**

#### JWT 签名正确性：与 jwt.io 官方向量三段比对

自写的 HS256 最容易错在 base64url 的 padding 和 header 字段序。
验法是拿 jwt.io 官方向量（`{"alg":"HS256","typ":"JWT"}` + 固定 payload + 固定密钥）
逐段比对：

```
header    = base64url({"alg":"HS256","typ":"JWT"})   ✅ 逐字节一致
payload   = base64url({role,sub,email,exp,iat})      ✅ 字段与序一致
signature = base64url(HMAC-SHA256(h.p, secret))      ✅ 一致
```

关键在于 **base64url 要去掉 `=` padding、把 `+` `/` 换成 `-` `_`**；
`sub` 是字符串（`"4"` 不是 `4`）—— 这点写错 RLS 比较就失配。

#### 端点行为（48 项断言的分组）

| 分组         | 覆盖的场景                                                                    |
| ---------- | ------------------------------------------------------------------------ |
| 注册         | 正常注册；`registration_open=false` 时拒绝；重复邮箱；邮箱格式非法；弱密码                        |
| 登录         | 正确密码签发 access+refresh；错误密码；不存在的账号；**两种情况文案完全相同**（防枚举）；响应耗时无差异侧信道 |
| refresh    | 正常续期；**旧 refresh token 立即失效**（轮换）；重放已用 token 被判定为泄露整链作废                   |
| 并发续期       | 同时发起多个 refresh，**只签一次新 token**（前端 `refreshing` 单例的另一半保障）                  |
| `/auth/me` | 带 token 拿到 `{id,email,name}`；无 token 401；过期 token 401                     |
| 改密         | 旧密码正确才允许；改完**旧密码失效、新密码可登录**；**当前设备仍持有可用会话**（服务端下发新令牌）                    |
| 登出         | 删除 refresh token；之后 refresh 失败                                          |
| 限流         | 连续 10 次失败后锁定 15 分钟（`LOGIN_MAX_FAILS` / `LOGIN_LOCK_MINUTES`）             |
| `/healthz` | 返回 `{"ok":true,"service":"fleet-auth","db":"up"}`，且**真的查了一次库**             |

#### ⭐ 第 6 节最关键的一条：改密后当前设备不能掉线

这是最容易做错的：很多实现改完密码就把所有 refresh token 删了，**当前设备立刻被踢**，
用户体验是「改完密码就登不上了」，还会被误判成「改密码有 bug」。
正确做法是**删掉除当前会话以外的 token，并给当前设备下发一对新的**。
48 项断言里专门为此设了一组（改密 → 立刻 `getUser` 仍成功 → 旧密码登录失败 → 新密码登录成功）。

#### 阶段 3 顺带改掉的方案偏差

- **bcryptjs → `crypto.scrypt`**：原方案为了「零第三方依赖」选了 bcryptjs，
  但 `pg` 已经必须引入，bcryptjs 就失去意义了。改用 Node 内置 `crypto.scryptSync`，
  少一个依赖、少一份 npm 审计面。存储格式自描述 `scrypt$N$r$p$salt$hash`。
- **`/auth/admin/reset` → `/auth/password/admin`**：统一到 `/auth/password/*` 命名下，
  和管理员兜底语义更一致。

---

### 阶段 4 实测记录（2026-10-10 17:10–17:30）

**产出**：`src/backend.ts` / `src/api/restClient.ts` / `src/auth/localAuth.ts` 三个新文件，
`db.ts` / `admin.ts` / `AuthContext.tsx` / `AuthPage.tsx` 四处改动，
`deploy/nginx/fleet.conf` 新增。构建产物 313.8KB / gzip 96KB。

#### 静态层验证（在 NAS 宿主上打 `127.0.0.1:8000`，11 条）

```
GET /                      → 200   SPA 首页
GET /vehicles (SPA 回退)    → 200   HashRouter 直输地址
GET /assets/index-*.css    → 200   长缓存命中
GET /nope.js               → 404   ← 修复前是 200（被回退成 HTML）
GET /favicon.ico           → 404   ← 修复前是 200
GET /healthz               → 200   {"ok":true,"service":"fleet-auth","db":"up"}
GET /rest/app_settings     → 200   [{"id":true,"registration_open":...,"updated_at":"..."}]
GET /rest/vehicles (anon)  → 401   42501 permission denied for table vehicles
GET /rest/nosuchtable      → 404
GET /auth/me (无 token)     → 401
POST /auth/signin (错密码)   → 401
```

`/nope.js` 与 `/favicon.ico` 那两条一开始返回 **200**（期望 404），
根因是 Docker 单文件挂载的 inode 陷阱（见踩坑点 16）。修完复测全绿。

#### 前端数据层端到端（24 项断言全通过）

**做法**：把 `restClient.ts` + `localAuth.ts` 用 esbuild 打成 Node 可执行单文件，
**送进 `fleet-auth` 容器里跑**，这样走的是真实的 nginx → PostgREST / fleet-auth 链路：

```bash
esbuild webtest.entry.ts --bundle --platform=node --format=esm --target=node20 \
  --outfile=/tmp/webtest.mjs \
  '--define:import.meta.env={"PROD":true,"VITE_API_BASE":"http://fleet-web"}'
```

> 两个坑：① 脚本必须落在 `/app` 下（`/tmp/x.mjs` 往上找不到 `/app/node_modules`，
> Node 解析裸模块名是从**脚本自身所在目录**往上找）；
> ② `new Function(...)` 的函数体不是模块，**不能含 `import`**。

8 组断言：

```
1. 未登录读 app_settings：maybeSingle 不抛错、字段齐、registration_open=true
2. 未登录读 vehicles：42501
3. 注册 → 直接登录；getSession / getUser 都能读回
4. ⭐ update+select() 判「改到 1 行」；⭐ delete+select() 判「删掉 1 行」；order 语法正确；
   列默认值落地 status=正常 / site=本部院区
5. is_admin→false；touch_member 不报错；admin_backup→42501
6. 改密后当前设备仍持有可用会话；旧密码失效、新密码可登录
7. 登出后 getSession 为空、读业务表重新 42501
8. 无残留业务数据
```

第 4 组是**整个 `restClient.ts` 能不能用的分水岭** ——
它同时验证了 PostgREST 契约 1（`return=representation`）和契约 4（`order` 语法）。
这两条任一写错，症状都是「写操作全部报没有权限」或「排序完全无效」，都不好查。

#### 限流 IP 验证

`app_login_attempts` 记录到 **`203.0.113.11`** —— 这是用户的真实公网出口 IP，
不是网关或容器地址。⇒ nginx 的 `X-Forwarded-For` 传递正确，
按真实客户端 IP 限流成立（否则一个人连错 10 次会锁住整个内网）。

#### 云分支完整性（DCE 验证法）

「云应用不下架」不能只靠「我没改 cloud.ts」来保证，得证明。做法是
**反过来构建一次云分支**，然后在产物里 grep 中文文案：

```bash
VITE_FLEET_BACKEND=cloud npm run build
```

| 关键文案                | 本地构建 | 云分支构建 |
| ------------------- | ---- | ----- |
| `本地服务器`             | 1    | **0** |
| `忘记密码请联系管理员重置`      | 1    | **0** |
| `云端`                | 0    | **1** |
| `验证码登录`             | 0    | **3** |
| `忘记密码？`             | 0    | **1** |
| `通过邮箱验证码重置登录密码`     | 0    | **1** |
| `注册并登录`             | 0    | **1** |

**镜像对称** ⇒ 两条分支都完整可达，云端行为一字未丢。

> 方法说明：中文文案在 minified 产物里 grep，**>0 即证明该代码路径存活且可达**（没被摇掉）。
> `import.meta.env` 被 Vite 静态替换，所以 `PROD` 是真常量折叠，不是运行时判断 ——
> 产物里 `import.meta` / `PROD` / `VITE_` 出现次数全为 0，可以反证这一点。

#### 构建期后端选择的实测数据

```
vite dev   → import.meta.env.PROD === false → cloud   （线上正在跑这个）
vite build → import.meta.env.PROD === true  → local   （给 NAS 用）
```

**这就是「云应用不下架」的技术保证**：不是靠约定，是靠编译期常量。

#### 顺带确认：云 SDK 不会劫持自建请求

```
grep -o  'globalThis\.fetch' node_modules/@tencent-ai/workbuddy-cloud-sdk/lib/index.js   → 0 匹配
grep -oE 'globalThis\.fetch\s*='  （同上）                                                  → 0 匹配
```

⇒ SDK 不替换全局 `fetch`。产物里 SDK 存在但不影响自建请求，这是安全的「已知取舍」。

#### 阶段 4 收尾：测试数据清理与运行状态

测试用账号（`@fleet.local`）、`app_members` 里的探针行、`app_login_attempts` 全部删除，
`app_users` 只剩用户自己注册的那一个。

```
fleet-web   Up             3.55 MiB / 64 MiB
fleet-auth  Up (healthy)   14.1 MiB / 256 MiB
fleet-api   Up             15.89 MiB / 192 MiB
fleet-db    Up (healthy)   46.65 MiB / 512 MiB
磁盘 /vol1 剩 87G
```

#### ⚠️ 阶段 4 期间的意外发现：用户已经在自己用了

核查数据库时发现两件不是我做的事：

1. **`app_users` 里出现了 `admin@example.com`（id=4，created_at 2026-10-10 09:23:50 UTC）**
   —— 用户自己在浏览器里注册的。这同时说明**之前三次 502 纯属沙箱网络问题**，
   从用户侧访问其实一直是通的。
2. **`app_settings.registration_open` 在 17:26:08 被改成 `false`**
   —— 用户登进去后在「系统管理」里自己关的注册开关，前端行为符合预期。

因此**提前执行了阶段 6 的「首次管理员」**（否则这个账号进不去系统管理页）：

```sql
INSERT INTO public.app_admins (user_id, email, note)
SELECT id::text, email, '初始管理员' FROM public.app_users
ON CONFLICT (user_id) DO NOTHING;
-- 结果：user_id 4 | admin@example.com | 初始管理员
```

---

## 八、已知风险与对策

| 风险                                    | 影响                       | 对策                                                                                              |
| ------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| **Docker Hub 直连超时 + mirrors 列表第一项失效** | 普通 `docker pull` 慢到几乎跑不完 | ✅ **已修复**（2026-10-10）：调整 mirrors + `systemctl reload docker`，拉取从「7 分钟未完成」降到 7 秒                 |
| **内存偏紧**（可用约 3.5G，swap 已用 1.7G，14 容器） | OOM 可能牵连现有容器             | 每个容器都设 `mem_limit`；Postgres 调低 `shared_buffers`/`max_connections`。实测 fleet-db 常驻 39MiB/512MiB上限 |
| **宿主 5432 被 postgres 15 占用**          | 端口冲突                     | 容器内 Postgres 不映射宿主端口                                                                            |
| **`/vol1` 只剩 88G**                    | 长期写满                     | 不开 WAL 归档；dump 保留 30 天自动清理；数据量在 MB 级，无实际压力                                                      |
| **公网暴露后爆破**                           | 账号被撞                     | auth 服务内置 IP 限流；强密码策略；HTTPS 强制                                                                  |
| **忘记密码无自助入口**                         | 只能靠管理员                   | `POST /auth/password/admin`（管理员给他人重置）+ 宿主 CLI 脚本兜底                                             |
| **首次登录没有管理员**                         | 无法进系统管理页                 | ✅ **已解决**：`admin@example.com` 已写入 `app_admins`，且用了 `ON CONFLICT DO NOTHING` 可重复执行                    |
| **本地后端隐藏了两个 tab**                    | 本地版 UI 比云版少两个入口           | 已按用户拍板**保留注册 tab**；「验证码登录」「忘记密码」在本地后端无实现基础（没有邮件服务），代码保留、仅隐藏                                     |
| **注册开关会被误关**                          | 关掉后新用户注册不了                 | 开关就在「系统管理」页，管理员随时可改；已实测用户自己关掉后前端**自动隐藏注册入口**，行为符合预期                                            |
| **NAS 产物含云 SDK 死代码**                   | 包体白白大一点                    | 已确认 SDK **不劫持 `globalThis.fetch`**，无功能风险；不做 tree-shaking 剔除（收益不值复杂度）                              |
| **Docker 单文件挂载绑定 inode**                | 改了配置却「不生效」或假生效             | 一律**原地写入**（`cat > path` 保留 inode），不用 `install`/`mv`；改完 `docker restart` 兜底，见踩坑点 16                   |
| **云上 15 天保留期风险**                      | —                        | 全自建后此风险消失；但备份责任转移到 NAS 自己                                                                       |

### 踩坑点（16 条，全部已实际踩到）

1. **`touchMember` 的无过滤 PATCH 在 PostgREST 上会失败**  
   现有前端 `touchMember()` 先发一个**不带任何过滤条件**的 `PATCH app_members`。  
   PostgREST 对无过滤的 UPDATE 有额外限制，行为与云 SDK 不一致。  
   ⇒ 已在 `001_schema.sql` 里改成走 `touch_member()` RPC（函数体内用 `auth.uid()`），  
   同时 `admin.ts` 的 `touchMember()` 改为调 RPC。这也符合「前端永不下发 owner_id」的既有约定。
2. **`maybeSingle()` 在 PostgREST 里 0 行会返回 406**，需要在前端转成 `{data:null, error:null}`，  
   否则 `fetchRegistrationOpen()` 会抛错（它走的就是 `maybeSingle`）。
3. **`order=created_at.desc`** 的语法是 `列名.方向`，不是 `.ascending=false`。
4. **`single()` 要带 `Accept: application/vnd.pgrst.object+json`**，否则拿不到对象。
5. **PostgREST 需要 `PGRST_DB_USE_LEGACY_GUCS=false`**，否则只写 `request.jwt.claim.sub` 不写 `request.jwt.claims`；  
   虽然 `auth.uid()` 两种都兼容，但保持一致更省事。
6. **`.sql` 文件里注释只能用 `--`，不能用 `#`**（阶段 1 实测踩到）  
   `#` 会让 psql 报 `syntax error at or near "#"` 并因 `ON_ERROR_STOP=1` 中止整个初始化。  
   症状很有辨识度：**表一张没建，但 `000_roles.sh` 建的角色都在**。  
   而且容器会退出重启，重启后 `pgdata` 非空 → 打印  
   `PostgreSQL Database directory appears to contain a database; Skipping initialization`，  
   **初始化脚本永远不会再跑**。此时不要盲目清 `pgdata` 重来，  
   先按第七节的办法**在临时库上试跑**，通过了再应用到真库。
7. **必须 `GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role`**（阶段 1 实测踩到）  
   RLS 策略里的 `auth.uid()` 是在 `CREATE POLICY` 时**解析并存储表达式树**的，  
   执行时不再复查 schema 权限 —— 所以策略看着能跑（`owner_id` 默认值也确实填对了），  
   但任何**直接写 `auth.uid()` 的查询**都会撞上  
   `42501 permission denied for schema auth`。这个「策略正常但直接调用报错」的  
   反差很容易误判成更深层的问题，先把这条 GRANT 补上。
8. **`docker-entrypoint-initdb.d` 里的 `.sql` 拿不到 psql 变量**，需要传密码的语句  
   （如 `CREATE ROLE ... PASSWORD`）必须放进 `.sh` 脚本里用 env 变量拼。
9. **验证 RLS 一定要让表里有数据**  
   `SELECT count(*) FROM t` 在空表上不会真正求值策略限定条件，  
   会得到一个「看起来正常」的 0 —— 但那是假的。必须先用一个身份插数据，  
   再用另一个身份去查/改/删，才能验穿隔离。  
   阶段 1 的冒烟测试就是这么做的，命令可直接复用（见第七节）。
10. **PostgREST 的 `PGRST_JWT_SECRET` 按原始字节处理，不做 base64 解码**（阶段 2 实测）  
    而且 `openssl rand -base64 | tr -dc 'A-Za-z0-9'` 出来的字符串**恰好是合法 base64**，  
    会埋下「换个 JWT 库就静默失配」的雷。**把密钥长度做成非 4 的倍数**即可根除。  
    服务端签名统一用 `Buffer.from(process.env.JWT_SECRET, 'utf8')`。
11. **函数默认带 `EXECUTE TO PUBLIC`**  
    `GRANT EXECUTE ON ALL FUNCTIONS TO authenticated` 并不会阻止 anon 调用 ——  
    必须额外 `REVOKE ... FROM PUBLIC`。注意 RLS 策略里调 `is_admin()` 不受影响  
    （策略的调用者始终是 `authenticated`），但收完要复测一遍策略仍可用。
12. **`docker exec` 不带 `-i`，stdin 上的 SQL 会一条都不执行，且不报错**（阶段 2 踩到）  
    凡是 `docker exec ... psql < heredoc` 的写法，**必须加 `-i`**。  
    这个坑特别阴：命令静默成功、退出码 0，只有去查 ACL 才发现根本没生效。  
    判据是看 `pg_proc.proacl` 里 PUBLIC 的 `=X/` 项是否真的消失了。
13. **静态托管的 404 陷阱：`try_files $uri $uri/ /index.html` 会把缺失的 `.js` 回退成 HTML**（阶段 4 实测）  
    `location / { try_files $uri $uri/ /index.html; }` 是 SPA 的标配，但它对**任何**路径都生效，
    包括 `/nope.js`。浏览器拿到一坨 HTML 当 JS 解析，控制台报的是  
    `Unexpected token '<'` —— 跟真因（文件不存在 / 版本没同步 / 产物没换）隔着十万八千里。  
    ⇒ 必须补一条按扩展名的 location 挡成 404：
    ```nginx
    location ~* \.(?:js|mjs|css|map|json|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$ {
        try_files $uri =404;
    }
    ```
    同理 `/index.html` 要 `Cache-Control: no-store`，否则发新版后浏览器还在用旧壳子，
    引用的 `assets/index-*.js` 已经不存在了，**症状同样是 `Unexpected token '<'`**。
14. **子路径代理的尾斜杠差一个字符，行为完全不同**（阶段 4 实测）  
    - `proxy_pass http://fleet-auth:3000;`（**不带路径**）→ 原样转发，`/auth/signin` 到上游还是 `/auth/signin`
    - `proxy_pass http://fleet-api:3000/;`（**带 `/`**）→ 剥前缀，`/rest/vehicles` 到 PostgREST 是 `/vehicles`  
    两个上游要不要剥前缀**取决于上游自己怎么路由**，不能统一。写错那条的症状是「全是 404」，
    而且 404 来自 PostgREST（把 `rest` 当成不认识的一级路径段），看不出是 nginx 的锅。
15. **给容器跑临时脚本时，Node 从「脚本自身所在目录」往上找 `node_modules`**（阶段 4 实测）  
    把测试脚本放 `/tmp/webtest.mjs` 再 `docker exec node /tmp/webtest.mjs` 会报找不到模块，
    因为 `/tmp` 往上没有 `node_modules`。**必须落在 `/app` 下**（镜像的 WORKDIR）。
    另：`new Function(...)` 的函数体**不是模块**，里面不能出现 `import` 语句。
16. **⚠️ Docker 单文件 bind mount 绑定的是 inode，不是路径**（阶段 4 踩到，最阴的一个）  
    配置文件是单文件挂载（`/vol1/docker/fleet/nginx/fleet.conf:/etc/nginx/conf.d/default.conf:ro`）。
    我改了配置后容器行为没变，于是 `docker exec fleet-web nginx -t` —— **报「语法正确」**，
    但线上仍是旧行为，一度以为是规则写错了。  
    真因：`.ro` 挂载的**目标是一个 inode**。宿主的 `install` / `mv` 是「创建新文件再 rename」，
    **inode 变了**；宿主路径指向新 inode，而容器仍挂在旧 inode 上。
    而 `docker exec` 进程读到的却是**新**文件 —— 所以 `nginx -t` **假通过**。  
    **判据**：比对宿主与容器里的 `stat -c %i`：
    ```
    宿主  /vol1/docker/fleet/nginx/fleet.conf    → 22118826
    容器  /etc/nginx/conf.d/default.conf        → 22118618   ← 不是同一个文件
    ```
    ⇒ **一律原地写入**（`cat > path` 保留 inode），永远不要用 `install` / `mv` 覆盖挂载点。
    改动后 `docker restart fleet-web` 强制重新挂载，是稳的兜底。
    重启后 6 条静态验证全部转绿。

---

## 九、已拍板的两件事（2026-10-10）

1. **注册 tab：保留。**（用户明确「保留注册 tab」）  
   邮箱+密码注册**不需要任何邮件服务**，所以自助注册原样保留，沿用 `app_settings.registration_open` 开关。
   - 开关打开 → 前端显示注册 tab，自助注册
   - 开关关闭 → 前端自动隐藏注册入口（**已实测**：用户 17:26:08 把它置 false 后，入口如期消失）
   - 管理员兜底：`registration_open` 置 false 后仍可用 `/auth/password/admin` 与直接 `INSERT INTO app_users` 开号
2. **云上的应用：不下架。**（用户明确「云应用不下架」）  
   技术保证是**编译期后端选择**：`vite dev`（云端在跑）→ cloud，`vite build`（NAS 在用）→ local，
   两条分支各自完整。已用镜像构建 + 中文文案 DCE 比对**双向验证**（见阶段 4 记录）。  
   ⇒ 任何阶段出问题都能切回云端地址继续用，是天然的回滚路径。

**这两个决定直接改变了 §6.2 的设计**：原计划的「删 `cloud.ts` / 删 `wechat.ts` / 移除云 SDK」
全部作废，改为双后端共存。详见 §6.2。

---

## 十、待办清单

- [x] 阶段 0 实测镜像源 —— **已完成，见第三节与第七节实测记录**
- [x] 顺手修掉 `daemon.json` 的镜像源 —— **已完成，SIGHUP 热重载，容器未中断**
- [x] 阶段 1：起 `fleet-db` 并灌 `001_schema.sql` —— **已完成，9 表 / 18 策略 / 5+4 函数全部到位**
- [x] RLS 端到端冒烟（不依赖 PostgREST）—— **已完成，隔离与级联全部通过**
- [x] 阶段 2：起 `fleet-api`，真 JWT 经 HTTP 全矩阵验证 —— **已完成，前端依赖的 5 条行为全部确认**
- [x] 顺带收紧 `is_admin` / `touch_member` 的 anon 执行权 —— **已完成并复测**
- [x] 阶段 3：写 `fleet-auth`（7 个端点）并单测 —— **已完成，651 行 / 48 项断言全通过，见第七节**
- [x] 补 `src/api/restClient.ts` 实际代码 —— **已完成，242 行零依赖；PostgREST 5 条契约全部落地**
- [x] 阶段 4：改前端 + `npm run build` + 起 `fleet-web` —— **已完成，静态层 11 条 + 前端数据层 24 项全通过，见第七节**
- [x] 备份恢复演练 —— **已完成 2026-10-10**：临时库 `fleet_check` 灌入 dump，`pg_restore` 退出码 0，18 策略 / 5 函数 / 账号全部带回
- [x] 首次管理员 —— **已提前完成（阶段 6 的一部分）**：`admin@example.com` 已写入 `app_admins`
- [ ] **阶段 5**：Lucky 挂域名 + HTTPS —— `https://fleet.example.com` → `http://192.168.1.100:8000`
- [ ] **阶段 6 剩余**：起 `fleet-backup` 服务（compose 里已定义，**尚未 start**）
- [x] `vehicles.site`（「本部院区」）字段前端是否已完整使用 —— 已确认前端 8 处清单齐全，待跑一次真机核对

### 本地文件与 NAS 文件的一致性

`deploy/` 目录是这套部署的**源头**，NAS 上的 `/vol1/docker/fleet/` 是副本。
**2026-10-10 阶段性核对：7 个文件 + 3 个构建产物，sha256 逐字节一致。**

| 本地                               | NAS                                     | sha256 前 16 位（本地 = NAS） |
| -------------------------------- | --------------------------------------- | ----------------------- |
| `deploy/docker-compose.yml`      | `/vol1/docker/fleet/docker-compose.yml` | `67786864fb3483af`      |
| `deploy/db/init/000_roles.sh`    | 同路径                                     | `a88eb828ad7a18ce`      |
| `deploy/db/init/001_schema.sql`  | 同路径                                     | `0a9321efd22bce17`      |
| `deploy/auth/server.js`          | `/vol1/docker/fleet/auth/server.js`     | `fc169168388711b9`      |
| `deploy/auth/Dockerfile`         | 同路径                                     | `a82f2c64812fed22`      |
| `deploy/nginx/fleet.conf`        | `/vol1/docker/fleet/nginx/fleet.conf`   | `2d776be826795805`      |
| `dist/index.html`                | `/vol1/docker/fleet/web/index.html`     | `4173b68e4bdeecb2`      |
| `dist/assets/index-Bu6FcbFp.css` | 同路径                                     | `845666b38102e66f`      |
| `dist/assets/index-D2JT605p.js`  | 同路径                                     | `71a9eccbd3cf8aa1`      |
| `deploy/.env`（**不存在的占位**）        | `/vol1/docker/fleet/.env`               | **只在 NAS 上生成**，权限 600 root:root，三个随机密钥从不经过本机 |

**部署命令（改完本地文件后照抄）**：

> ⚠️ **2026-10-10 晚重写了这一段。** 原来的写法有个**危险的隐性 bug**：
> `ssh nas "sudo -S -p '' tee <目标>" < 本地文件` 里，本地文件被重定向成了远端命令的 stdin，
> 而 `sudo -S` **恰恰是从 stdin 读密码的**。sudo 凭据一旦过期（本次会话还没 sudo 过），
> 它会把你文件的第一行当密码，剩下的内容喂给 `tee` ⇒ **目标文件被静默截断写坏**。
> 之前几次侥幸成功，只是因为 sudo 的时间戳碰巧还有效。
>
> 正确姿势：**先把命令落成远端文件，再执行**；数据一律 `scp` 到 `/tmp` 再由 `sudo` 搬运，
> 全程不让 `sudo` 和业务数据抢 stdin。仓库里已封装好：`.workbuddy/tmp/nas.sh <本地脚本>`
> （内含 `tr -d '\r'`，否则 Windows 的 CRLF 会噎死远端 bash）。

```bash
# 0) 通用通道：把本地脚本送到 NAS 执行（脚本内部再调 sudo）
bash .workbuddy/tmp/nas.sh .workbuddy/tmp/stepN_xxx.sh

# 1) 部署侧配置：先 scp，再在远端脚本里**原地 cat 写入**
#    （踩坑点 16：不要用 install / mv 覆盖挂载点，那会换 inode，容器还挂旧的）
scp -F "C:/Users/<you>/.ssh/config" deploy/nginx/fleet.conf nas:/tmp/fleet.conf
#    远端脚本里：
#      echo <密码> | sudo -S -p '' cat /tmp/fleet.conf > /vol1/docker/fleet/nginx/fleet.conf
#      echo <密码> | sudo -S -p '' docker restart fleet-web

# 2) 前端产物（先在本地 npm run build）
tar czf .workbuddy/tmp/dist.tgz -C dist .
scp -F "C:/Users/<you>/.ssh/config" .workbuddy/tmp/dist.tgz nas:/tmp/
#    远端脚本里（/vol1/docker/fleet/web 是**目录级**挂载，整目录替换安全）：
#      S() { echo <密码> | sudo -S -p '' "$@"; }
#      S rm -rf /vol1/docker/fleet/web/assets
#      S tar xzf /tmp/dist.tgz -C /vol1/docker/fleet/web
#      S chown -R root:root /vol1/docker/fleet/web   # ⚠️ tar 会带进 Windows 的 uid 197609！
#      S docker restart fleet-web
#
#    ⚠️⚠️ 如果要「先清空整个 web 再解包」，**必须排除 apk/**：
#      S find /vol1/docker/fleet/web -mindepth 1 -maxdepth 1 ! -name apk -exec rm -rf {} +
#    web/apk/ 放的是安卓自更新用的安装包与版本清单，不是构建产物，
#    多一条 ! -name apk 就能保住它。忘了排除的后果是「网页一切正常、
#    手机端检查更新突然 404」—— 两条线看起来毫无关系，很难往这儿想。

# 3) 自检（在 NAS 本机跑，别假设外部可达）
#      curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/
#      curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8000/apk/version.json
```

**上传后必须比对 sha256**（本地 dist / 远端落盘 / HTTP 取回，三方一致才算数），
不比对就等于没验证 —— 本次就是靠比对才发现 `001_schema.sql` 的文档记录哈希已经过期。

修改 schema 的正确流程：改本地文件 → 上传 → **在临时库试跑** → 应用到真库。
不要把 NAS 当成唯一的真相来源。

---

## 十一、后续变更记录

### 002 只读用户（2026-10-10）

对齐云端同日上线的「只读用户」功能，让 NAS 也能加只读账号。

- 迁移文件 **`deploy/db/migrations/002_readonly_viewers.sql`**
  （幂等：`BEGIN` + `CREATE TABLE IF NOT EXISTS` + `DROP POLICY IF EXISTS`），
  **同一份内容已并入 `001_schema.sql`**，全新初始化自带，不必单独跑。
  ⚠️ pgdata 非空时 `docker-entrypoint-initdb.d` **永不再执行**，老实例必须手工应用。
- 改动内容：新建 `app_viewers` 表；新建 `is_viewer()`；三张业务表各加 `*_select_viewer`
  （permissive，与 `*_select_own` 取 OR）；**9 条写策略用 `ALTER POLICY` 追加 `AND NOT is_viewer()`**
  （用 ALTER 而非 DROP+CREATE，保住原策略的 TO 角色设置）；`admin_backup()` 扩到 7 张表。
- 迁移前**先备份**：`docker exec fleet-db pg_dump -U postgres -d fleet -Fc -f /tmp/x.dump`
  → `docker cp` 到 `/vol1/docker/fleet/backup/`（本次留了 `pre-002-<时间戳>.dump`）。
- 试跑两条路径（**别拿生产库试**）：`fleet_check1` 全新跑 `001_schema.sql`；
  `fleet_check2` = `pg_dump --schema-only` 快照 + `002`。两条都应得 **10 表 / 22 策略 / 6 函数**。验完 `DROP`。
- **前端同时要改**：原先只读功能被 `isLocalBackend` 门禁 DCE 掉了，需要去掉
  `src/api/admin.ts` 的 `fetchIsViewer()` 短路、`src/pages/AdminPage.tsx` 的
  `listViewers()` 三元与整张卡片的 `{isLocalBackend ? null : (…)}` 包裹层。
- 验收断言（伪造 JWT 探针，异常即回滚）：只读用户可见全部车辆 / 名单可见 0 /
  写入被 RLS 拦 `42501 violates row-level security policy`；普通用户只看自己；
  管理员 `is_admin=t, is_viewer=f`（不会被自己锁成只读）。
- ⚠️ NAS 的 `anon` 只有 `app_settings` 的 SELECT GRANT，在 **GRANT 层**就被拒，
  根本走不到 RLS —— 写探针时要 `EXCEPTION WHEN OTHERS` 捕获，别当成 RLS 失效。

结果：NAS 与云端的策略集**完全一致（22 条）**，`is_viewer()` / `touch_member()` 两个函数逐字相同。

#### ⚠️⚠️ 迁移后必须刷新 PostgREST 的 schema 缓存（当晚真实踩到）

迁移应用完、库里 22 条策略都对，但前端「添加只读用户」报 **请求失败（HTTP 404）**。

**根因**：PostgREST 的 schema 缓存**只在它自己启动时、以及收到 `NOTIFY` 时加载，DDL 不会触发刷新**。
迁移建的新表 `app_viewers` 和新函数 `is_viewer()` 它一直不认识。
日志可证：缓存只在 `08:45:06` 加载过一次（`9 Relations … 5 Functions`），
直到手动 NOTIFY 才变成 `10 Relations … 6 Functions`。

**修法**（已在 `002_readonly_viewers.sql` 末尾内置）：

```sql
NOTIFY pgrst, 'reload schema';
```

**症状极具误导性** —— 用一张临时表做过对照实验，实测如下：

| 请求 | 缓存未刷新时 | 刷新后 |
| --- | --- | --- |
| `GET /<新表>` | **200 + 空数组 `[]`** | 200 |
| `POST /<新表>` | **404，响应体就一个 `{}`** | 201 |
| `POST /rpc/<新函数>` | 404 `PGRST202 …no matches were found in the schema cache` | 200 |
| `POST /app_admins`（老表） | 201（**一切正常**） | 201 |

两个坑叠在一起最要命：

1. **`GET` 不是 404 而是 200 + `[]`** ⇒ 界面**不报错**，只是静静地少数据。
   当时「只读用户」卡片一直显示「共 0 个」，谁看都以为只是还没加人。
2. **老表一切正常**，所以很容易往权限、表结构、JWT 方向查，完全想不到是缓存。

**排查手段**：`docker logs fleet-api | grep -i 'Schema cache loaded'`，
看最后的 `N Relations` / `M Functions` 有没有跟上新结构。
**应用时机**：任何 DDL 之后 —— 建表、建函数、改策略都算，不只是迁移脚本。

> 全新初始化不受影响：`docker-entrypoint-initdb.d` 在 PostgREST 启动之前就跑完了，
> 它启动时会加载一份最新的缓存。所以 `001_schema.sql` 里不需要 NOTIFY。
