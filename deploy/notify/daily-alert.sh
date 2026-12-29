#!/usr/bin/env bash
#
# 车队到期提醒 → 企业微信机器人
#
# 为什么需要它：系统里的到期提醒只存在于仪表盘卡片，**必须有人主动打开才看得到**。
# 保单断了、驾驶证过期了，往往过了很久才被发现。这个脚本每天把
# 「30 天内到期的保险与驾驶证」推到群里，把「要记得去看」变成「它自己会来说」。
#
# 依赖：
#   - 同机的 fleet-db 容器（脚本进容器跑 psql，用 postgres 超级用户，因此不受 RLS 限制，
#     看到的是**全部账号**的数据 —— 这正是提醒脚本想要的视角）
#   - 一个企业微信群机器人 webhook（配置见同目录 notify.env）
#   - curl 与 awk（Debian 自带）
#
# 用法：
#   sudo bash daily-alert.sh            # 正常跑：有到期项才推送；没有就静默退出
#   sudo bash daily-alert.sh --dry-run  # 只打印将要推送的内容，不发送
#   sudo bash daily-alert.sh --force    # 即使没有到期项也发一条（用于验证 webhook 通不通）
#
# 退出码：0 正常 / 1 配置或依赖有问题 / 2 推送失败
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$HERE/notify.env"

DRY_RUN=0
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --force) FORCE=1 ;;
    *) echo "未知参数：$arg" >&2; exit 1 ;;
  esac
done

# ---------------------------------------------------------------- 配置
# 默认值写在这里，notify.env 里只覆盖需要变的那几项
WARN_DAYS=30
DB_CONTAINER=fleet-db
DB_NAME=fleet
DB_USER=postgres
WEBHOOK_URL=""

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi

if [ "$DRY_RUN" -eq 0 ] && [ -z "$WEBHOOK_URL" ]; then
  echo "未配置 WEBHOOK_URL：请编辑 $ENV_FILE 填入企业微信机器人地址。" >&2
  exit 1
fi

# 要 docker exec 进数据库容器。root 直接可以；如果当前用户本来就能用 docker
# （在 docker 组里），也不必强求 root。
if [ "$(id -u)" -ne 0 ] && ! docker ps >/dev/null 2>&1; then
  echo "需要 root 权限（要 docker exec 进数据库容器）：请用 sudo bash $0" >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "缺少 curl，无法推送。请先 apt install curl。" >&2
  exit 1
fi

# ---------------------------------------------------------------- 取数
# 一次查完两类到期项，直接拼成 `类型|名称|明细|到期日|剩余天数` 的行，
# 让 bash 侧只负责排版，不做逻辑判断（逻辑写在 SQL 里更好核对）。
read -r -d '' SQL <<SQL_END
SELECT '保险' AS t,
       COALESCE(v.plate_no, '未指定车辆') AS name,
       p.kind AS detail,
       p.expiry_date::text AS due,
       (p.expiry_date - CURRENT_DATE) AS days
  FROM insurance_policies p
  LEFT JOIN vehicles v ON v.id = p.vehicle_id
 WHERE p.expiry_date <= CURRENT_DATE + ${WARN_DAYS}
UNION ALL
SELECT '驾驶证',
       d.name,
       d.license_type,
       d.license_expiry::text,
       (d.license_expiry - CURRENT_DATE)
  FROM drivers d
 WHERE d.license_expiry <= CURRENT_DATE + ${WARN_DAYS}
 ORDER BY days
SQL_END

ROWS="$(docker exec "$DB_CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -tA -F'|' -c "$SQL")"
DB_STATUS=$?

if [ "$DB_STATUS" -ne 0 ]; then
  echo "查询失败：fleet-db 容器是否在运行？" >&2
  exit 1
fi

TODAY="$(date +%Y-%m-%d)"

# ---------------------------------------------------------------- 排版
# 企业微信 markdown 支持 > 引用、** 加粗、颜色标记（font color="..."）
build_message() {
  local policy_lines="" driver_lines="" policy_count=0 driver_count=0
  local expired=0

  # 用 herestring 而不是管道：管道会让 while 跑在子 shell 里，
  # 循环里累加的计数出了循环就没了（这类错很隐蔽，计数器恒为 0 却不报错）。
  while IFS='|' read -r type name detail due days; do
    [ -z "${type:-}" ] && continue
    [ -z "${days:-}" ] && continue

    local tag
    if [ "$days" -lt 0 ]; then
      tag="**已过期 $(( -days )) 天**"
      expired=$(( expired + 1 ))
    elif [ "$days" -eq 0 ]; then
      tag="**今天到期**"
    else
      tag="剩 ${days} 天"
    fi

    local line="> ${name} · ${detail} · ${due}（${tag}）"
    if [ "$type" = "保险" ]; then
      policy_lines="${policy_lines}${line}"$'\n'
      policy_count=$(( policy_count + 1 ))
    else
      driver_lines="${driver_lines}${line}"$'\n'
      driver_count=$(( driver_count + 1 ))
    fi
  done <<< "$ROWS"

  local msg="**车队到期提醒**（${TODAY}）"$'\n'
  msg="${msg}> ${WARN_DAYS} 天内到期或已过期：保险 ${policy_count} 张、驾驶证 ${driver_count} 本"$'\n'

  if [ "$expired" -gt 0 ]; then
    msg="${msg}> <font color=\"warning\">其中 ${expired} 项已经过期，请尽快处理</font>"$'\n'
  fi

  if [ "$policy_count" -gt 0 ]; then
    msg="${msg}"$'\n'"**保险**"$'\n'"${policy_lines}"
  fi
  if [ "$driver_count" -gt 0 ]; then
    msg="${msg}"$'\n'"**驾驶证**"$'\n'"${driver_lines}"
  fi

  printf '%s' "$msg"
}

MESSAGE="$(build_message)"
COUNT_TOTAL="$(printf '%s' "$ROWS" | grep -c '|' || true)"

if [ "$COUNT_TOTAL" -eq 0 ]; then
  if [ "$FORCE" -eq 0 ]; then
    echo "[$(date '+%F %T')] ${WARN_DAYS} 天内没有到期项，不推送。"
    exit 0
  fi
  MESSAGE="**车队到期提醒**（${TODAY}）"$'\n'"> 测试消息：${WARN_DAYS} 天内没有到期项，通道正常。"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "----- 将推送以下内容（未发送） -----"
  printf '%s\n' "$MESSAGE"
  echo "------------------------------------"
  exit 0
fi

# ---------------------------------------------------------------- 推送
# 手工拼 JSON：不依赖 jq（NAS 上不一定有），所以转义必须自己来。
# awk 的 gsub 替换串里 `\\` 表示一个反斜杠，`\\\\` 表示两个 —— 这里要产出
# JSON 里的 \\，也就是两个字符，所以写 "\\\\"。
json_string() {
  awk 'BEGIN{ORS=""} {
    gsub(/\\/, "\\\\"); gsub(/"/, "\\\"");
    gsub(/\t/, "\\t"); gsub(/\r/, "");
    if (NR > 1) printf "\\n";
    printf "%s", $0
  }'
}

PAYLOAD="$(printf '{"msgtype":"markdown","markdown":{"content":"%s"}}' "$(printf '%s' "$MESSAGE" | json_string)")"

RESPONSE="$(curl -sS -m 15 -X POST -H 'Content-Type: application/json' -d "$PAYLOAD" "$WEBHOOK_URL" 2>&1)"
CURL_STATUS=$?

if [ "$CURL_STATUS" -ne 0 ]; then
  echo "[$(date '+%F %T')] 推送失败（curl 退出码 $CURL_STATUS）：$RESPONSE" >&2
  exit 2
fi

# 企业微信成功返回 {"errcode":0,"errmsg":"ok"}
case "$RESPONSE" in
  *'"errcode":0'*)
    echo "[$(date '+%F %T')] 已推送 ${COUNT_TOTAL} 项到期提醒。"
    ;;
  *)
    echo "[$(date '+%F %T')] 推送被拒绝：$RESPONSE" >&2
    exit 2
    ;;
esac
