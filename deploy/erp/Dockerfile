# syntax=docker/dockerfile:1
# 大营销运营后台（big-market-erp，Ant Design Pro）的部署镜像
# 源码来自底座侧仓库（BIG_MARKET_ERP_HOME，经 additional_contexts 传入），不进本仓库，也不修改那个仓库里的文件。
# 唯一的构建期改动：源码把后端写死成 http://127.0.0.1:8098（访客浏览器里指向访客自己的电脑），
# 这里换成同源的相对地址，由 Caddy 把 /api/v1/raffle/erp/* 转给底座应用（2026-12-06 用户同意的做法，见 docs/progress.md）

# 构建阶段跑在构建机自己的平台上（产物是静态文件，和平台无关）：在本机构建 amd64 镜像时不用模拟执行，
# 也不用在 2C8G 的服务器上跑前端构建（内存不够）
FROM --platform=$BUILDPLATFORM node:20-slim AS build
ENV CI=1
RUN npm install -g pnpm@8.15.9 && npm cache clean --force
WORKDIR /erp
# 只拷构建需要的文件，不带本地 node_modules / .git
COPY --from=erp package.json pnpm-lock.yaml tsconfig.json jsconfig.json ./
COPY --from=erp config ./config
COPY --from=erp src ./src
COPY --from=erp public ./public
COPY --from=erp types ./types
COPY --from=erp mock ./mock
# 不跑 husky 这类 git 钩子脚本（没有 .git）；umi 的 setup 单独跑
RUN --mount=type=cache,id=erp-pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --ignore-scripts
RUN grep -q "'http://127.0.0.1:8098'" src/services/api.ts \
 && sed -i "s#'http://127.0.0.1:8098'#''#" src/services/api.ts \
 && ! grep -q "127.0.0.1:8098" src/services/api.ts
RUN npx max setup && npx max build

FROM caddy:2-alpine
COPY --from=build /erp/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
