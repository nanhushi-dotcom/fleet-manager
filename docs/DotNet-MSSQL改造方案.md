# 车队管理系统 .NET + MSSQL 改造方案（评估稿）

> 2026-10-13 · 状态：评估，未动手 · 决策背景：目标宿主为 Windows Server 2022/2025 云主机（必须原生 Windows），团队技术栈 .NET，已有 MSSQL 授权。
> 结论先行：**可行，量级 4–6 周（1 人）**；数据库层 1037 行 SQL 全部重做，前端 api 层 541 行重写，页面与 lib 纯函数零改动。
> 一个必须先回答的战略问题见 §8（云侧那条线怎么办）。

## 1. 现状资产盘点（改造的标尺）

| 资产 | 规模 | 处置 |
|---|---|---|
| 页面 `src/pages/*.tsx`（9 个） | 4507 行 | **零改动** |
| 纯函数 `src/lib/*.ts` | 2195 行 | **零改动**（铁律 8 的红利） |
| `src/api/fleet.ts` / `admin.ts` / `attachments.ts` | 541 行，53 处链式查询 | **重写**（形状取决于 §7 的 API 形状选择） |
| `src/api/restClient.ts`（自实现 PostgREST 客户端） | 242 行 | 形状选 7a 作废；选 7b 保留 |
| `src/api/db.ts`（接缝 + 错误翻译） | 135 行 | 保留骨架，错误码表按 §5.5 更新 |
| 数据库 SQL（init 496 + 4 个 migration） | 1037 行 | **全部重做**：15 处建表 / 47 处策略（运行态 32）/ 18 处函数（运行态 8）/ 10 个触发器 / 33 处 CHECK |
| `deploy/auth/server.js`（自建认证，零框架） | 8 个端点：`/healthz` `/auth/signup` `/auth/signin` `/auth/session` `/auth/me` `/auth/signout` `/auth/password` `/auth/password/admin` | **重写**为 .NET 中的一组 Controller |
| compose / restore.sh / fleet-backup / daily-alert.sh | — | 作废，按 §6 重做（SQL Agent / schtasks / Worker Service） |

## 2. 目标架构

```
浏览器 / 安卓 App
      │ :80（或反代 HTTPS）
┌─────┴──────────────────────────────────────────┐
│  Windows Server 2022/2025（原生，无虚拟化层）        │
│                                                │
│  fleet-api：ASP.NET Core 8（Kestrel，Windows 服务）│
│   · 托管前端静态文件（wwwroot = dist 产物）          │
│   · /rest/* 业务 API                              │
│   · /auth/* 认证 API（JWT 签发与续期）               │
│   · Worker Service：每日备份校验 + 到期提醒           │
│  mssql：SQL Server（沿用已有授权的版本）             │
│   · 12 张表 + RLS 安全策略 + 存储过程                │
└────────────────────────────────────────────────┘
```

5 个容器 → 2 个 Windows 服务。Kestrel 同时托管静态文件与 API，**避开 nginx for Windows（官方定性 beta、非服务进程）与 postgrest.exe（缺 libpq.dll 静默退出）两个坑**。

## 3. 数据库映射（PG → MSSQL，逐类）

### 3.1 表与类型
| PG | MSSQL |
|---|---|
| `bigserial` | `bigint IDENTITY(1,1)`（迁移后 `DBCC CHECKIDENT` 重置种子） |
| `timestamptz DEFAULT now()` | `datetimeoffset DEFAULT SYSDATETIMEOFFSET()` |
| `bytea`（附件本体） | `varbinary(max)` —— **前端改走 multipart 流，不再是 hex 双倍体积**，5MB 就是 5MB，网关不再需要 16m 上限 |
| `jsonb`（备份包聚合用） | `NVARCHAR(MAX)` + `JSON_VALUE/JSON_QUERY`（整行聚合用 `FOR JSON PATH`，见 3.4） |
| `text` | `nvarchar(max)`；中文排序注意选 `Chinese_PRC_90_CI_AS` 一类排序规则并全库统一 |

### 3.2 RLS：安全模型重建（本次改造的核心，也是最大风险）

**与 PG 的两个本质差异（均有官方文档出处）：**

1. **MSSQL 的 RLS 对 dbo / db_owner / 表 owner 同样生效**（Microsoft Learn 原文："Security policies apply to all users, including database owner (DBO) users… If high privileged users… need to see all rows, **the security policy must be written to allow that**"）。所以"管理员全表"不能像 PG 那样靠 owner 免责，**必须显式写进谓词函数**。
2. **没有 permissive（OR）/restrictive（AND）的双策略叠加** —— 一个表一组谓词。10-10「permissive 取 OR 导致静默覆写全表」的事故形态在 MSSQL 上**结构性地不存在**；管理员豁免是谓词里一个显式的 `OR IS_ROLEMEMBER(...)`，看得见、可审计。

**机制对应：**
- PG `USING`（读侧收窄）→ `FILTER PREDICATE`（对 SELECT/UPDATE/DELETE 静默过滤）
- PG `WITH CHECK`（写侧校验）→ `BLOCK PREDICATE`，**且 UPDATE 要同时挂 BEFORE 与 AFTER 两条**（BEFORE 挡"当前行就违反谓词"、AFTER 挡"改成违反谓词的值"；MSSQL 官方明确两者是拆开的）
- PG `auth.uid()` → JWT 验签后由后端 `EXEC sp_set_session_context N'uid', @uid, @read_only = 1`
- PG `SECURITY DEFINER`（`admin_backup` / `admin_tenant_stats` / `admin_vehicles_of` / `touch_member`）→ 不再需要"换身份"，因为管理员豁免就在谓词里；`admin_backup` 类整行聚合用 `FOR JSON PATH`
- viewer（`app_viewers` 按邮箱 + `is_viewer()`）→ 谓词函数里同样以 `SESSION_CONTEXT` 里的 `is_viewer` 标志参与判定，或维持"邮箱在 `app_viewers` 表中"的查询（谓词内表联接要克制，官方建议避免过多联接）

**示例（vehicles，其余三张业务表同构）：**

```sql
CREATE SCHEMA sec;
GO
CREATE FUNCTION sec.fn_owner_predicate(@owner_id nvarchar(64))
RETURNS TABLE WITH SCHEMABINDING
AS RETURN
  SELECT 1 AS ok
  WHERE @owner_id = CAST(SESSION_CONTEXT(N'uid') AS nvarchar(64))
     OR CONVERT(bit, SESSION_CONTEXT(N'is_admin')) = 1
     OR (CONVERT(bit, SESSION_CONTEXT(N'is_viewer')) = 1
         AND SESSION_CONTEXT(N'viewer_email') = @owner_id); -- 若 viewer 映射直接用 owner 维度则相应调整
GO
CREATE SECURITY POLICY sec.pol_vehicles
  ADD FILTER PREDICATE sec.fn_owner_predicate(owner_id) ON dbo.vehicles,
  ADD BLOCK  PREDICATE sec.fn_owner_predicate(owner_id) ON dbo.vehicles
      AFTER INSERT, AFTER UPDATE, BEFORE UPDATE, BEFORE DELETE
  WITH (STATE = ON);
```

> 实施纪律：每张业务表的写侧 FILTER+BLOCK 组合好后，**必须复刻 H4 的越权探针**（A 账号 JWT 读/改/删 B 账号行 → 期望空集/失败；管理员账号读任意行 → 期望全量；只读账号写 → 期望失败），全部通过才算 M1 完成。

### 3.3 触发器与 CHECK
- MSSQL **没有 BEFORE 触发器**（只有 AFTER / INSTEAD OF）。现有"BEFORE INSERT 白名单校验 + CHECK"在 MSSQL 上反而变简单：**CHECK 约束先于 AFTER 触发器执行且始终生效**（无 MySQL 8.0.16 前静默忽略 CHECK 的坑），附件的 `target_table` 白名单与 `size_bytes ∈ (0,5MB]` 全部落成 CHECK；4 个 AFTER DELETE 清理触发器照搬为 AFTER DELETE。
- 错误信息 token（`attachment_target_table_invalid` 等）由 CHECK 的自定义消息或存储过程 `THROW` 携带，供前端 `describeError` 认领。

### 3.4 备份函数
`admin_backup()` 的 `jsonb_agg(t)` 九表整行聚合 → `FOR JSON PATH, INCLUDE_NULL_VALUES` 拼装。**注意逐表对比**：`FOR JSON` 对二进制（应排除的 `data` 列）、日期格式（ISO8601 带时区）、`NULL` 与缺列的语义与 PG 不同，验收时以"恢复演练能整包还原"为准。

### 3.5 授权体系
PG 的 `GRANT`（含 `005_grants.sql` 专补 service_role 的历史教训）→ MSSQL 建两个应用登录：`fleet_app`（业务读写）、`fleet_admin`（迁移/备份）；应用连接一律用 `fleet_app`，管理员能力由谓词豁免 + 存储过程承担，不给应用连接 BYPASS 类权限。

## 4. .NET 后端设计要点

1. **数据访问**：Dapper（查询直白，RLS 在库侧兜底）；EF Core 仅用于迁移工具亦可。
2. **会话上下文注入（新铁律，等价于"绝不无过滤 UPDATE"）**：所有查询必须经统一入口 `OpenUserConnectionAsync(uid, isAdmin, isViewer)` —— 开连接后第一件事 `sp_set_session_context`，且关键键用 `@read_only = 1`。**不允许绕过入口手开连接**。理由：`SESSION_CONTEXT` 存活于连接生命周期，连接池复用（`sp_reset_connection`）的重置行为不可依赖，每请求显式设置是官方推荐姿势；漏设一次即跨账号串数据。
3. **认证**：8 个端点逐一对齐 `server.js` 的行为（登录失败 10 次锁 15 分钟、refresh 90d、access 12h）；`JWT_SECRET` 沿用，claims 结构（`sub`/`role`/`exp`）保持 ⇒ **已登录用户不需要重新登录**。`app_users`/`app_refresh_tokens`/`app_login_attempts` 三表原样迁移。
4. **附件**：`IFormFile` 流式写 `varbinary(max)`，下载走 `FileResult` 流；图片降采样逻辑保留在前端（`lib/attachments.ts` 零改动）。
5. **定时任务**：备份 = SQL Agent 作业或 schtasks + `sqlcmd`（`BACKUP DATABASE` + `RESTORE VERIFYONLY` 自检 + 保留 30 天，对齐 fleet-backup 容器的三件套逻辑）；提醒 = .NET Worker Service（Windows 服务）每日查 30 天内到期项推企微 webhook（管理员豁免连接，等价现在用 postgres 超级用户查全表）。
6. **错误码映射**：`db.ts` 的 `describeError` 换表 —— 唯一约束 `2601/2627`、外键 `547`、非空 `515`、CHECK `275`；`42501`（RLS 拦截）由后端主动判空返回，语义与现在 `.select()` 后判 `data.length` 一致。

## 5. 前端改造

- `api/*.ts` 541 行按 §7 选定形状重写；`lib/`、`pages/`、`types.ts` 零改动。
- `backend.ts` 的 `PROD ? 'local' : 'cloud'` 双后端判定保留 —— 但注意 §8：换 MSSQL 后"云线"是否还存在决定这个开关的去留。
- 前端构建产物照常进 `wwwroot`；APK（Capacitor）重新打包（若选 7b 则可免）。

## 6. 数据迁移

写一个一次性 .NET 控制台工具（可重复执行、可校验）：
1. Npgsql 连 NAS 库（或直接读 `fleet.dump` 还原出的中间库）；
2. 12 张表逐表 `SqlBulkCopy`；`attachments.data` 以字节流直迁（不再 hex）；
3. `DBCC CHECKIDENT` 对齐 IDENTITY 种子；
4. 校验清单（= 现有 restore.sh 自检的 MSSQL 版）：12 表行数一致 / 附件二进制合计 227,953 B / `app_admins` 1 行 / `app_viewers` 1 行 / 越权探针全套通过 / `admin_backup` 产物能整包还原。

## 7. API 形状二选一（影响前端工作量与 APK）

| | 7a 干净 REST（推荐） | 7b 兼容 PostgREST 协议 |
|---|---|---|
| 做法 | `/rest/vehicles` 等常规 REST，后端自然写 | 后端实现 `restClient.ts` Builder 对应的服务端子集（eq/neq/in/is/gte/lte/or/order/limit/range/select/insert/update/delete/rpc/single/maybeSingle，共 53 个调用点覆盖的语法） |
| 前端 api 层 | 541 行重写 | **接近零改动**（`restClient.ts` 指向新地址即可） |
| APK | 重新构建分发 | 可不动 |
| 后端代价 | 无协议层 | 多写约 800–1200 行协议翻译，长期绑死"伪 PostgREST" |
| 长期健康度 | 好 | 差（两边都被协议历史绑架） |

## 8. 必须先决策：云侧那条线怎么办

云端（`@tencent-ai/workbuddy-cloud-sdk`）接的是**托管 PostgreSQL，换不了 MSSQL**。三个选项：
- **A 退役云线**：只保留 Windows 一条线。最简单，但失去 15 天暂停保留期外的异地冗余含义，且与"NAS 备用线"的初衷（防云服务终止）相反方向。
- **B 云线保持现状冻结**：云端继续跑现有 PG 版（代码停在切换前的 tag），Windows 线独立演进。两套代码从此分叉，维护成本 ×1.5。
- **C Windows 线后端选 MySQL 而不是 MSSQL 以求云平台兼容**：牺牲已定方向，且引入"MySQL 无 RLS"的更大风险（见改造讨论），**不建议**。
- 推荐与现状使用习惯一致者优先（近期实际使用都在 NAS/Windows 侧）：**A 或 B**，需明确选择。

## 9. 实施顺序与量级（双轨，旧线不停服）

| 里程碑 | 内容 | 量级 |
|---|---|---|
| M1 | MSSQL 库：建表 + RLS 策略 + 存储过程 + 触发器/CHECK + 迁移工具 + 越权探针 | 1 周 |
| M2 | .NET 后端：认证 8 端点 + 业务 CRUD + 附件 + 会话上下文入口 | 1.5–2 周 |
| M3 | 前端 api 层切换（按 §7）+ 联调 | 0.5–1 周 |
| M4 | 备份作业 + 提醒 Worker + 部署脚本（Windows 服务注册、开机顺序） | 2–3 天 |
| M5 | 数据迁移 + 全量验收（对照 §6 清单）+ 切换，旧 NAS 线保留至验收通过 | 3–5 天 |

合计 4–6 周（1 人）。M5 之前旧线始终是回退点。

## 10. 风险登记

| # | 风险 | 缓解 |
|---|---|---|
| R1 | 重建后的安全模型未经实战（旧模型被 10-10 事故验证并修复过） | 把 H4 探针配方固化为 M1/M5 的自动验收；两账号并发读写回归 |
| R2 | `SESSION_CONTEXT` 连接池复用串号 | §4.2 的统一入口 + `@read_only`；并发两账号压测 |
| R3 | `FOR JSON` 与 `jsonb_agg` 语义差异导致备份包不可还原 | §3.4：以整包还原演练为验收标准 |
| R4 | 云线断裂/分叉 | §8 三选一，先决策再动工 |
| R5 | MSSQL 版本能力（Express 10GB/1.4GB buffer） | 本库体量（附件二进制合计 <0.3MB）Express 绰绰有余；用已有授权版本即可 |
| R6 | APK 需重新打包分发（选 7a） | 把它列入 M3 的发布清单，不必为它改选 7b |

## 11. 不改的理由也留一句（供对照）

当前 PG 栈在 NAS 上已双线对齐、整站备份包 88/88 校验通过、恢复演练跑通。若"Windows 原生"是唯一硬约束，§2 之外的第三条路（保 PG：postgrest.exe + PG for Windows + nginx for Windows，1–2 天）依然成立 —— 本方案是在"团队技术栈 + 已有 MSSQL 授权"两个长期动机下，值得付 4–6 周代价的正统解。两个动机不存在时，不必付这个代价。
