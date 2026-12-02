# MarketPilot

接在"大营销"抽奖平台上的 TypeScript Agent 服务。当前上线的是 **抽奖链路根因排查 Agent（RCA）**：输入一条客服工单（"用户说抽中了没到账"），Agent 沿抽奖链路 8 个阶段取证，给出根因、证据链、置信度和处置建议。

核心原则：**模型只负责提议和推理；计数、阈值、置信度、校验、权限全部由代码完成；结论必须引用证据库里的证据，引用校验不过不允许下"找到根因"的结论。**

设计依据：[docs/design.md](docs/design.md) · 实施计划：[docs/plan.md](docs/plan.md) · 进度与偏离记录：[docs/progress.md](docs/progress.md)

## 架构

```
浏览器 ──HTTPS──▶ Caddy ──/api──▶ gateway (Fastify)
                   │                 │  POST /runs（幂等键）→ agent_run 表 + Redis Stream
                   │                 │  GET  /runs/:id/events（SSE，Last-Event-ID 续传）◀── Postgres LISTEN/NOTIFY
                   └─ 静态前端        ▼
                              Redis Stream mp:runs（消费组 workers）
                                     │
                     ┌───────────────┴───────────────┐
                  worker #1                      worker #2      租约 30s / 每 10s 续租 / fence 防僵尸写入
                     │  LangGraph 图：extract → gatherBaseline → locateBreak → hypothesize ⇄ collect → report → validate
                     │  每次工具调用走 8 步生命周期：参数校验 → 权限 → 顺序 → 预算与循环 → 审批 → 执行 → 结果处理 → 记录
                     ▼
              Postgres 16 + pgvector：checkpoint、run、事件、证据库、审计、模型账本、评测报告
                     │
              读端口 MarketingReadPort ◀── adapter-fake（仿真底座，故障注入器生成数据）
                                        ◀── adapter-big-market ──REST──▶ java/agent-adapter（Spring Boot）
                                                                          │ 只读账号读底座分库分表、Redis、RabbitMQ、ES
                                                                          │ 跟踪底座日志还原每次抽奖的责任链 / 规则树决策
                                                                          │ 命令网关：验审批票据 + 健康门禁 + 幂等表，执行补发
                                                                          ▼
                                                                   大营销底座（原版，零改动）
```

| 包 | 职责 |
|---|---|
| `apps/gateway` | 鉴权（邀请码）、限流、提交 run、SSE、演示注入、评测结果 |
| `apps/worker` | 队列消费、租约与 fence、执行 LangGraph 图、reaper、OTel trace、模型账本 |
| `apps/web` | 演示页（Vite + React） |
| `packages/contracts` | 读端口 / 命令端口、事件、报告等 zod schema |
| `packages/harness` | 工具注册表与 8 步生命周期、权限、预算、循环检测、熔断、证据库、上下文压缩、模型网关 |
| `packages/operators` | 纯函数算子：链路本体、时间线、不变量断点、置信度 |
| `packages/agents/rca` | RCA 图（只依赖 contracts / harness / operators，ESLint 卡住） |
| `packages/adapter-fake` · `tools/simulator` | 仿真底座与 F1–F8 故障注入器 |
| `packages/adapter-big-market` | 真实底座的读端口 / 命令端口（调 agent-adapter）、审批票据签发 |
| `packages/eval` | 评测 runner、P0 规则、指标与上线门禁 |
| `java/agent-adapter` | 底座侧新增的独立服务：只读查询、决策日志索引、命令网关、故障注入（F1 / F2 / F4 / F6） |
| `java/base-env` | 底座的中间件编排（MySQL、Redis、RabbitMQ、ES、canal）和启动脚本，只引用底座仓库自带的配置 |

## 本地开发

需要 Node 22、pnpm、Docker。

```bash
pnpm install
```

```bash
docker compose -f docker-compose.dev.yml up -d
```

```bash
pnpm dev
```

打开 http://localhost:5173 。没有配置模型 key 时自动用 Mock 模型（按场景出剧本）；要用真实模型，把 `.env.example` 复制成 `.env` 并填 `MODEL_BASE_URL / MODEL_NAME / MODEL_API_KEY`（OpenAI 兼容接口）。

常用命令：

```bash
pnpm lint && pnpm typecheck && pnpm test
```

```bash
pnpm eval:quick
```

```bash
pnpm test:int
```

`pnpm eval:quick` 用 Mock 模型跑 16 个用例并检查上线门禁；`pnpm eval:full --n 5` 用真实模型；`pnpm test:int` 是需要 dev compose 的集成测试（worker 接管、SSE 续传、trace）。

## 部署上线

### 两种部署

| | 只有仿真底座 | 加上真实大营销底座 |
|---|---|---|
| 编排文件 | `docker-compose.prod.yml` | 再叠加 `docker-compose.base.yml` |
| 服务器 | 2 核 4G、40G 磁盘 | **4 核 8G、60G 磁盘** |
| 能演示 | F1–F8 仿真场景、评测页 | 另外加上真实底座上的 F1 / F2 / F4 / F6 注入与排查、审批后的真实补发 |

系统用 Ubuntu 22.04/24.04，只开放 80 / 443。真实底座的中间件（MySQL、Redis、RabbitMQ、ES、canal）只在内部网络上，不映射任何端口。资源大致是：Postgres 1G、Redis 256M、gateway 300M、worker 2×400M、Caddy 50M；底座部分 ES 1G、MySQL 600M、RabbitMQ 300M、canal 两个共 1G、底座应用 800M、agent-adapter 400M。模型走外部 API，不占本机算力。

### 步骤

1. 域名解析：添加一条 A 记录，把 `demo.你的域名` 指向服务器公网 IP。服务器在中国大陆时，域名要先 ICP 备案才能用 80 / 443；不想备案就用香港或海外地域。
2. 装 Docker：

   ```bash
   curl -fsSL https://get.docker.com | sh
   ```

3. 拉代码：

   ```bash
   git clone https://github.com/Shay-Deng/marketpilot-ts.git && cd marketpilot-ts
   ```

4. 配置环境变量：

   ```bash
   cp .env.example .env
   ```

   必填：
   - `POSTGRES_PASSWORD`：只用字母和数字，例如 `openssl rand -hex 16` 的输出
   - `SESSION_SECRET`：`openssl rand -hex 32` 的输出
   - `INVITE_CODES`：例如 `mp-demo-1,mp-demo-2`
   - `SITE_ADDRESS`：你的域名
   - `COOKIE_SECURE=1`

   建议填：
   - 模型三项：`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`（备用模型加 `FALLBACK_` 前缀）
   - `DAILY_MODEL_BUDGET_USD`（例如 `3`），以及模型单价 `MODEL_PRICE_*`

5. 启动（只有仿真底座）：

   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   ```

   要加上真实底座，先把底座仓库放到服务器上并打出 jar（需要 JDK 17+ 和 Maven），在 `.env` 里加 `BIG_MARKET_HOME`、`AGENT_ADAPTER_TOKEN`、`AGENT_TICKET_SECRET`（都用 `openssl rand -hex 32`），然后：

   ```bash
   (cd "$BIG_MARKET_HOME" && mvn -q package -DskipTests)
   ```

   ```bash
   docker compose -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build
   ```

   第一次启动时 MySQL 要执行底座的建表脚本、ES 要起来、底座应用要连上所有中间件，大约 2 分钟。底座数据只在第一次建卷时初始化，之后重启保留。

6. 验证：

   ```bash
   curl https://demo.你的域名/healthz/ready
   ```

   期望返回 `{"ok":true,"eventHub":true}`。浏览器打开域名，输入邀请码进入。用了真实底座时，页面顶部的底座状态应显示已连接、决策日志在增长。

升级：`git pull` 后再执行第 5 步（同样的命令）。worker 收到 SIGTERM 会停在当前节点、让出租约、把 run 放回队列，由另一个副本从 checkpoint 接着跑，所以发布期间正在跑的排查不会丢。

### 上线验收

在部署机上执行（要用 `docker exec` 查库和发信号）：

```bash
scripts/accept-prod.sh https://demo.你的域名 mp-demo-1
```

它依次检查：就绪 200、没有邀请码 401、邀请码登录、提交一次 F1 排查并在运行中对持有租约的 worker 发 SIGTERM，确认另一个 worker 接手、fence 增大、没有工具被重复执行、SSE 事件序号连续、最后收到 `run.completed`。

用了真实底座时，再跑一遍真实底座的验收（每个场景注入 → 排查 → 核对断点阶段和根因代码，最后还原注入）：

```bash
node scripts/accept-real-base.mjs https://demo.你的域名/api mp-demo-1
```

| 检查 | 命令 | 期望 |
|---|---|---|
| 就绪 | `curl https://<域名>/healthz/ready` | 200 |
| 邀请码 | `curl -i https://<域名>/api/demo/scenarios` | 401 |
| 预算 | `.env` 设 `DAILY_MODEL_BUDGET_USD=0` 后再执行第 5 步的命令，页面上提交排查 | 提示"今日演示额度已用完" |
| worker 接手 | `scripts/accept-prod.sh` | 全部 ✅ |

## 3 分钟演示脚本

1. **（30 秒）讲问题**：抽奖一次要经过账户、订单、策略、库存、中奖、发奖、入账 8 个阶段；"中了没到账"排查靠人翻日志。这个 Agent 把排查经验变成"链路本体 + 不变量"，模型只做推理，证据和结论由代码校验。
2. **（60 秒）跑 F1**：在"排查演示"页选 **F1**，点"在仿真底座里注入"（生成 200 个仿真用户的数据，其中一个用户的发奖任务卡住），再点"开始排查"。左边实时出现：隔离抽取（工单原文不进后续节点，防提示注入）→ 8 个阶段并发取证 → 代码定位第一个断点 → 模型提出假设并选取证点 → 报告。
3. **（45 秒）看报告**：结论"找到根因 · S7"，置信度由代码按证据等级算出。点开引用的 L3 / L4 证据：同时段同阶段的聚合（说明不是个例）、断点前的配置变更。处置建议标着"需审批"，第一阶段只读、不会执行。
4. **（30 秒）看"不是故障"**：换 **F3**（次数用尽），结论是"不是故障"，并给出可以直接回复用户的解释。勾选"干扰版"再跑一次，同时注入的无关异常不影响结论。
5. **（可选，60 秒）真实底座**：切到"真实底座（大营销）"，选 **F2**（把 Redis 里某个奖品的库存改成 0，数据库里还有货），注入后开始排查：结论落在 S5 库存不一致，证据里有阶段聚合和 Redis 被改的变更记录。再跑 **F1**（发奖消息丢失），报告里的"补发"处置点"审批"→ 试执行通过 → 批准，Java 命令网关验票、过健康门禁后真的补发，回读到账；再点一次批准，幂等表挡住重复执行。
6. **（15 秒）评测页**：F1–F8 × 普通 / 干扰版 16 个用例的准确率、误报率、幻觉率、步数 P95；门禁不达标时 CI 失败。

可以补充的追问点：断开网络再恢复，SSE 带 `Last-Event-ID` 续传不丢事件；同一次排查的所有 span 共用一个 traceId；kill 一个 worker，另一个从 checkpoint 接着跑，工具不会重复执行。
