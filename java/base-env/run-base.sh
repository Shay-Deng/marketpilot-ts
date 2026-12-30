#!/usr/bin/env bash
# 启动大营销底座应用，指向 java/base-env 起的中间件（底座仓库零改动）
# 底座 main 没把命令行参数传给 Spring，所以用 JVM 系统属性覆盖它 application-dev.yml 里写死的地址
# 用法：BIG_MARKET_HOME=~/Downloads/business-base/big-market java/base-env/run-base.sh
#   先在底座仓库里 mvn -q package -DskipTests 打出 big-market-app/target/big-market-app.jar（需要 JDK 17+）
# 底座的应用日志写在当前目录的 ./data/log/log_info.log；agent-adapter 的 BASE_LOG_PATH 指向它（F2 / F4 和 S3/S4 的真实决策要用）
# 生产编排（docker-compose.base.yml）里同一个脚本跑在容器里，各中间件地址用下面的 BASE_*_ADDR 覆盖
# 启动器用 Spring Boot 的 PropertiesLauncher 代替 java -jar（JarLauncher）：它支持 loader.path，能把插件 jar 加进底座的类路径；
# 主类仍从底座 jar 的 MANIFEST（Start-Class）读，底座 jar 本身不动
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
# Nacos 一身两职：Dubbo 注册中心 + DCC 动态开关的配置中心
# 底座原版的 DCC 存在 Zookeeper；这里关掉它（zookeeper.sdk.config.enable=false，也是底座 prod 配置的默认值），
# 由插件 jar（java/base-env/dcc-nacos-plugin）在底座进程里接管 @DCCValue 字段，开关存到 Nacos。底座代码不改。
NACOS="${BASE_NACOS_ADDR:-$HOST:8848}"
DCC_GROUP="${BASE_DCC_GROUP:-BIG_MARKET_DCC}"
# 插件 jar：容器里由镜像放好（Dockerfile 设 BASE_DCC_PLUGIN）；本机跑时先在插件目录 mvn package
PLUGIN="${BASE_DCC_PLUGIN:-$(cd "$(dirname "$0")" && pwd)/dcc-nacos-plugin/target/base-dcc-nacos.jar}"
if [[ ! -f "$PLUGIN" ]]; then
  echo "找不到 DCC 插件 $PLUGIN：先在 java/base-env/dcc-nacos-plugin 里 mvn -q package -DskipTests" >&2
  exit 1
fi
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
  -Dzookeeper.sdk.config.enable=false \
  -Dmarketpilot.dcc.nacos.enabled=true "-Dmarketpilot.dcc.nacos.server-addr=$NACOS" "-Dmarketpilot.dcc.nacos.group=$DCC_GROUP" \
  "-Ddubbo.registry.address=nacos://$NACOS" \
  "-Dxxl.job.admin.addresses=$XXL" "-Dxxl.job.executor.address=$XXL_EXEC_ADDR" \
  "-Dgateway.config.apiHost=$STUB" \
  "-Dloader.path=$PLUGIN" -cp "$JAR" org.springframework.boot.loader.PropertiesLauncher
