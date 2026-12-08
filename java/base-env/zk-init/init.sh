#!/bin/bash
# 一次性任务：底座启动前预置 DCC 开关节点（/big-market-dcc/config/*），值都是 close。
# 原因：底座 DCCValueBeanFactory 第一次建节点时没写数据，Curator 会把客户端 IP 当默认数据写进去；
# 底座第二次启动读到的开关值就是一个 IP，限流开关（open / close 以外的值都算开）因此被打开，
# 每个用户每秒只能抽 1 次、超了拉黑 24 小时。底座代码不改，在部署里把节点值预置好：
#   节点不存在 → 建成 close；值不是 open / close → 改回 close；已经是 open / close 的保持不动（人工拨过的开关不覆盖）
set -euo pipefail
ZK="${ZK_ADDR:-zookeeper:2181}"
BASE="${DCC_BASE:-/big-market-dcc/config}"
# zkCli 会把连接提示、Watcher 事件和退出日志也打到标准输出，只留命令本身的结果
zk() { zkCli.sh -server "$ZK" "$@" 2>/dev/null | grep -vE '^(Connecting|WATCHER|WatchedEvent|[0-9]{4}-[0-9]{2}-[0-9]{2} |$)' || true; }

zk create "$(dirname "$BASE")" "" >/dev/null
zk create "$BASE" "" >/dev/null
for key in degradeSwitch rateLimiterSwitch; do
  path="$BASE/$key"
  value="$(zk get "$path" | tail -1)"
  if [ "$value" = "open" ] || [ "$value" = "close" ]; then
    echo "$key：保持 $value"
  else
    # 节点不存在（get 的报错走标准错误，这里拿到空值）或值不对：先建、再设，两步都幂等
    zk create "$path" close >/dev/null
    zk set "$path" close >/dev/null
    echo "$key：原来是「${value:-不存在}」，设为 close"
  fi
done
