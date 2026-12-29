#!/bin/bash
# 车队管理系统 —— 整站热备包一键恢复
#
# 前提（新服务器上手工完成，无法自动化）：
#   1. 装 docker + docker compose 插件
#   2. 把「热备包 fleet-hot-*.tar.gz」解包：tar xzf fleet-hot-*.tar.gz
#      （解出 restore.sh / config/ / web/ / data/ / host-config/）
#   3. 把镜像 tar（fleet-images.tar）放到与 restore.sh 同一目录
#      —— 镜像不在热备包里（480M），单独存在异地副本目录
#   4. ./restore.sh [目标目录，默认 /vol1/docker/fleet]
#
# 恢复后仍需手工处理（脚本最后会再提示一遍）：
#   · 域名解析 / 反代（Lucky）→ 指到本机 8888，证书续签
#   · 异地云存储挂载回 /vol02/... 并放回 .fleet-offsite-ok 哨兵
#   · 按 host-config/crontabs.txt 重挂 cron（热备、备份自愈 guard、监控）
#   · fleet-watch 监控脚本重装（host-config/ 里有脚本本体）
set -euo pipefail

SRC=$(cd "$(dirname "$0")" && pwd)
DEST=${1:-/vol1/docker/fleet}

step() { echo; echo "==> $*"; }

step "1/6 自查"
command -v docker >/dev/null || { echo "未安装 docker，请先安装"; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "缺 docker compose 插件"; exit 1; }
DUMP=$(ls -1 "$SRC"/data/fleet-2*.dump 2>/dev/null | head -1)
ROLES=$(ls -1 "$SRC"/data/fleet-roles-2*.sql 2>/dev/null | head -1)
[ -n "$DUMP" ] || echo "[提醒] 包内没有 dump —— 数据要从异地副本另行取（不影响环境恢复）"
if [ -f "$SRC/fleet-images.tar" ]; then
  step "2/6 导入镜像"
  docker load -i "$SRC/fleet-images.tar"
else
  echo "[提醒] 未找到 fleet-images.tar，跳过导入 —— compose up 会按镜像名拉取，"
  echo "       其中 fleet-fleet-auth 是本地构建的，拉不到，需要 docker compose build auth"
fi

step "3/6 配置落位：$DEST"
mkdir -p "$DEST/backup"
cp -a "$SRC/config/." "$DEST/"
cp -a "$SRC/web" "$DEST/web"
[ -n "$DUMP" ] && cp -a "$SRC/data/." "$DEST/backup/"

step "4/6 起数据库（pgdata 为空时自动跑 db/init：000 角色 + 001 全量 schema，已含 018）"
cd "$DEST"
docker compose up -d fleet-db
until docker exec fleet-db pg_isready -U postgres -d fleet >/dev/null 2>&1; do sleep 2; done
# 等 initdb 全部脚本（含 001 建表）跑完：以业务表存在为准
for i in $(seq 1 60); do
  N=$(docker exec fleet-db psql -U postgres -d fleet -tAc \
      "select count(*) from information_schema.tables where table_schema='public'" 2>/dev/null || echo 0)
  [ "$N" -ge 15 ] && break
  sleep 3
done
echo "public 下表数量：$N"

step "5/6 导入角色 + 灌数据"
if [ -n "${ROLES:-}" ]; then
  # 新库 init 已建过核心角色，导入会报 duplicate —— 属预期，忽略
  docker exec -i fleet-db psql -U postgres -d postgres < "$ROLES" 2>&1 \
    | grep -v "already exists" || true
fi
if [ -n "${DUMP:-}" ]; then
  # --clean：001 已建好结构，先删再灌，避免重复对象报错
  docker exec -i fleet-db pg_restore -U postgres -d fleet --clean --if-exists < "$DUMP" 2>&1 \
    | grep -vE "already exists|does not exist, skipping" || true
  echo "灌数据完成，行数抽查："
  docker exec fleet-db psql -U postgres -d fleet -tAc \
    "select 'vehicles', count(*) from vehicles union all select 'attachments', count(*) from attachments"
fi

step "6/6 起整栈"
docker compose up -d
sleep 5
docker compose ps
echo
echo "✅ 恢复完成。请手工确认："
echo "   ① 域名/反代（Lucky）指向本机 8888，证书正常"
echo "   ② 异地云存储挂回 /vol02/... 并放回 .fleet-offsite-ok 哨兵"
echo "   ③ 按 host-config/crontabs.txt 重挂 cron（热备 / 备份 guard / 监控）"
echo "   ④ 浏览器打开系统，登录后核对车辆/附件数量与上面抽查一致"
