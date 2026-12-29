#!/bin/bash
# 整站热备包 —— 每天把「数据之外的环境件」打进一个包推异地。
#
# 数据（dump/roles）由 fleet-backup 容器负责，那个容器只看得到 /backup 和云存储两个目录，
# 摸不到 compose/.env/nginx/前端 —— 而 NAS 全崩时恰恰是这些环境件最费时间。
# 本脚本在宿主机以 root cron 跑（每天 07:15），补齐这一块：
#   打包内容 = compose + .env + nginx 配置 + 前端(含 apk/) + db 建库脚本(含最新迁移)
#            + auth 源码 + 宿主 cron/监控脚本/journald 配置 + 最近一份 dump/roles + restore.sh
#   镜像 tar（~480M）只在镜像清单变化时才重打推异地（平时不重复搬运）。
# 异地写入沿用 fleet-backup 的三道保险：哨兵文件 + cp 后 cmp 逐字节校验 + 失败绝不删本地。
set -u
umask 077

FLEET=/vol1/docker/fleet
BACKUP=$FLEET/backup
OFFSITE=/vol02/1000-1-99d613b6/备份盘/车队管理系统
WATCH=/home/dubin/fleet-watch
LOG=$BACKUP/hotbackup.log
STAMP=$(date +%F)
TAR=$BACKUP/fleet-hot-$STAMP.tar.gz
IMAGES_TMP=/tmp/fleet-images.tar

log() { echo "[$(date '+%F %T')] [热备] $*" >> "$LOG"; }

# 日志防膨胀
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG")" -gt 1048576 ]; then
  tail -n 300 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

log "==== 开始 ===="

# ① 异地可用性（哨兵；与 fleet-backup 容器同一套约定）
OFFSITE_OK=1
if [ ! -f "$OFFSITE/.fleet-offsite-ok" ]; then
  OFFSITE_OK=0
  log "[警告] 异地目录不可用（哨兵缺失），本次只打本地包不推异地"
fi

# ② 组装暂存目录
STAGE=$(mktemp -d /tmp/fleet-hot.XXXXXX) || { log "[错误] 建暂存目录失败，退出"; exit 1; }
mkdir -p "$STAGE/config" "$STAGE/host-config" "$STAGE/data" "$STAGE/web" "$STAGE/host-config/journald"
cp -a "$FLEET/docker-compose.yml" "$FLEET/.env" "$STAGE/config/" 2>/dev/null
cp -a "$FLEET/nginx/fleet.conf" "$STAGE/config/" 2>/dev/null
cp -a "$FLEET/auth" "$STAGE/config/auth" 2>/dev/null
cp -a "$FLEET/db" "$STAGE/config/db" 2>/dev/null
cp -a "$FLEET/web/." "$STAGE/web/" 2>/dev/null            # 前端 dist + apk/（安装包与版本清单）
cp -a "$FLEET/hotbackup/restore.sh" "$STAGE/restore.sh" 2>/dev/null
# 宿主机侧：cron、监控脚本、journald 持久化配置
{ crontab -l 2>/dev/null; echo '--- dubin ---'; crontab -l -u dubin 2>/dev/null; } > "$STAGE/host-config/crontabs.txt" 2>/dev/null
cp -a "$WATCH/fleet-watch.sh" "$WATCH/webhook.key" "$STAGE/host-config/" 2>/dev/null
cp -a /etc/systemd/journald.conf.d/99-persistent.conf "$STAGE/host-config/journald/" 2>/dev/null

# ③ 数据：最近一份 dump + roles（没有也不拦包 —— 数据在云存储另有一份）
DUMP=$(ls -1t "$BACKUP"/fleet-2*.dump 2>/dev/null | head -1)
ROLES=$(ls -1t "$BACKUP"/fleet-roles-2*.sql 2>/dev/null | head -1)
if [ -n "${DUMP:-}" ]; then cp -a "$DUMP" "$STAGE/data/"; else log "[警告] 没有可打包的 dump"; fi
[ -n "${ROLES:-}" ] && cp -a "$ROLES" "$STAGE/data/"

# ④ 打包（⚠️ 铁律 17：以内容为根）
tar czf "$TAR" -C "$STAGE" .
rm -rf "$STAGE"
log "打包完成：$(basename "$TAR") $(du -h "$TAR" | cut -f1)"

# ⑤ 推异地 + cmp 校验
if [ "$OFFSITE_OK" = 1 ]; then
  if cp -f "$TAR" "$OFFSITE/" && cmp -s "$TAR" "$OFFSITE/$(basename "$TAR")"; then
    log "异地已同步：$(basename "$TAR")"
  else
    rm -f "$OFFSITE/$(basename "$TAR")"
    log "[警告] 异地复制失败（不完整副本已删，本地保留）"
  fi
fi

# ⑥ 镜像 tar：清单比对，变化才重打（约 480M，只在必要时搬运）
IMAGES_CUR=$(docker image inspect postgres:16-alpine postgrest/postgrest:v12.2.3 nginx:1.27-alpine fleet-fleet-auth --format '{{.RepoTags}} {{.Id}}' 2>/dev/null | sort)
if [ "$OFFSITE_OK" = 1 ] && { [ ! -f "$OFFSITE/fleet-images.tar" ] || [ ! -f "$OFFSITE/fleet-images.manifest" ] || [ "$IMAGES_CUR" != "$(cat "$OFFSITE/fleet-images.manifest" 2>/dev/null)" ]; }; then
  log "镜像清单变化（或首次），开始 docker save（几分钟）"
  rm -f "$IMAGES_TMP"
  printf '%s\n' "$IMAGES_CUR" > /tmp/fleet-images.manifest
  # ⚠️ 长会话后 DAV 挂载偶发 Bad file descriptor（2026-11-26 实测）：大文件写完再写
  # 小文件可能失败。清单等小文件一律先落 /tmp 再 cp 过去，失败时 cmp 兜底校验。
  if docker save postgres:16-alpine postgrest/postgrest:v12.2.3 nginx:1.27-alpine fleet-fleet-auth -o "$IMAGES_TMP" \
     && cp -f "$IMAGES_TMP" "$OFFSITE/fleet-images.tar" \
     && cmp -s "$IMAGES_TMP" "$OFFSITE/fleet-images.tar" \
     && cp -f /tmp/fleet-images.manifest "$OFFSITE/fleet-images.manifest" \
     && cmp -s /tmp/fleet-images.manifest "$OFFSITE/fleet-images.manifest"; then
    log "镜像 tar 已更新并推异地：$(du -h "$OFFSITE/fleet-images.tar" | cut -f1)"
  else
    log "[警告] 镜像导出/推送失败，异地沿用旧 tar（清单未更新，明天会重试）"
  fi
  rm -f "$IMAGES_TMP" /tmp/fleet-images.manifest
fi

# ⑦ 清理：本地/异地各留 30 天（与 dump 同策略）
find "$BACKUP" -maxdepth 1 -name 'fleet-hot-2*.tar.gz' -mtime +30 -delete 2>/dev/null
find "$OFFSITE" -maxdepth 1 -name 'fleet-hot-2*.tar.gz' -mtime +30 -delete 2>/dev/null
log "结束：本地 $(ls -1 "$BACKUP"/fleet-hot-2*.tar.gz 2>/dev/null | wc -l) 包 / 异地 $(ls -1 "$OFFSITE"/fleet-hot-2*.tar.gz 2>/dev/null | wc -l) 包"
