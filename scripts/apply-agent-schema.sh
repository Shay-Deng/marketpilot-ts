#!/usr/bin/env bash
# 把 agent-adapter 的库表和账号（java/base-env/mysql-init/90-agent-adapter.sql）应用到已经在跑的 MySQL。
# 新建的数据卷会由 docker-entrypoint-initdb.d 自动执行；老数据卷（本机生产编排、线上）新增表或账号时用这个脚本补。
# 语句全部是 IF NOT EXISTS / GRANT，可以重复执行。root 口令从环境文件读，不打印。
# 用法：scripts/apply-agent-schema.sh [环境文件，默认 .env.prod-local] [MySQL 容器名，默认 marketpilot-mysql-1]
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE="${1:-.env.prod-local}"
CONTAINER="${2:-marketpilot-mysql-1}"
PW=""
if [[ -f "$ENV_FILE" ]]; then
  PW="$(grep -E '^BASE_MYSQL_ROOT_PASSWORD=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
fi
PW="${PW:-123456}"
docker exec -i -e MYSQL_PWD="$PW" "$CONTAINER" mysql -uroot < java/base-env/mysql-init/90-agent-adapter.sql
echo "agent-adapter 库表和账号已应用到 $CONTAINER"
