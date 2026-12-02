# agent-adapter 镜像（plan.md M8）：Maven 构建 → 只带 JRE 的运行镜像
# 构建上下文是 java/agent-adapter
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml .
# 先只拉依赖，pom 不变时这一层走缓存
RUN --mount=type=cache,target=/root/.m2 mvn -q -B dependency:go-offline
COPY src ./src
RUN --mount=type=cache,target=/root/.m2 mvn -q -B package -DskipTests

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /src/target/agent-adapter.jar /app/agent-adapter.jar
# 用非 root 用户跑；底座日志目录以只读方式挂进来
RUN useradd --system --uid 10001 adapter
USER adapter
EXPOSE 8099
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8099/actuator/health/readiness >/dev/null 2>&1 || exit 1
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=70", "-jar", "/app/agent-adapter.jar"]
