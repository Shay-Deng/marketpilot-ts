#!/bin/sh
# 建底座的两个 ES 索引（Canal 把分库分表的订单同步到这里，底座运营后台和 agent-adapter 都查它们）。
# 底座文档 docs/dev-ops/curl 里的建索引脚本是手工步骤，地址写死成作者本机的 IP；
# 这里原样用底座的映射，只把地址换成 elasticsearch:9200。索引已存在就跳过，可以反复执行。
# 没有索引时 canal-adapter 第一次同步就报 index_not_found，然后卡在同一批数据上无限重试，之后什么都同步不过去
set -e
ES=http://elasticsearch:9200
for idx in big_market.user_raffle_order big_market.raffle_activity_order; do
  if curl -fs -o /dev/null "$ES/$idx"; then
    echo "索引 $idx 已存在"
    continue
  fi
  sed -E "s#https?://[0-9.]+:9200#$ES#" "/curl/curl_$idx.sh" | sh
  echo
  curl -fs -o /dev/null "$ES/$idx"
  echo "已建索引 $idx"
done
