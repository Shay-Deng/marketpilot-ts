#!/usr/bin/env bash
# 第 2 阶段每个里程碑都要跑的回归（plan-phase2.md §2）：保证新东西没有把 RCA、抽奖页弄坏
# 用法：
#   scripts/regress.sh quick          只跑本地检查：lint、typecheck、单测、Java 测试、RCA 评测门禁
#   scripts/regress.sh full           quick + 本机生产编排上的验收（租约接管、真实底座 F1–F7、风控中台 R1–R5、流水线、知识检索、舆情、风控研判、抽奖页、Copilot）
#   REBUILD=1 scripts/regress.sh full 先用当前代码重建本机生产编排，再验收
# full 需要本机生产编排在跑（http://127-0-0-1.sslip.io:8080），环境文件默认 .env.prod-local（已被 git 忽略）
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:-quick}"
ENV_FILE="${MP_ENV_FILE:-.env.prod-local}"
COMPOSE=(docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml -f docker-compose.base.yml -f docker-compose.stream.yml)

step() { echo; echo "━━ $*"; }

step "lint / typecheck / 单测"
pnpm lint
pnpm typecheck
pnpm test

step "Java agent-adapter 测试"
(cd java/agent-adapter && mvn -q test)

step "RCA 评测门禁（Mock 模型，16 个用例）"
pnpm eval:quick

step "Copilot 评测门禁（Mock 模型，12 个用例）"
pnpm eval:copilot

step "知识检索评测门禁（fixture，Mock 向量 / 精排）：Recall@5 ≥ 0.9、答疑忠实率 ≥ 0.8"
pnpm eval:kb

step "舆情评测门禁（突发回放）：召回 ≥ 95%、p95 延迟 ≤ 5 分钟、干扰零误报"
pnpm eval:opinion

step "风控研判评测门禁（Mock 模型，R1–R5 × 7 seed + 对抗用例）：准确率 ≥ 85%、名单精确率 ≥ 95%、R2/R5 误伤 ≤ 1%"
pnpm eval:risk

[ "$MODE" = "full" ] || { echo; echo "quick 回归全部通过"; exit 0; }

# 员工码从环境文件里取第一个，不打印
APP_ENV="$(grep '^APP_ENV_FILE=' "$ENV_FILE" | cut -d= -f2-)"
STAFF="$(grep '^STAFF_CODES=' "${APP_ENV:-$ENV_FILE}" | cut -d= -f2- | cut -d, -f1)"
[ -n "$STAFF" ] || { echo "❌ 环境文件里没有 STAFF_CODES"; exit 1; }
SHOW_HOST="$(grep '^SHOWCASE_HOST=' "$ENV_FILE" | cut -d= -f2-)"
SHOW_PORT="$(grep '^SHOWCASE_PORT=' "$ENV_FILE" | cut -d= -f2-)"
# 登录 cookie 绑定在站点域名上（COOKIE_DOMAIN），必须用同一个域名访问，不能用 127.0.0.1
BASE="${MP_BASE:-http://${SHOW_HOST}${SHOW_PORT}}"

if [ "${REBUILD:-0}" = 1 ]; then
  step "用当前代码重建本机生产编排"
  # 逐个构建，避免同时构建把内存吃满
  # stream 和 gateway / worker 共用 marketpilot-app 镜像，不用单独构建
  for s in gateway web agent-adapter; do "${COMPOSE[@]}" build "$s"; done
  "${COMPOSE[@]}" up -d
  until curl -sf "$BASE/healthz/ready" >/dev/null; do sleep 3; done
fi

step "生产验收：就绪、401、租约接管、SSE"
scripts/accept-prod.sh "$BASE" "$STAFF"

step "真实底座 F1–F7（真实模型）"
node scripts/accept-real-base.mjs "$BASE/api" "$STAFF"

step "风控中台 mock 与行为剧本 R1–R5：按 seq 增量拉变更、撤销和过期也是变更"
node scripts/accept-risk-platform.mjs "$BASE/api" "$STAFF"

step "实时指标流水线：抽一次 10 秒内进 Redis、回放对拍、杀消费者不丢"
node scripts/accept-stream.mjs "$BASE" "$STAFF"

step "知识检索（真实数据 + 百炼向量 / 精排）：Recall@5 ≥ 0.9、规则答疑引用条款且忠实"
# 直接用 tsx：pnpm 会回显整条命令行，员工码会出现在输出里
npx tsx packages/eval/src/kb-cli.ts live "$BASE/api" "$STAFF"
node scripts/accept-knowledge.mjs "$BASE/api" "$STAFF"

step "舆情快路径（剧本按真实时间发，约 5 分钟）"
node scripts/accept-opinion.mjs "$BASE/api" "$STAFF"

step "风控研判（真实模型）：R1 研判 → 审批 → 黑名单生效 → F6 共存 → 撤销；R3 会签"
node scripts/accept-risk.mjs "$BASE/api" "$STAFF"

step "抽奖页冒烟"
node scripts/raffle-smoke.mjs "$BASE" "$STAFF"

step "活动配置 Copilot（真实模型）：反问 → 审批 → 新建并装配 → 回读 → 拒改概率 → 补库存；新活动能抽"
COPILOT_OUT="$(node scripts/accept-copilot.mjs "$BASE/api" "$STAFF")" || { echo "$COPILOT_OUT"; exit 1; }
echo "$COPILOT_OUT"
NEW_ACT="$(echo "$COPILOT_OUT" | sed -n 's/^新建的活动：\([0-9]*\).*/\1/p')"
[ -n "$NEW_ACT" ] && node scripts/raffle-smoke.mjs "$BASE" "$STAFF" "$NEW_ACT"

echo; echo "full 回归全部通过"
