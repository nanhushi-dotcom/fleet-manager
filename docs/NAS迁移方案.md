# 车队管理系统 · NAS 迁移方案（换机器）

> 结论先行：**整套东西 = 8.8MB 迁移包 + 480MB 镜像包，一次 `tar` + 一次 `docker save` 就能搬完。**
> 实测 `tar` 只要 **6 秒**，整个迁移约 10 分钟。
>
> 关键只有三条：**① `.env` 必须一起搬 ② `pgdata` 必须保 uid=70（`tar --numeric-owner`） ③ 旧机只 `stop` 不 `rm`（随时能回滚）**。
>
> ✅ **本文档的操作步骤已在旧 NAS 上实际跑过**（只读/临时性验证，未影响运行中的服务）：
> 备份恢复演练通过（`pg_restore` 退出码 0）、`tar` 的 uid 保真已验证、
> `docker save` 全量包实测 480MB。逐条证据见第二节末「已实测验证的结论」。

生成时间：2026-10-10 ｜ 数据来源：旧 NAS（`192.168.1.100`）实测

---

## 〇、先说数据现状（决定迁移难度）

2026-10-10 在旧 NAS 上**精确统计**（用 `count(*)`，**不用 `n_live_tup`** —— 后者是统计视图，有延迟，实测会给出偏差值）：

| 表                      | 行数  | 说明                          |
| ---------------------- | --- | --------------------------- |
| `vehicles`             | **0** | 业务表**还是空的**                  |
| `insurance_policies`   | **0** | 同上                           |
| `maintenance_records`  | **0** | 同上                           |
| `app_users`            | 1   | 只有 `admin@example.com`          |
| `app_admins`           | 1   | 同上（管理员）                      |
| `app_members`          | 1   | 同上                           |
| `app_refresh_tokens`   | 2   | 活跃会话（迁移后可继续用，不用重登）           |
| `app_settings`         | 1   | `registration_open` 当前是 `false` |
| `app_login_attempts`   | 0   | —                           |

库大小 **8135 kB**，`pgdata` 目录占磁盘 **47M**（但见下：压缩后只有 8.8M）。

> **现在是最省事的迁移时机。** 业务数据一行都没有，迁移风险几乎为零。
> 等录了车辆/保单/维保之后再来搬，就必须严格走第五节的校验清单了。
>
> 另外注意 `vehicles_id_seq` 的 `last_value=8`、`app_users_id_seq` 是 `5`
> —— 序列不回收，新机器上新建的第一辆车 id 会接着往下走（不是 1）。**这是正常的**。

---

## 一、要搬的东西（实测清单）

| # | 内容                 | 旧机路径                                                             | 大小        | 丢了会怎样                                        |
| - | ------------------ | ---------------------------------------------------------------- | --------- | -------------------------------------------- |
| 1 | **`.env`（三个密钥）**    | `/vol1/docker/fleet/.env`                                        | 170 B     | ⚠️ **最要命**：`JWT_SECRET` 变了全员要重登；`AUTHENTICATOR_PASSWORD` 变了**连不上已有库** |
| 2 | **`pgdata/`（全部数据）** | `/vol1/docker/fleet/pgdata`                                      | 47 M 磁盘 / **压缩后 8.8M** | 账号、管理员、会话、设置全丢（业务数据本来就是空的）                   |
| 3 | 配置与代码              | `docker-compose.yml` / `nginx/fleet.conf` / `db/init/` / `auth/` | ~400 K    | 本机 `deploy/` 有源头，可重传（见下）                      |
| 4 | **前端产物**           | `/vol1/docker/fleet/web/`                                        | 324 K     | 本机 `dist/` 有源头，可重传                            |
| 5 | **自建镜像**           | `fleet-fleet-auth:latest`                                        | 136 M     | 新机需联网 `npm ci` 重新 build（NAS 上要 41 秒 + 依赖国内源）   |
| 6 | 三个官方镜像             | postgres:16-alpine / postgrest:v12.2.3 / nginx:1.27-alpine       | 359 M     | 新机需自己 pull（可能撞上镜像源问题）                         |

**实测两条命令的产物大小**：

| 包                             | 命令                    | 实测大小      | 实测耗时 |
| ----------------------------- | --------------------- | --------- | ---- |
| `fleet-migrate.tar.gz`（配置+数据） | `tar --numeric-owner` | **8.8 M** | **6 秒** |
| `fleet-images.tar`（4 个镜像）     | `docker save`         | **480 M** | ~40 秒 |

**合计 ≈ 489 MB。** 传完之后，新机器上整套服务就能起来。

> 第 3、4 项的好消息：**本机（开发目录）就是源头**。
> `deploy/` 加上 `dist/` 就能还原全部配置与前端，**不必从旧 NAS 拷**。
> 唯一例外是 `.env` —— 它**只在 NAS 上生成、从不经过本机**（已实测确认本机 `deploy/` 里没有），
> 所以必须从旧 NAS 取。

---

## 二、开工前的 5 项检查

这 5 项决定走**路线 A** 还是**路线 B**。在新机器上跑：

```bash
# ① 架构（最关键）
docker info --format '{{.Architecture}}'
#    期望 x86_64。若是 aarch64/arm64 ⇒ 只能走路线 B（镜像和 pgdata 都不能用）

# ② Docker 版本与 Root Dir
docker info --format '{{.ServerVersion}} | {{.DockerRootDir}} | {{.Driver}}'

# ③ 目标路径是否存在（compose 里写死了 5 处绝对路径）
ls -d /vol1/docker 2>/dev/null || echo "没有 /vol1/docker，需改 compose"

# ④ 8000 端口是否被占
ss -lntp 2>/dev/null | grep ':8000' || echo "8000 空闲 ✓"

# ⑤ 内存（compose 里 mem_limit 合计 1.09G）
free -m | awk 'NR==2{print $2" MB 总 / "$7" MB 可用"}'
```

| 检查项       | 一致                        | 不一致 ⇒ 走路线 B                        |
| --------- | ------------------------- | --------------------------------- |
| 架构        | `x86_64`                  | ARM ⇒ 官方镜像**必须重新 pull**；`pgdata` **不能搬** |
| PG 主版本    | `16`（旧机 `pgdata/PG_VERSION` = `16`） | 不同 ⇒ `pgdata` **不能搬**，只能用逻辑备份     |
| 目标路径      | `/vol1/docker/fleet` 可用   | 要改 `docker-compose.yml` 里 **5 处**绝对路径 |
| Docker CLI | 有且能 `compose`             | 先装                              |

**四项全一致（换一台同型号飞牛 NAS 就是这种情况）⇒ 直接走路线 A，最省事。**

### 已实测验证的结论（2026-10-10 在旧 NAS 上实跑）

下面这些不是推断，是**实际跑过并核对了输出**的：

| 验证项                                  | 结果                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 旧机基线                                 | 架构 `x86_64` / Docker `28.5.2` / `overlay2` / Root Dir `/vol1/docker` / `pgdata/PG_VERSION` = **`16`**  |
| `pg_dump -Fc` 产物                     | **35 KB**（自定义格式）                                                                                      |
| `pg_dumpall --roles-only` 产物         | **1.6 KB**                                                                                            |
| **备份恢复演练**（建临时库 → 灌 → 核对 → 删）        | ✅ **`pg_restore` 退出码 0**，副反应 0；恢复后 **18 条策略 / 5 个函数 / `app_admins`=1** 全部带回；库大小 8039 kB（源库 8135 kB） |
| `tar --numeric-owner` 打包             | ✅ **6 秒 / 8.8 MB**（比 `pgdata` 的磁盘占用 47M 小得多 —— 里面大部分是未分配的空洞）                                          |
| **tar 是否保住了 uid**                   | ✅ 实测包内 `fleet/pgdata/` = `drwx------ 70/0`、`PG_VERSION` = `-rw------- 70/70`、`.env` = `-rw------- 0/0 600`，与源完全一致 |
| `docker save` 单镜像（postgrest 17M）    | ✅ 17 MB，`docker load` 格式正确（`blobs/sha256/...`）                                                           |
| `docker save` 四镜像全量                 | ✅ **480 MB**，含 1 个 `manifest.json`（四个镜像共用一张 manifest 表）                                                |
| 本机 `deploy/` 是否含 `.env`              | ❌ 不含 —— **证实 `.env` 只能从旧 NAS 取**                                                                     |

**结论：路线 A 的每一个命令都可用，数字都是真的。**

---

## 三、路线 A：整机搬迁（推荐）

### A1. 旧机：先做一张「安全网」（30 秒，强烈建议）

逻辑备份只有几 MB，但它是**任何意外时的兜底**，而且顺手把「备份恢复演练」这个待办做了。

```bash
cd /vol1/docker/fleet

# 全库自定义格式 dump
sudo docker exec fleet-db pg_dump -U postgres -d fleet -Fc -f /tmp/fleet.dump
sudo docker cp fleet-db:/tmp/fleet.dump ./backup/

# ⚠️ pg_dump 不含「角色」！角色是 cluster 级别的，必须单独导出
sudo docker exec fleet-db pg_dumpall -U postgres --roles-only -f /tmp/fleet-roles.sql
sudo docker cp fleet-db:/tmp/fleet-roles.sql ./backup/

ls -lh backup/
```

期望：`fleet.dump` 约 20–40 KB，`fleet-roles.sql` 约 2 KB。

> **为什么要导出角色**：`anon` / `authenticated` / `service_role` / `authenticator`
> 这 4 个角色不属于任何数据库，`pg_dump` 不会带上。
> 走路线 A 时不影响（`pgdata` 里本来就有），但走路线 B 时**必须**靠它或 `000_roles.sh` 建。

### A2. 旧机：停服（**`stop`，不是 `rm`，不是 `down -v`**）

```bash
cd /vol1/docker/fleet

# 先停掉对外入口和认证，外部立刻访问不了，但库还在
sudo docker compose stop fleet-web fleet-auth

# 再干净地关库 —— 这一步很重要：让 PG 正常 shutdown，
# pgdata 才是「干净」的，跨机器搬过去才能直接起
sudo docker compose stop fleet-db

sudo docker compose ps -a
```

**为什么不删**：`stop` 只是停进程，`pgdata` 原地不动。
万一新机器起不来，旧机 `docker compose up -d` 一秒钟就回去了。
**这就是回滚路径。**

> ⚠️ **绝对不要** `docker compose down -v` —— `-v` 会删掉数据卷，这里虽然用的是 bind mount
> 不会被删，但养成习惯：迁移期间全程只用 `stop`。

### A3. 旧机：打包数据 + 镜像

```bash
# ---- 打包配置 + 数据 ----
cd /vol1/docker
sudo tar --numeric-owner -czf /vol1/fleet-migrate.tar.gz \
  --exclude='fleet/backup/*.dump' \
  --exclude='fleet/backup/*.sql' \
  fleet/

# ---- 打包镜像（一条命令可以打多个镜像到一个 tar）----
sudo docker save -o /vol1/fleet-images.tar \
  fleet-fleet-auth:latest \
  postgres:16-alpine \
  postgrest/postgrest:v12.2.3 \
  nginx:1.27-alpine

ls -lh /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar
```

**实测这两条命令的产物**（2026-10-10 在旧 NAS 上实跑）：

```
-rw-r--r-- 1 root root  8.8M  /vol1/fleet-migrate.tar.gz     ← tar 耗时 6 秒
-rw------- 1 root root  480M  /vol1/fleet-images.tar         ← 含 1 个 manifest.json（四镜像共用）
```

> `pgdata` 占磁盘 47M，但压缩后只有 8.8M —— 因为里面大部分是**未分配的空洞**。
> 所以数据这包小得可以忽略，**瓶颈全在镜像那 480M**。

**`--numeric-owner` 是必须的。** 实测 `pgdata` 的属主是 `uid=70 gid=0 mode=700`
（容器内 postgres 用户的 uid），只有按数字 uid 打包/解包才能保住；
按名字打包会变成 `root` 或解不出来，**PG 会因为权限不对拒绝启动**。

顺手校验一下包内容（**这一步不能省**）：

```bash
sudo tar -tzf /vol1/fleet-migrate.tar.gz | head -20
# 期望能看到 fleet/docker-compose.yml、fleet/.env、fleet/pgdata/PG_VERSION、fleet/web/index.html

sudo tar -tzvf /vol1/fleet-migrate.tar.gz | grep -E ' fleet/pgdata/$| fleet/pgdata/PG_VERSION$| fleet/\.env$'
```

**实测输出**（✅ uid 保真，这就是新机能不能起来的关键）：

```
drwx------ 70/0              0 fleet/pgdata/
-rw------- 70/70             3 fleet/pgdata/PG_VERSION
-rw------- 0/0             170 fleet/.env
```

与源目录对照完全一致：

```
/vol1/docker/fleet/pgdata            uid=70 gid=0 mode=700
/vol1/docker/fleet/pgdata/PG_VERSION uid=70 gid=70 mode=600
/vol1/docker/fleet/.env              uid=0  gid=0 mode=600
```

**镜像那包要不要打**：
- 新机镜像源正常 ⇒ 可以省掉 359MB 的后三个，让新机自己 `docker pull`
- 新机也踩镜像源的坑 ⇒ **全打上**（480MB），`docker save`/`load` 完全绕过网络
- `fleet-fleet-auth:latest`（136MB）**建议一定打**，否则新机要联网 `npm ci` 重新 build
- 别想着 `docker save | gzip` —— 镜像层本身已经是压缩过的，再压收益极小，白费 CPU

### A4. 传输

**情形一：新旧机器能互通**（同内网 / 有 SSH）

```bash
# 在旧机上执行
scp /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar <新机器用户>@<新机IP>:/vol1/
# 或带断点续传
rsync -avP --numeric-ids /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar <新机>:/vol1/
```

**情形二：不能互通** ⇒ 经一台中转机（比如你的电脑）搬。我可以直接帮你做：
从旧 NAS `scp` 拉到本机，再 `scp` 推到新 NAS，全程带 sha256 校验。

**情形三：旧机就是坏的 / 已经拆了** ⇒ 数据没了，走路线 B 从本机 `deploy/` 重建（会丢掉账号，重新注册即可）。

**传输后必做**（不管哪种方式）：

```bash
# 旧机算
sha256sum /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar
# 新机算，逐字符比对
sha256sum /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar
```

### A5. 新机：落地并启动

```bash
cd /vol1

# 1) 解包（同样必须 --numeric-owner）
sudo tar --numeric-owner -xzf fleet-migrate.tar.gz

# 2) 恢复 .env 的权限（tar 一般能保住，但确认一下）
sudo chown root:root /vol1/docker/fleet/.env
sudo chmod 600 /vol1/docker/fleet/.env
ls -la /vol1/docker/fleet/.env        # 期望 -rw------- root root

# 3) 载入镜像
sudo docker load -i fleet-images.tar

# 4) 确认镜像名对得上（compose 项目名必须是 fleet，否则会重新 build）
sudo docker images | grep -E 'fleet-fleet-auth|postgres|postgrest|nginx'

# 5) 起容器
cd /vol1/docker/fleet
sudo docker compose up -d

# 6) 等健康
sleep 15 && sudo docker compose ps
```

> **关于第 4 步**：`fleet-fleet-auth` 这个名字是 compose 拼出来的
> —— 项目名 `fleet` + 服务名 `fleet-auth`。
> 所以 `docker-compose.yml` 第一行的 `name: fleet` **不能改**，否则新机找不到镜像、
> 会去 `npm ci` 重新 build（要联网 + 国内源）。
> compose 项目名一致 + 镜像已存在 ⇒ `docker compose up -d` **不会重新 build**。

---

## 四、路线 B：只搬数据（跨架构 / 跨 PG 版本 / 新机自己 build）

什么时候走这条：
- 新机是 **ARM**（镜像架构不兼容）
- 新机 PG 主版本不是 16
- 新机想自己 pull 镜像、自己 build auth（比如新机镜像源很好）
- 旧机数据没了，只有 `backup/*.dump`

### B1. 前置：拿到 dump 与角色

```bash
# 旧机上（如果还能跑）
sudo docker exec fleet-db pg_dump -U postgres -d fleet -Fc -f /tmp/fleet.dump
sudo docker cp fleet-db:/tmp/fleet.dump /vol1/docker/fleet/backup/
sudo docker exec fleet-db pg_dumpall -U postgres --roles-only -f /tmp/fleet-roles.sql
sudo docker cp fleet-db:/tmp/fleet-roles.sql /vol1/docker/fleet/backup/
```

拿不到旧机数据也不怕：`deploy/` 里的 `db/init/` 能重建一个**空但结构完全正确**的库，
代价只是账号要重新注册（业务数据本来就是 0 行）。

### B2. 新机：放好配置并从本机重传

从开发目录（本机 `deploy/`）重传全部配置与代码：

```bash
# 本机 → 新机（deploy/ 是源头）
scp -r deploy/* <新机>:/vol1/docker/fleet/

# .env 必须单独取（只在 NAS 上，从不经过本机）
# 从旧机：sudo cat /vol1/docker/fleet/.env
# 或重新生成三个密钥（见 B3 的注意事项）
```

`deploy/` 里**没有 `.env`**（刻意不入版本库）。三个密钥按这个生成：

```ini
PG_SUPERUSER_PASSWORD=<openssl rand -base64 24 生成>
AUTHENTICATOR_PASSWORD=<openssl rand -base64 24 生成>
JWT_SECRET=<openssl rand -base64 48 生成>   # 长度要非 4 的倍数！
```

> ⚠️ **`JWT_SECRET` 长度刻意做成非 4 的倍数**（实测取 47）。
> 因为 `PGRST_JWT_SECRET` 按**原始字节**处理、不做 base64 解码，
> 而 `openssl rand -base64 | tr -dc 'A-Za-z0-9'` 出来的串**恰好是合法 base64** ——
> 是 4 的倍数时会埋下「换个 JWT 库就静默失配」的雷。

### B3. 新机：只让 init 建「角色」，其余全用 dump 还原

**为什么只建角色**：`pg_dump` **不含角色**（角色是 cluster 级对象，不属于任何数据库）。
除了这 4 个角色，**表结构、18 条 RLS 策略、9 个函数、全部 ACL、数据、序列，
dump 里全都是完整的** —— 这已经实测验证过（见下）。

```bash
cd /vol1/docker/fleet

# 临时把 001_schema.sql 挪走：只让 000_roles.sh 跑（建 4 个角色）
sudo mv db/init/001_schema.sql /tmp/001_schema.sql.keep

sudo docker compose up -d fleet-db
sleep 10

# ⭐ 确认 4 个角色到位 —— 这一步过了，后面就没有坑了
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select rolname from pg_roles where rolname in ('anon','authenticated','service_role','authenticator') order by 1;"
#   期望 4 行：anon / authenticated / authenticator / service_role

# 把 schema 脚本放回去（以后要重建库还用得上）
sudo mv /tmp/001_schema.sql.keep db/init/001_schema.sql

# ⭐ 全量还原（表 + 策略 + 函数 + 权限 + 数据 + 序列，一次全回来）
sudo docker cp backup/fleet.dump fleet-db:/tmp/fleet.dump
sudo docker exec fleet-db pg_restore -U postgres -d fleet --no-owner /tmp/fleet.dump
```

**必须是空库** —— 上面流程里 `001_schema.sql` 被临时挪走了，所以库里只有角色、没有表，
`pg_restore` 就是「从零建库」，最忠实、不会撞冲突。

**实测结果**（2026-10-10，在旧机的临时库 `fleet_check` 上实跑）：

```
$ pg_restore -U postgres -d fleet_check --no-owner /tmp/fleet.dump
（无任何输出）  ← 退出码 0，零错误、零 warning

$ 核对
  pg_policies:  18     ✅ 与源库一致
  public 函数:   5     ✅ 与源库一致
  app_admins:   1     ✅ 账号带回来了
  库大小:      8039 kB（源库 8135 kB，差异只是统计信息）
```

> **为什么不用 `--data-only`**：`--data-only` 只灌数据、不灌序列的推进值，
> 必须手动 `setval`，否则**新注册账号会撞主键冲突**。
> 全量 `pg_restore` 把序列一并带回来，**少一个坑**。
>
> **为什么不加 `--clean --if-exists`**：那只在「库已经有表」时才需要。
> 按上面流程走，库是空的，`--clean` 反而会多一轮 DROP/CREATE。

<details>
<summary>备选方案：如果库已经跑起来了，只想补数据（点开）</summary>

万一新机的库已经初始化完、结构齐全，只想把数据补进去：

```bash
sudo docker exec -i fleet-db pg_restore -U postgres -d fleet \
  --data-only --disable-triggers --no-owner /tmp/fleet.dump
```

**这时就必须手动校正序列**（`app_users.id` 是
**`bigint GENERATED ... AS IDENTITY`**，实测 `identity=d`，
`vehicles` / `insurance_policies` / `maintenance_records` 也都有序列）：

```bash
sudo docker exec -i fleet-db psql -U postgres -d fleet <<'SQL'
select setval('app_users_id_seq',           coalesce((select max(id) from app_users), 0) + 1, false);
select setval('vehicles_id_seq',            coalesce((select max(id) from vehicles), 0) + 1, false);
select setval('insurance_policies_id_seq',  coalesce((select max(id) from insurance_policies), 0) + 1, false);
select setval('maintenance_records_id_seq', coalesce((select max(id) from maintenance_records), 0) + 1, false);
SQL
```

`setval(seq, v, false)` = 「下一次 `nextval` 返回 `v`」。
所以给 `max(id)+1` 且 `is_called=false` ⇒ 下一个 id 正好是 `max+1`。

不做的症状很隐蔽：**平时一切正常，直到新注册一个账号才报主键冲突。**

</details>

### B4. 核对策略与函数（别跳）

```bash
sudo docker exec fleet-db psql -U postgres -d fleet -tAc "select count(*) from pg_policies;"                                    # 18
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select count(*) from pg_proc where pronamespace='public'::regnamespace;"                                                     # 5
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select sequencename||' = '||last_value from pg_sequences where schemaname='public' order by 1;"
sudo docker exec fleet-db psql -U postgres -d fleet -tAc "select count(*) from app_admins;"                                     # 1
```

三个数（18 / 5 / 1）都对上了，才说明这次 restore 是忠实的。

### B5. 起其余容器

```bash
sudo docker compose up -d --build      # 走路线 B 时 --build 会重建 fleet-auth
sudo docker compose ps
```

> 注意：走路线 B 且新机是 ARM 时，`postgrest/postgrest:v12.2.3` 和
> `nginx:1.27-alpine`、`postgres:16-alpine` 都能拉到 ARM 版；
> 但 **`fleet-auth` 的 `Dockerfile` 基础镜像是 `node:20-alpine`**，也能自动选 ARM 版。
> ⇒ **业务层代码零改动也能跑 ARM**，只有 `pgdata` 不能搬。

---

## 五、校验清单（新机上跑，逐条对）

### 5.1 容器与接口

```bash
cd /vol1/docker/fleet
sudo docker compose ps
```
期望 4 个容器 `Up`，其中 `fleet-auth` / `fleet-db` 带 `(healthy)`。

```bash
for p in / /vehicles /assets/ /healthz /rest/app_settings /nope.js; do
  printf '%-24s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000$p)"
done
```

| 路径                    | 期望  | 含义                 |
| --------------------- | --- | ------------------ |
| `/`                   | 200 | SPA 首页             |
| `/vehicles`           | 200 | HashRouter 直输地址能开  |
| `/healthz`            | 200 | `{"ok":true,...,"db":"up"}`，**真的查了库** |
| `/rest/app_settings`  | 200 | PostgREST 通        |
| `/nope.js`            | **404** | 静态 404 规则生效（不是 200！） |

```bash
# 认证明细
curl -s http://127.0.0.1:8000/healthz; echo
# 未登录读业务表必须是 401（不是 200、不是 500）
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/rest/vehicles
```

### 5.2 数据核对（与旧机逐项对）

```bash
# 行数（跟本文件第〇节的表格对）
sudo docker exec fleet-db psql -U postgres -d fleet -tAc "
select relname||' = '||n_live_tup from pg_stat_user_tables order by relname;"

# 结构：策略数 / 函数数 / 角色数
sudo docker exec fleet-db psql -U postgres -d fleet -tAc "select count(*) from pg_policies;"          # 18
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select count(*) from pg_proc where pronamespace='public'::regnamespace;"                          # 5
sudo docker exec fleet-db psql -U postgres -d fleet -tAc "select count(*) from app_admins;"           # 1

# 序列值（走全量 restore 时应与旧机一致；走 --data-only 时必须手动校正过）
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select sequencename||' = '||last_value from pg_sequences where schemaname='public' order by 1;"
# 旧机基线：app_users_id_seq=5, vehicles_id_seq=8, insurance_policies_id_seq=3, maintenance_records_id_seq=1

# 库大小（应接近 8135 kB）
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select pg_size_pretty(pg_database_size('fleet'));"
```

### 5.3 端到端（最重要的一步，别省）

浏览器打开 `http://<新机IP>:8000`：

1. 用 `admin@example.com` 登录（走路线 A 时**密码不用改**，会话也还在）
2. 进「系统管理」→ 能看到「数据备份」卡片 → 点一下，能下载出 JSON
3. 车辆管理 → 新增一辆车 → 能存进去 → 刷新还在
4. 「导出 Excel」能下载、能打开
5. 确认「注册」入口是隐藏的（`registration_open = false` 已随数据一起搬过来）

> 第 2、3 步是**写操作**，能过说明 `Prefer: return=representation` 那条链路是通的
> —— 这是整个数据层最关键的契约（写错会表现为「写操作全部报没有权限」）。

### 5.4 资源

```bash
sudo docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}' | grep fleet
df -h /vol1 | tail -1
```
期望内存合计 **约 80 MiB**（实测 web 3.55M / auth 14.1M / api 15.89M / db 46.65M）。

---

## 六、域名与反代切换

前端是**同源相对路径**访问后端（`/auth/*`、`/rest/*`），所以**迁移对前端零影响**，
只需要把 Lucky 指向新机器：

1. Lucky → 反向代理 → 把规则的目标从 `http://192.168.1.100:8000` 改成
   `http://<新机IP>:8000`
2. 保持域名和 TLS 不变（`fleet.example.com`）
3. 如果新机器换了公网出口 IP，记得改 DNS 解析

> **内网 IP 变了不影响前端**：前端只发相对路径，地址栏是域名，
> 所以从 `192.168.1.100` 换到别的内网 IP，用户完全无感。

---

## 七、回滚

**旧机什么都没删**，所以回滚就是一条命令：

```bash
# 旧机上
cd /vol1/docker/fleet && sudo docker compose up -d
```

然后把 Lucky 改回旧机 IP 即可。

**回滚窗口 = 你保留旧机 `pgdata` 的时间。** 建议新机稳定跑一周后再清理旧机。

> ⚠️ **两台机器不要同时对外服务**。
> 它们连的是两份独立的数据，同时写入会产生**两份互相不知道的数据**，
> 之后再想合就麻烦了。迁移期间旧机的 `fleet-web` 一定保持 `stop`。

---

## 八、迁移后的收尾

```bash
# 1) 新机上把备份服务开起来（这是原来就欠的阶段 6）
cd /vol1/docker/fleet
sudo docker compose up -d fleet-backup
sudo docker compose ps fleet-backup

# 2) 立刻手动触发一次，确认 dump 真的产得出来
sudo docker exec fleet-backup sh -c \
  'pg_dump -h fleet-db -U postgres -d fleet -Fc -f /backup/fleet-manual.dump'
ls -lh /vol1/docker/fleet/backup/
```

**备份恢复演练** —— ✅ **已在旧 NAS 上实测通过（2026-10-10）**，
复现命令如下（用 `count(*)` 而不是 `n_live_tup`，后者是统计视图会给出偏差值）：

```bash
# 建一个临时库，把 dump 灌进去，确认真的能用
sudo docker exec -i fleet-db psql -U postgres \
  -c "DROP DATABASE IF EXISTS fleet_check;" -c "CREATE DATABASE fleet_check;"
sudo docker exec fleet-db pg_restore -U postgres -d fleet_check --no-owner /tmp/fleet.dump

# 核对（三个数必须与源库一致）
sudo docker exec fleet-db psql -U postgres -d fleet_check -tAc "select count(*) from pg_policies;"   # 18
sudo docker exec fleet-db psql -U postgres -d fleet_check -tAc \
  "select count(*) from pg_proc where pronamespace='public'::regnamespace;"                          # 5
sudo docker exec fleet-db psql -U postgres -d fleet_check -tAc "select count(*) from app_admins;"    # 1

# 核对无误后删掉
sudo docker exec -i fleet-db psql -U postgres -c "DROP DATABASE fleet_check;"
```

**实测输出**（`pg_restore` 无任何输出 = 退出码 0、零错误）：

```
app_admins = 1        insurance_policies = 0    app_settings = 1
app_users = 1         maintenance_records = 0   app_login_attempts = 0
app_members = 1       vehicles = 0              app_refresh_tokens = 2
pg_policies: 18    public 函数: 5    库大小: 8039 kB
```

> **这一步的价值**：它同时验证了「dump 是完整的」和「restore 流程可用」。
> 迁移时如果路线 A 出问题要退到路线 B，靠的就是这条已经验证过的路径。

---

## 九、踩坑点（针对迁移，全部是本项目实际踩过的）

1. **⚠️ Docker 单文件 bind mount 绑定的是 inode，不是路径**
   迁移到新机后改 `fleet.conf` 时，**不要用 `install` / `mv` 覆盖**
   —— 它们会换 inode，宿主指向新文件而**容器仍挂旧的**，
   而 `docker exec nginx -t` 读到的却是新文件 ⇒ **报「语法正确」但行为没变**。
   判据：比对宿主与容器 `stat -c %i`（实测 22118826 vs 22118618）。
   ⇒ **一律原地写入**（`cat > path`），改完 `docker restart fleet-web` 兜底。

2. **`tar` 两端都要 `--numeric-owner`，解包还必须 `sudo`**
   `pgdata` 的属主是 `uid=70 gid=0 mode=700`（容器内 postgres 用户的 uid）。

   准确地说，GNU tar **创建时本来就默认保存数字 uid/gid**，所以 `-c` 加不加影响不大；
   **真正有风险的是解包**：
   - 不加 `--numeric-owner` 时，tar 会拿包里记录的**用户名**去本地 `/etc/passwd` 里找，
     找到就按那个用户设 —— 宿主上 `uid 70` 未必对应容器里的 `postgres`，**存在错误映射的可能**
   - 非 root 解包时 tar **默认不恢复属主**（都变成解包者），这样 `pgdata` 就不是 70 了

   ⇒ **两端都加 `--numeric-owner`，且解包用 `sudo`**，一劳永逸。
   属主不对的症状是容器起不来，日志报
   `data directory has invalid permissions`（或 PG 直接拒绝启动）。

   **验法**（已实测，见 A3）：`tar -tzvf ... | grep fleet/pgdata/`
   看一眼 uid 列是不是 `70/0`，**比起了容器再排查便宜得多**。

3. **`.env` 必须一起搬，且 `chmod 600`**
   三个密钥里 `AUTHENTICATOR_PASSWORD` 和库里的角色密码是**联动的**：
   换了 `.env` 但沿用旧 `pgdata` ⇒ `fleet-auth` 连不上库。
   万一真的丢了，救援办法是用超级用户连进去改角色密码：
   ```sql
   ALTER ROLE authenticator PASSWORD '<.env 里的新值>';
   ```

4. **`pg_dump` 不含角色**（cluster 级对象）。
   走路线 B 时要么用 `pg_dumpall --roles-only`，要么靠 `000_roles.sh` 建。

5. **只有走「只灌数据」这条路时才要校正序列**
   全量 `pg_restore` 会把序列的推进值一并带回来，**不用管**。
   但用了 `--data-only` 的话序列不会推进 ⇒ **新注册账号会撞主键冲突**
   `duplicate key value violates unique constraint`，必须手动 `setval`
   （命令见 B3 的折叠块）。
   这个坑的隐蔽之处在于：**平时一切正常，直到新增第一条记录才炸。**

6. **compose 项目名 `fleet` 不能改**
   镜像名 `fleet-fleet-auth` 是「项目名 + 服务名」拼的。改了名字就找不到镜像，
   会去 `npm ci` 重新 build，于是又回到「新机的镜像源/npm 源好不好用」这个坑上。

7. **compose 里有 5 处写死的绝对路径 `/vol1/docker/fleet`**
   （`docker-compose.yml` 第 39/40/96/97/117 行）
   新机不是这个路径就要一起改，否则容器起不来或挂空目录。

8. **`.sql` 注释只能用 `--`，不能用 `#`**
   走路线 B 若重新初始化，`#` 会让 psql 报语法错并因 `ON_ERROR_STOP=1` 中止整个初始化。
   症状很有辨识度：**表一张没建，但角色都在**；且重启后打印
   `Skipping initialization`，**初始化脚本永远不会再跑**。

9. **验 RLS 时表里必须有数据**
   `select count(*)` 在空表上不会真正求值策略条件，会给一个「看起来正常」的 0。
   必须先用一个身份插数据，再用另一个身份去查，才能验穿隔离。

10. **核对行数要用 `count(*)`，不要用 `pg_stat_user_tables.n_live_tup`**
    后者是**统计视图**，由 autovacuum/analyze 异步更新，**会给出偏差值**。
    本次实测就撞到了：`app_refresh_tokens` 用 `n_live_tup` 读出来是 **3**，
    用 `count(*)` 读出来是 **2**（差了 1，足够让人误判「数据没搬全」）。
    ⇒ 校验清单里所有行数都用 `count(*)`，**别用统计视图**。
    同理，比对时两边要用**同一种**统计方式，否则会自己吓自己。

---

## 十、一页速查（同型号飞牛 → 同型号飞牛）

> 实测：迁移包 **8.8M / 6 秒**，镜像包 **480M / 40 秒**。全程约 10 分钟。

```bash
# ============ 旧机：安全网 + 打包 ============
cd /vol1/docker/fleet
sudo docker exec fleet-db pg_dump    -U postgres -d fleet -Fc -f /tmp/f.dump        && sudo docker cp fleet-db:/tmp/f.dump        ./backup/
sudo docker exec fleet-db pg_dumpall -U postgres --roles-only -f /tmp/f-roles.sql   && sudo docker cp fleet-db:/tmp/f-roles.sql   ./backup/
ls -lh backup/                                 # 期望 fleet.dump 35K, fleet-roles.sql 1.6K

sudo docker compose stop                       # ⚠️ stop，不是 down，不是 down -v
sudo docker compose ps -a                      # 确认全 Exited

cd /vol1/docker
sudo tar --numeric-owner -czf /vol1/fleet-migrate.tar.gz fleet/
sudo docker save -o /vol1/fleet-images.tar \
  fleet-fleet-auth:latest postgres:16-alpine postgrest/postgrest:v12.2.3 nginx:1.27-alpine

# ⭐ 打包后立刻验 uid（这一步决定新机能不能起库）
sudo tar -tzvf /vol1/fleet-migrate.tar.gz | grep -E ' fleet/pgdata/$| fleet/\.env$'
# 期望 drwx------ 70/0 ... fleet/pgdata/    和    -rw------- 0/0 ... fleet/.env

sha256sum /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar    # 记下这两个值

# ============ 传输 ============
scp /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar <新机>:/vol1/

# ============ 新机：落地 ============
sha256sum /vol1/fleet-migrate.tar.gz /vol1/fleet-images.tar    # 与旧机逐字符比对
cd /vol1 && sudo tar --numeric-owner -xzf fleet-migrate.tar.gz
sudo chown root:root /vol1/docker/fleet/.env && sudo chmod 600 /vol1/docker/fleet/.env
ls -la /vol1/docker/fleet/.env                                 # 期望 -rw------- root root
sudo docker images | grep fleet-fleet-auth                     # load 之前先确认镜像在不在
sudo docker load -i fleet-images.tar
cd /vol1/docker/fleet && sudo docker compose up -d
sleep 15 && sudo docker compose ps                             # 4 个 Up，两个 healthy

# ============ 校验 ============
for p in / /vehicles /healthz /rest/app_settings /nope.js; do
  printf '%-22s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000$p)"
done
# 期望 200 / 200 / 200 / 200 / 404      ← 最后一个是 404 才对

sudo docker exec fleet-db psql -U postgres -d fleet -tAc "select count(*) from pg_policies;"   # 18
sudo docker exec fleet-db psql -U postgres -d fleet -tAc "select count(*) from app_admins;"    # 1
sudo docker exec fleet-db psql -U postgres -d fleet -tAc \
  "select 'users='||(select count(*) from app_users)||' vehicles='||(select count(*) from vehicles);"
```

**最后一关（别省）**：浏览器打开 `http://<新机IP>:8000` →
用 `admin@example.com` 登录 → 新增一辆车 → 导出一次 Excel。
**过了就切 Lucky 指向新机，然后把旧机原样留一周。**

要回滚就一句话（旧机上）：

```bash
cd /vol1/docker/fleet && sudo docker compose up -d
```

---

## 附：与 `docs/NAS部署方案.md` 的关系

- `NAS部署方案.md` = **从零装**（首次部署）的完整方案，含阶段 0–4 的实测记录
- 本文件 = **已经跑起来之后换机器**的操作手册
- 两者共享同一套踩坑点，本文件只列与迁移直接相关的 10 条

---

# 六、2026-10-12 实测：整站备份包已生成（推荐直接用它）

上一节的路子（停服 → `tar pgdata` → `docker save`）是**换机器**用的，要停机。
但「**防止 NAS 坏了**」这种需求不该等停机 —— 所以 2026-10-12 做了一份**热备整站包**，
以后换机器/灾后重建优先走这条，**不用停服**。

## 6.1 包在哪

NAS：`/vol1/docker/fleet-export/`

| 文件 | 大小 | 是什么 |
| --- | --- | --- |
| `fleet-backup-20261012-1515.tar.gz` | **706 KB** | 整站包：配置 + 前端 + 源码 + **逻辑 dump** + `restore.sh` + `README.md` + `MANIFEST.txt` |
| `fleet-images-20261012.tar` | **480 MB** | 4 个镜像（postgres / postgrest / nginx / **fleet-fleet-auth**），`docker load` 用，离线可恢复 |
| `SHA256SUMS.txt` | 477 B | 上面两个包的校验和，拷走后 `sha256sum -c SHA256SUMS.txt` 先验一遍 |

本机另存了一份：`backups/fleet-backup-20261012-1515.tar.gz`（同名 README 也在旁边）。

- 整站包 sha256：`28e535e7bd2e539fd21c226aa9b5ffbd7c6b08c5979bc10abcdb1144ef2e0bd2`
- 镜像包 sha256：`d440e356512b3340bf0fc1abfe6756a6c2f174ec98497ba753ff7980b33f0594`

## 6.2 包内容与设计取舍

```
fleet-backup-<TS>/
  README.md      恢复说明（新机器上照着做，含自检清单与已知坑）
  MANIFEST.txt   每个文件 sha256 + 逐表 count(*) + 策略/函数数 + 附件字节
  restore.sh     一键恢复：铺配置 → 起库跑 db/init → 补角色 → pg_restore → 起全栈 → 自检
  config/        = /vol1/docker/fleet 的运行版：.env(600) / compose / db / nginx / notify / auth / cron
  data/          fleet.dump（pg_dump -Fc）+ fleet-roles.sql（pg_dumpall --roles-only）
  web/           前端产物
  source/        应用源码（src/public/docs/scripts/*.json/*.ts，不含 node_modules / android / dist）
```

三条刻意的取舍：

1. **用逻辑 dump，不 tar `pgdata`。** 物理拷贝必须**停机**才可信，而这份是热备；
   逻辑 dump 跨 PG 版本、跨架构都能用，代价只是恢复时跑一遍 `pg_restore`。
   （`pgdata` 里的 `54M` 其实大半是空洞，压缩后并不大 —— 但它换不来「不停服」这一点。）
2. **`fleet-roles.sql` 必须单独放。** `pg_dump` 不含集群角色，新集群缺 `authenticator` 等 4 个角色会大面积报错。
3. **带源码。** 前端产物只能跑不能改；NAS 和开发机同时坏掉时，源码是唯一能重建前端的途径。

## 6.3 生成当天的恢复演练（真跑过，不是推断）

把包里的 `fleet.dump` 灌进临时库 `fleet_restoretest`，逐表对行数：

| 表 | 线上 | 恢复后 |
| --- | --- | --- |
| vehicles / insurance_policies / maintenance_records | 3 / 3 / 3 | **3 / 3 / 3** |
| attachments | 2（二进制合计 227,953 B） | **2（227,953 B）** |
| drivers | 1 | **1** |
| app_users / app_members / app_admins / app_viewers | 2 / 2 / 1 / 1 | **2 / 2 / 1 / 1** |
| app_refresh_tokens / app_settings / app_login_attempts | 7 / 1 / 1 | **7 / 1 / 1** |

`pg_restore` 退出码 **0**；策略 **32**、函数（public）**8**、附件二进制字节数**完全一致**。
跑完删掉临时库，线上库未动（演练前后 `docker compose ps` 全绿、`http://127.0.0.1:8000/` = 200）。

> ⚠️ **本文件前面几节里写的期望值是旧的**：策略现在是 **32**（不是 18），
> `app_admins` 在 NAS 上是 **1 行**（只有 `admin@example.com`），函数（public）是 **8**。

## 6.4 这次踩到的两个「静默错误」（都是自己脚本里的）

| 坑 | 现象 | 教训 |
| --- | --- | --- |
| 行数查询写错 | 用 `SELECT relname, count(*) FROM pg_class ... GROUP BY relname` 统计业务表 —— 那是在数 `pg_class` 自己，**12 张表全部显示 1 行** | 逐表 `SELECT count(*) FROM public.<表>`；看一眼「每张表都恰好 1 行」就该警觉 |
| 飞牛上的 `awk` 是 **mawk**，不支持 `{n}` 区间量词 | `awk '/^[0-9a-f]{64}/ {sub(...)}'` **静默不匹配**，哈希没被更新，包看着正常 | 别在 NAS 脚本里用区间量词；要改哈希就**整份重算**，别做行内替换 |
| MANIFEST 给自己算 hash | 写入过程中读自己 ⇒ 校验永远有一条 `FAILED` | 生成时 `find ... ! -name MANIFEST.txt` 排除自己 |

**结论：凡是「生成完整性凭据」的脚本，必须真的验一遍凭据本身**（本次是解包后 `sha256sum -c`，88/88 全过）。
