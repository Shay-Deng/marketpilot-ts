#!/usr/bin/env bash
# 站外巡检（GitHub Actions 定时跑，也能本机手动跑）：
#   1. /healthz/deep：数据库、Redis、worker、底座、模型密钥
#   2. 用户真实路径：邀请码登录 → 经 Caddy 调底座的抽奖接口（查奖品列表），code 必须是 0000
# 用法：SITE_URL=https://example.com [INVITE_CODE=…] scripts/uptime-check.sh
# 任一项失败退出码 1；连续失败才算失败（中途重试一次），避免网络抖一下就报警
set -euo pipefail

SITE_URL="${SITE_URL:?需要 SITE_URL，例如 https://marketpilotai.top}"
SITE_URL="${SITE_URL%/}"
HOST="${SITE_URL#*://}"
SCHEME="${SITE_URL%%://*}"
ACTIVITY_ID="${ACTIVITY_ID:-100301}"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

# 服务器节省停机时，关机脚本把主域名切到了 GitHub Pages 备用页（deploy/dns）：这是预期状态，不报警
if getent ahostsv4 "${HOST%%/*}" 2>/dev/null | awk '{print $1}' | grep -qE '^185\.199\.(108|109|110|111)\.153$'; then
  echo "域名指向 GitHub Pages 备用页（服务器停机中），跳过巡检"
  exit 0
fi

retry() {
  "$@" && return 0
  echo "  第一次失败，30 秒后重试"
  sleep 30
  "$@"
}

check_deep() {
  local body code
  body="$(curl -sS --max-time 30 -w '\n%{http_code}' "$SITE_URL/healthz/deep")" || { echo "  连不上站点"; return 1; }
  code="${body##*$'\n'}"
  body="${body%$'\n'*}"
  echo "  HTTP $code $body"
  [ "$code" = "200" ]
}

check_raffle() {
  local login r
  login="$(curl -sS --max-time 20 -c "$JAR" -H 'content-type: application/json' \
    --data "$(jq -cn --arg c "$INVITE_CODE" '{code:$c}')" "$SITE_URL/api/auth/login")" || { echo "  登录请求失败"; return 1; }
  [ "$(jq -r '.ok // false' <<<"$login")" = "true" ] || { echo "  登录失败"; return 1; }
  r="$(curl -sS --max-time 20 -b "$JAR" -H 'content-type: application/json' \
    --data "{\"userId\":\"uptime_probe\",\"activityId\":$ACTIVITY_ID}" \
    "$SCHEME://raffle.$HOST/api/v1/raffle/strategy/query_raffle_award_list")" || { echo "  抽奖接口请求失败"; return 1; }
  echo "  code=$(jq -r '.code // "?"' <<<"$r") 奖品数=$(jq -r '.data | length? // 0' <<<"$r")"
  [ "$(jq -r '.code // ""' <<<"$r")" = "0000" ]
}

fail=0
echo "== 深度健康检查"
retry check_deep || fail=1
if [ -n "${INVITE_CODE:-}" ]; then
  echo "== 抽奖页真实路径"
  retry check_raffle || fail=1
else
  echo "== 没给 INVITE_CODE，跳过抽奖页检查"
fi
exit "$fail"
