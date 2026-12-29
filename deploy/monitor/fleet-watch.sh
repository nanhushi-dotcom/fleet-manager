#!/bin/bash
# fleet-watch.sh —— 车队管理系统健康巡检（2026-10-22）
#
# 设计要点（每条都有踩过的理由）：
#   1. 脚本放在根分区 /home/dubin/fleet-watch，**故意不放 /vol1** ——
#      /vol1 掉盘时脚本还得能起来报警，脚本和数据放同一块盘等于没有监控。
#   2. 只在「状态发生变化」时推送，避免每 10 分钟刷一次屏；
#      另加 --daily 每天 8:00 发一条总览，用来证明「监控本身还活着」。
#   3. 每项检查都区分「服务真挂了」和「探测路径不通」，告警里写清原因 ——
#      「站点 000 但内网正常」和「站点 502」是两码事，处理方式完全不同。
#   4. 不用 Uptime Kuma：NAS 上行只有 ~127 KB/s，拉镜像要按小时算，
#      而这里需要的东西 curl/openssl/df/find 系统全自带。
#
# 用法：
#   fleet-watch.sh            巡检一次，状态变化才推送
#   fleet-watch.sh --daily    巡检一次并强制推送总览（日报）
#   fleet-watch.sh --check    只打印结果，不推送、不写状态（部署验证用）

set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
STATE="$DIR/state"
LOG="$DIR/watch.log"

HOST="che.example.com"
PORT="8888"
LAN="192.168.1.100"          # 内网直连，用来区分「公网链路问题」和「服务挂了」
DISK_PATH="/vol1"
DISK_MAX=85                  # 百分比，到 85 报（盘满时数据库写入会静默失败）
CERT_MIN_DAYS=14
BACKUP_DIR="/vol1/docker/fleet/backup"
BACKUP_MAX_MIN=1560          # 26 小时：备份每天 22:11 CST 跑，留 2 小时容差

CURL=/usr/bin/curl
OPENSSL=/usr/bin/openssl

MODE="watch"
case "${1:-}" in
  --daily) MODE="daily" ;;
  --check) MODE="check" ;;
esac

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null; }

# 日志超过 512KB 只留末 2000 行，避免 cron 长期跑把根分区撑大
if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 524288 ]; then
  tail -n 2000 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi

# ── 机器人地址 ────────────────────────────────────────────────────────────
# 优先读本地副本：/vol1 掉盘时读不到 notify.env，而那正是最需要发消息的时候。
WEBHOOK=""
if [ -r "$DIR/webhook.key" ]; then
  WEBHOOK="$(head -1 "$DIR/webhook.key" | tr -d '\r\n')"
elif [ -r /vol1/docker/fleet/notify/notify.env ]; then
  WEBHOOK="$(sed -n 's/^WEBHOOK_URL=//p' /vol1/docker/fleet/notify/notify.env \
             | head -1 | tr -d '"' | tr -d "'" | tr -d '\r\n')"
fi

# ── 检查项 ────────────────────────────────────────────────────────────────
CHECKS=(site auth cert disk backup)
declare -A RESULT DET

RESULT[site]=ok; RESULT[auth]=ok; RESULT[cert]=ok; RESULT[disk]=ok; RESULT[backup]=ok
DET[site]=""; DET[auth]=""; DET[cert]=""; DET[disk]=""; DET[backup]=""

# 1. 站点首页 —— 先走公网域名（真实用户视角），失败再走内网复查定位原因
# ⚠️ 二次确认（2026-12-01）：NAS 自测公网域名走的是路由器 NAT 回环（hairpin），
#    该链路会间歇抖动（每次恰卡满 -m 超时、10 分钟后自愈，外部用户完全不受影响）。
#    单次超时直接推告警 = 误报骚扰。故失败后隔 25 秒重试一次，两次都失败才算异常；
#    真宕机最多损失 35 秒确认时间，换来告警可信度。
code="$($CURL -s -o /dev/null -w '%{http_code}' -m 12 "https://$HOST:$PORT/" 2>/dev/null)"
if [ "$code" != "200" ]; then
  sleep 25
  code="$($CURL -s -o /dev/null -w '%{http_code} %{errormsg}' -m 12 "https://$HOST:$PORT/" 2>/dev/null)"
  if [ "${code%% *}" = "200" ]; then
    code="200"
    DET[site]="正常（${code}，首测抖动一次未达告警线）"
  fi
fi
if [ "$code" = "200" ]; then
  [ -z "${DET[site]}" ] && DET[site]="正常（${code}）"
else
  RESULT[site]=fail
  code2="$($CURL -sk -o /dev/null -w '%{http_code}' -m 8 \
          --resolve "$HOST:$PORT:$LAN" "https://$HOST:$PORT/" 2>/dev/null)"
  if [ "$code2" = "200" ]; then
    DET[site]="公网入口不通（两次确认均失败，${code:-超时}），内网直连正常 → 查 Lucky / 运营商链路 / 证书"
  else
    DET[site]="打不开（公网 ${code:-超时}，内网 ${code2:-超时}）"
  fi
fi

# 2. 后端存活 —— /healthz 由 nginx 转发到 fleet-auth，auth 挂了这里会 502
code="$($CURL -sk -o /dev/null -w '%{http_code}' -m 10 \
        --resolve "$HOST:$PORT:$LAN" "https://$HOST:$PORT/healthz" 2>/dev/null)"
if [ "$code" = "200" ]; then
  DET[auth]="正常（${code}）"
else
  RESULT[auth]=fail
  DET[auth]="健康检查返回 ${code:-超时}（502 = fleet-auth 挂了）"
fi

# 3. 证书剩余天数 —— Let's Encrypt 90 天有效，剩 14 天说明自动续期没成功
end="$($OPENSSL s_client -connect "$LAN:$PORT" -servername "$HOST" </dev/null 2>/dev/null \
       | $OPENSSL x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
if [ -z "$end" ]; then
  RESULT[cert]=fail
  DET[cert]="取不到证书（8888 端口是否还在监听？）"
else
  ts="$(date -d "$end" +%s 2>/dev/null || echo 0)"
  days=$(( (ts - $(date +%s)) / 86400 ))
  if [ "$days" -lt "$CERT_MIN_DAYS" ]; then
    RESULT[cert]=fail
    DET[cert]="仅剩 ${days} 天（$(date -d "$end" '+%F') 到期）→ 检查自动续期"
  else
    DET[cert]="剩 ${days} 天"
  fi
fi

# 4. 磁盘 —— /vol1 满了的表现是「整个系统突然写不进任何数据」，且报错很隐晦
used="$(df -P "$DISK_PATH" 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
if [ -z "$used" ]; then
  RESULT[disk]=fail
  DET[disk]="读不到 $DISK_PATH 的占用（是否掉盘？）"
elif [ "$used" -ge "$DISK_MAX" ]; then
  RESULT[disk]=fail
  DET[disk]="已用 ${used}%（阈值 ${DISK_MAX}%）"
else
  DET[disk]="已用 ${used}%"
fi

# 5. 每日备份 —— 只认 26 小时内的 dump；目录读不到要单独说，别混成「没有备份」
if [ ! -d "$BACKUP_DIR" ]; then
  RESULT[backup]=fail
  DET[backup]="备份目录不可访问（/vol1 是否掉盘？）"
else
  f="$(find "$BACKUP_DIR" -maxdepth 1 -name 'fleet-20*.dump' -mmin -"$BACKUP_MAX_MIN" -print -quit 2>/dev/null)"
  if [ -n "$f" ]; then
    DET[backup]="最近一份 $(basename "$f")（$(du -h "$f" 2>/dev/null | cut -f1)）"
  else
    RESULT[backup]=fail
    DET[backup]="26 小时内没有新备份 → 看 fleet-backup 容器日志"
  fi
fi

declare -A LABEL=(
  [site]="站点访问"
  [auth]="后端接口"
  [cert]="HTTPS 证书"
  [disk]="磁盘空间"
  [backup]="每日备份"
)

fails=0
for k in "${CHECKS[@]}"; do [ "${RESULT[$k]}" = "ok" ] || fails=$((fails+1)); done

# ── --check：只打印，用于部署验证 ─────────────────────────────────────────
if [ "$MODE" = "check" ]; then
  for k in "${CHECKS[@]}"; do
    printf '%-8s %-4s %s\n' "$k" "${RESULT[$k]}" "${DET[$k]}"
  done
  printf 'webhook  %s\n' "$([ -n "$WEBHOOK" ] && echo "已配置（${#WEBHOOK} 字符）" || echo "缺失")"
  exit 0
fi

# ── 组装新状态 ────────────────────────────────────────────────────────────
NEW="$DIR/.state.new"
: > "$NEW"
for k in "${CHECKS[@]}"; do printf '%s=%s|%s\n' "$k" "${RESULT[$k]}" "${DET[$k]}" >> "$NEW"; done

build_msg() {
  local title="$1" body=""
  for k in "${CHECKS[@]}"; do
    if [ "${RESULT[$k]}" = "ok" ]; then
      body="$body
> ✅ ${LABEL[$k]}：${DET[$k]}"
    else
      body="$body
> 🔴 ${LABEL[$k]}：${DET[$k]}"
    fi
  done
  printf '## %s\n> %s\n%s\n\n[打开系统](https://%s:%s/)' \
    "$title" "$(date '+%Y-%m-%d %H:%M')" "$body" "$HOST" "$PORT"
}

push() {
  local content="$1" payload resp
  if [ -z "$WEBHOOK" ]; then
    log "[跳过推送] 未配置 WEBHOOK_URL"
    return 1
  fi
  payload="$(printf '{"msgtype":"markdown","markdown":{"content":"%s"}}' \
    "$(printf '%s' "$content" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | awk '{printf "%s\\n", $0}')")"
  resp="$($CURL -sS -m 15 -X POST -H 'Content-Type: application/json' \
          -d "$payload" "$WEBHOOK" 2>&1)"
  case "$resp" in
    *'"errcode":0'*) log "推送成功" ;;
    *) log "[警告] 推送失败：$resp" ;;
  esac
}

# ── 决定推不推 ────────────────────────────────────────────────────────────
if [ "$MODE" = "daily" ]; then
  if [ "$fails" -eq 0 ]; then
    push "$(build_msg "📋 车队管理系统 · 每日巡检（全部正常）")"
  else
    push "$(build_msg "🔴 车队管理系统 · 每日巡检（${fails} 项异常）")"
  fi
  log "日报已发送（异常 ${fails} 项）"
  mv -f "$NEW" "$STATE"
  exit 0
fi

# watch 模式：逐项比对，只推变化的
CHANGED=""
if [ -f "$STATE" ]; then
  while IFS='|' read -r kv _detail; do
    k="${kv%%=*}"; v="${kv#*=}"
    [ -z "$k" ] && continue
    if [ "${RESULT[$k]:-unknown}" != "$v" ]; then
      CHANGED="$CHANGED $k"
    fi
  done < "$STATE"
else
  # 首次运行没有基线：全好就静默建基线，有异常才报
  [ "$fails" -gt 0 ] && CHANGED=" $(echo "${CHECKS[@]}")"
fi

if [ -n "$CHANGED" ]; then
  if [ "$fails" -eq 0 ]; then
    push "$(build_msg "✅ 车队管理系统已恢复正常")"
    log "状态恢复，已推送（变化项：${CHANGED}）"
  else
    push "$(build_msg "🔴 车队管理系统告警（${fails} 项异常）")"
    log "告警已推送（变化项：${CHANGED}）"
  fi
else
  log "无变化（异常 ${fails} 项）"
fi

mv -f "$NEW" "$STATE"
