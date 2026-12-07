#!/usr/bin/env bash
# 生产部署验收（plan.md M8）：就绪、邀请码 401、跑一次 F1，并在运行中对持有租约的 worker 发 SIGTERM，确认被另一个 worker 接手
# 用法：scripts/accept-prod.sh <站点地址> <员工码>（配了 STAFF_CODES 时要用员工码；排查接口是员工权限）
#   例：scripts/accept-prod.sh https://demo.example.com mp-demo-1
# 需要在部署机上运行（要 docker exec 查库和发信号）；compose 项目名为 marketpilot
set -euo pipefail

BASE="${1:?站点地址，例如 https://demo.example.com}"
CODE="${2:?员工码}"
PG="marketpilot-postgres-1"
JAR="$(mktemp)"
SSE="$(mktemp)"
trap 'rm -f "$JAR" "$SSE"' EXIT

sql() { docker exec -i -e PGUSER="${POSTGRES_USER:-mp}" "$PG" psql -tAc "$1"; }
json() { node -pe "JSON.parse(require('fs').readFileSync(0,'utf8'))$1"; }
ok() { echo "✅ $*"; }
fail() { echo "❌ $*"; exit 1; }

# 租约接管至少要两个 worker 在跑。docker kill 算"手动停止"，restart: unless-stopped 不会把上一次验收杀掉的 worker 拉起来，
# 所以先把停着的 worker 都启动（2026-12-07 连跑两次 full 回归时，第二次只剩一个 worker，被杀后没人接手）
for n in $(docker ps -a --filter name=marketpilot-worker --filter status=exited --format '{{.Names}}'); do docker start "$n" >/dev/null; done
[ "$(docker ps -q --filter name=marketpilot-worker | wc -l | tr -d ' ')" -ge 2 ] || fail "租约接管需要至少两个 worker 在跑"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/healthz/ready")
[ "$code" = 200 ] && ok "就绪检查 200" || fail "就绪检查返回 $code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/demo/scenarios")
[ "$code" = 401 ] && ok "没有邀请码返回 401" || fail "没有邀请码返回 $code（INVITE_CODES 没配？）"

code=$(curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"code\":\"$CODE\"}" "$BASE/api/auth/login")
[ "$code" = 200 ] && ok "邀请码登录" || fail "登录返回 $code"

inj=$(curl -s -b "$JAR" -H 'content-type: application/json' -d '{"scenario":"F1"}' "$BASE/api/demo/inject")
ds=$(echo "$inj" | json .datasetId)
ticket=$(echo "$inj" | json .ticketText)
body=$(node -e 'console.log(JSON.stringify({agent:"rca",idempotencyKey:"accept-"+Date.now(),input:{ticketText:process.argv[1]},datasetId:process.argv[2]}))' "$ticket" "$ds")
resp=$(curl -s -b "$JAR" -H 'content-type: application/json' -d "$body" "$BASE/api/runs")
run=$(echo "$resp" | json .runId 2>/dev/null) || fail "提交失败：$resp"
ok "提交 run $run"

curl -sN -b "$JAR" "$BASE/api/runs/$run/events" > "$SSE" &
sse_pid=$!

# 等到 run 被某个 worker 领走并跑了几步
owner=""
for _ in $(seq 1 60); do
  row=$(sql "select coalesce(lease_owner,''), status, (select count(*) from run_event e where e.run_id=r.run_id) from agent_run r where run_id='$run'")
  IFS='|' read -r owner status events <<<"$row"
  [ "$status" = RUNNING ] && [ "${events:-0}" -ge 6 ] && break
  [ "$status" = DONE ] && fail "run 在发 SIGTERM 之前就跑完了：把 MOCK_MODEL_DELAY_MS 调大（例如 1500）再试"
  sleep 0.5
done
[ -n "$owner" ] || fail "run 没有被 worker 领走"
fence_before=$(sql "select fence from agent_run where run_id='$run'")

victim=""
for id in $(docker ps -q --filter name=marketpilot-worker); do
  h=$(docker inspect -f '{{.Config.Hostname}}' "$id")
  [[ "$owner" == *"$h"* ]] && victim=$(docker inspect -f '{{.Name}}' "$id" | tr -d /)
done
[ -n "$victim" ] || fail "找不到持有租约的容器（owner=$owner）"
docker kill -s SIGTERM "$victim" >/dev/null
# 验收结束（含失败退出）时把被杀的 worker 拉起来，恢复成两个 worker
trap 'rm -f "$JAR" "$SSE"; docker start "$victim" >/dev/null 2>&1 || true' EXIT
ok "对 $victim 发 SIGTERM（租约持有者 $owner，fence=$fence_before）"

for _ in $(seq 1 90); do
  status=$(sql "select status from agent_run where run_id='$run'")
  [ "$status" = DONE ] || [ "$status" = FAILED ] && break
  sleep 1
done
IFS='|' read -r fence_after status verdict <<<"$(sql "select fence, status, report->>'verdict' from agent_run where run_id='$run'")"
[ "$status" = DONE ] || fail "run 最终状态 $status"
# 结束时 lease_owner 会被清空；从其他 worker 的日志里找接手者
taker=""
for id in $(docker ps -q --filter name=marketpilot-worker); do
  n=$(docker inspect -f '{{.Name}}' "$id" | tr -d /)
  # 不用 grep -q：它找到就退出，日志大时 docker logs 收到 SIGPIPE，pipefail 下整条管道算失败
  [ "$n" != "$victim" ] && docker logs "$id" 2>&1 | grep -F "$run" >/dev/null && taker="$n"
done
[ "$fence_after" -gt "$fence_before" ] && [ -n "$taker" ] && ok "被 $taker 接手，fence $fence_before → $fence_after，结论 $verdict" || fail "没有被其他 worker 接手（taker=$taker，fence $fence_before → $fence_after）"

dup=$(sql "select count(*) from tool_invocation where run_id='$run' and executions>1")
[ "$dup" = 0 ] && ok "没有工具被重复执行" || fail "$dup 个工具调用被执行了不止一次"

sleep 1
kill "$sse_pid" 2>/dev/null || true
grep -o '"seq":[0-9]*' "$SSE" | cut -d: -f2 | awk 'NR>1 && $1!=p+1 {bad=1} {p=$1} END {exit bad}' && ok "SSE 事件序号连续（$(grep -c '^data:' "$SSE") 条）" || fail "SSE 事件序号不连续"
grep -q '"type":"run.completed"' "$SSE" && ok "SSE 收到 run.completed" || fail "SSE 没有收到 run.completed"

echo "全部通过。被 SIGTERM 的 worker（$victim）退出时会重新启动"
