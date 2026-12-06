#!/usr/bin/env bash
# 把底座分库分表里已有的订单全量导入 ES（canal-adapter 自带的 ETL 接口，按底座的 es7 映射逐张表导）。
# 什么时候用：ES 索引是后建的，或者 canal 位点丢了，之前的订单没同步过去。重复执行只是覆盖同 id 的文档。
# 用法（仓库根目录）：scripts/base-es-backfill.sh [compose 项目名，默认 marketpilot]
set -euo pipefail
PROJECT=${1:-marketpilot}
ADAPTER=$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=canal-adapter" --format '{{.Names}}' | head -1)
[ -n "$ADAPTER" ] || { echo "没找到 $PROJECT 的 canal-adapter 容器" >&2; exit 1; }
NET=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$ADAPTER" | awk '{print $1}')
for f in $(docker exec "$ADAPTER" ls /opt/canal-adapter/conf/es7); do
  printf '%s ' "$f"
  docker run --rm --network "$NET" curlimages/curl:8.11.1 -s -X POST "http://canal-adapter:8081/etl/es7/$f"
  echo
done
