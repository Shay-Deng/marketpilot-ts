#!/usr/bin/env bash
# 启动大营销底座应用，指向 java/base-env 起的中间件（底座仓库零改动）
# 底座 main 没把命令行参数传给 Spring，所以用 JVM 系统属性覆盖它 application-dev.yml 里写死的地址
# 用法：BIG_MARKET_HOME=~/Downloads/business-base/big-market java/base-env/run-base.sh
#   先在底座仓库里 mvn -q package -DskipTests 打出 big-market-app/target/big-market-app.jar（需要 JDK 17+）
# 底座的应用日志写在当前目录的 ./data/log/log_info.log；agent-adapter 的 BASE_LOG_PATH 指向它（F2 / F4 和 S3/S4 的真实决策要用）
set -euo pipefail
HOME_DIR="${BIG_MARKET_HOME:?请设置 BIG_MARKET_HOME 为底座仓库路径}"
JAR="${BIG_MARKET_JAR:-$HOME_DIR/big-market-app/target/big-market-app.jar}"
HOST="${BASE_ENV_HOST:-127.0.0.1}"
Q='useUnicode=true&characterEncoding=utf8&autoReconnect=true&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true'
exec java --add-opens java.base/java.lang=ALL-UNNAMED --add-opens java.base/java.util=ALL-UNNAMED --add-opens java.base/java.math=ALL-UNNAMED \
  "-Dspring.rabbitmq.addresses=$HOST" \
  "-Dspring.elasticsearch.datasource.url=jdbc:es://http://$HOST:9200" \
  "-Dmini-db-router.jdbc.datasource.db00.url=jdbc:mysql://$HOST:13306/big_market?$Q" \
  "-Dmini-db-router.jdbc.datasource.db01.url=jdbc:mysql://$HOST:13306/big_market_01?$Q" \
  "-Dmini-db-router.jdbc.datasource.db02.url=jdbc:mysql://$HOST:13306/big_market_02?$Q" \
  "-Dredis.sdk.config.host=$HOST" -Dredis.sdk.config.port=16380 \
  -Ddubbo.registry.address=N/A \
  "-Dxxl.job.admin.addresses=http://$HOST:9090/xxl-job-admin" \
  "-Dgateway.config.apiHost=http://$HOST:8091" \
  -jar "$JAR"
