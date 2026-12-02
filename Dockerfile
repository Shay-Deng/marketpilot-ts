# syntax=docker/dockerfile:1
# 多阶段构建（plan.md M8）：
#   app —— gateway 和 worker 共用一个镜像，运行时用 tsx 直接跑 TS（compose 里用 command 区分）
#   web —— Caddy 镜像，内置前端静态文件和 Caddyfile

FROM node:22-slim AS base
ENV CI=1
RUN npm install -g pnpm@12.25.1 && npm cache clean --force
WORKDIR /app

# 先只按 lockfile 下载依赖，源码改动不会让这一层失效
FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile

FROM build AS web-build
RUN pnpm --filter @marketpilot/web build

FROM caddy:2 AS web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=web-build /app/apps/web/dist /srv

FROM build AS app
ENV NODE_ENV=production
USER node
# 默认启动 gateway；worker 在 compose 里覆盖 command
CMD ["node", "--import", "tsx", "apps/gateway/src/main.ts"]
