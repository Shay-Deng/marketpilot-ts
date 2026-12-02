# 大营销底座应用镜像（plan.md M8）：只装 JRE + 启动脚本，jar 在构建时从底座仓库的产物目录拿
# 底座源码和 jar 都不进 MarketPilot 仓库：docker-compose.base.yml 用 additional_contexts 把
# ${BIG_MARKET_HOME}/big-market-app/target 作为名为 bigmarket 的构建上下文传进来
FROM eclipse-temurin:17-jre
ENV TZ=Asia/Shanghai
WORKDIR /app
COPY --from=bigmarket big-market-app.jar /app/big-market-app.jar
COPY run-base.sh /app/run-base.sh
# 日志写在 /app/data/log，编排里挂成卷，agent-adapter 只读挂同一个卷
RUN mkdir -p /app/data/log && chmod +x /app/run-base.sh
ENV BIG_MARKET_JAR=/app/big-market-app.jar
EXPOSE 8098
ENTRYPOINT ["/app/run-base.sh"]
