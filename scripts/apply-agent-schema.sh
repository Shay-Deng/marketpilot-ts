#!/usr/bin/env bash
# 把 agent-adapter 的库表和账号（java/base-env/mysql-init/90-agent-adapter.sql）应用到已经在跑的 MySQL。
# 新建的数据卷会由 docker-entrypoint-initdb.d 自动执行；老数据卷（本机生产编排、线上）新增表或账号时用这个脚本补。
# 语句全部是 IF NOT EXISTS / GRANT，可以重复执行。
# 初始化脚本建受限账号 agent_cfg 时用的是本机默认密码；环境文件里配了 BASE_MYSQL_CONFIG_PASSWORD 时，
# 这里接着把它改成配置的值（线上必须配）。口令都从环境文件读，经环境变量和标准输入交给 mysql，不打印、不出现在命令行参数里。
# 用法：scripts/apply-agent-schema.sh [环境文件，默认 .env.prod-local] [MySQL 容器名，默认 marketpilot-mysql-1]
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE="${1:-.env.prod-local}"
CONTAINER="${2:-marketpilot-mysql-1}"

# 读环境文件里某个键的值（取最后一次出现的），没有就是空串
env_value() {
  [[ -f "$ENV_FILE" ]] || return 0
  grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true
}

PW="$(env_value BASE_MYSQL_ROOT_PASSWORD)"
PW="${PW:-123456}"
MYSQL_PWD="$PW" docker exec -i -e MYSQL_PWD "$CONTAINER" mysql -uroot < java/base-env/mysql-init/90-agent-adapter.sql
echo "agent-adapter 库表和账号已应用到 $CONTAINER"

CFG_PW="$(env_value BASE_MYSQL_CONFIG_PASSWORD)"
if [[ -z "$CFG_PW" ]]; then
  echo "环境文件没有 BASE_MYSQL_CONFIG_PASSWORD：agent_cfg 保持本机默认密码（线上不能这样用）"
  exit 0
fi
# SQL 字符串里的反斜杠和单引号要转义（用 sed：macOS 自带的 bash 3.2 做 ${//} 替换时会把替换串里的反斜杠原样留下）
CFG_SQL="$(printf '%s' "$CFG_PW" | sed -e 's/\\/\\\\/g' -e "s/'/''/g")"
printf "ALTER USER 'agent_cfg'@'%%' IDENTIFIED BY '%s';\n" "$CFG_SQL" | MYSQL_PWD="$PW" docker exec -i -e MYSQL_PWD "$CONTAINER" mysql -uroot
# 用新密码登录一次，确认改成功
if printf 'SELECT 1;\n' | MYSQL_PWD="$CFG_PW" docker exec -i -e MYSQL_PWD "$CONTAINER" mysql -uagent_cfg -N >/dev/null 2>&1; then
  echo "agent_cfg 已改成 BASE_MYSQL_CONFIG_PASSWORD 的值，新密码登录正常"
else
  echo "agent_cfg 用新密码登录失败" >&2
  exit 1
fi
