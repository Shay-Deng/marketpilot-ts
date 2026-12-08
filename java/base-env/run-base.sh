#!/usr/bin/env bash
# 启动大营销底座应用，指向 java/base-env 起的中间件（底座仓库零改动）
# 底座 main 没把命令行参数传给 Spring，所以用 JVM 系统属性覆盖它 application-dev.yml 里写死的地址
# 用法：BIG_MARKET_HOME=~/Downloads/business-base/big-market java/base-env/run-base.sh
#   先在底座仓库里 mvn -q package -DskipTests 打出 big-market-app/target/big-market-app.jar（需要 JDK 17+）
# 底座的应用日志写在当前目录的 ./data/log/log_info.log；agent-adapter 的 BASE_LOG_PATH 指向它（F2 / F4 和 S3/S4 的真实决策要用）
# 生产编排（docker-compose.base.yml）里同一个脚本跑在容器里，各中间件地址用下面的 BASE_*_ADDR 覆盖
set -euo pipefail
HOST="${BASE_ENV_HOST:-127.0.0.1}"
if [[ -n "${BIG_MARKET_JAR:-}" ]]; then
  JAR="$BIG_MARKET_JAR"
else
  JAR="${BIG_MARKET_HOME:?请设置 BIG_MARKET_HOME 为底座仓库路径}/big-market-app/target/big-market-app.jar"
fi
MYSQL="${BASE_MYSQL_ADDR:-$HOST:13306}"
REDIS_HOST="${BASE_REDIS_HOST:-$HOST}"
REDIS_PORT="${BASE_REDIS_PORT:-16380}"
RABBIT="${BASE_RABBITMQ_ADDR:-$HOST}"
ES="${BASE_ES_ADDR:-$HOST:9200}"
STUB="${BASE_STUB_URL:-http://$HOST:8091}"
XXL="${BASE_XXL_URL:-http://$HOST:9090/xxl-job-admin}"
# 底座原版的分布式组件（java/base-env/docker-compose.yml 都有）：Zookeeper 管 DCC 动态开关，Nacos 是 Dubbo 注册中心
ZK="${BASE_ZK_ADDR:-$HOST:2181}"
NACOS="${BASE_NACOS_ADDR:-$HOST:8848}"
# xxl-job 执行器的注册地址；不设就由底座自动取本机 IP
XXL_EXEC_ADDR="${BASE_XXL_EXECUTOR_ADDR:-}"
DBPW="${BASE_MYSQL_ROOT_PASSWORD:-123456}"
Q='useUnicode=true&characterEncoding=utf8&autoReconnect=true&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true'
exec java --add-opens java.base/java.lang=ALL-UNNAMED --add-opens java.base/java.util=ALL-UNNAMED --add-opens java.base/java.math=ALL-UNNAMED \
  ${BASE_JAVA_OPTS:-} \
  "-Dspring.rabbitmq.addresses=$RABBIT" \
  "-Dspring.rabbitmq.password=${BASE_RABBITMQ_PASSWORD:-admin}" \
  "-Dspring.elasticsearch.datasource.url=jdbc:es://http://$ES" \
  "-Dmini-db-router.jdbc.datasource.db00.url=jdbc:mysql://$MYSQL/big_market?$Q" \
  "-Dmini-db-router.jdbc.datasource.db01.url=jdbc:mysql://$MYSQL/big_market_01?$Q" \
  "-Dmini-db-router.jdbc.datasource.db02.url=jdbc:mysql://$MYSQL/big_market_02?$Q" \
  "-Dmini-db-router.jdbc.datasource.db00.password=$DBPW" \
  "-Dmini-db-router.jdbc.datasource.db01.password=$DBPW" \
  "-Dmini-db-router.jdbc.datasource.db02.password=$DBPW" \
  "-Dredis.sdk.config.host=$REDIS_HOST" "-Dredis.sdk.config.port=$REDIS_PORT" \
  -Dzookeeper.sdk.config.enable=true "-Dzookeeper.sdk.config.connect-string=$ZK" \
  "-Ddubbo.registry.address=nacos://$NACOS" \
  "-Dxxl.job.admin.addresses=$XXL" "-Dxxl.job.executor.address=$XXL_EXEC_ADDR" \
  "-Dgateway.config.apiHost=$STUB" \
  -jar "$JAR"
