# MarketPilot

接在"大营销"抽奖平台上的 TypeScript Agent 服务。当前上线的是 **抽奖链路根因排查 Agent（RCA）**：输入一条客服工单（"用户说抽中了没到账"），Agent 沿抽奖链路 8 个阶段取证，给出根因、证据链、置信度和处置建议。

核心原则：**模型只负责提议和推理；计数、阈值、置信度、校验、权限全部由代码完成；结论必须引用证据库里的证据，引用校验不过不允许下"找到根因"的结论。**

设计依据：[docs/design.md](docs/design.md) · 实施计划：[docs/plan.md](docs/plan.md) · 进度与偏离记录：[docs/progress.md](docs/progress.md)

## 演示指南（给面试官，约 5 分钟）

> 线上地址：`https://8-217-231-203.sslip.io`（域名 `marketpilotai.top` 审核中）。邀请码向我要。
> 底座是真实运行的「大营销」抽奖系统（Java / DDD），Agent 只读它的数据。唯一的写操作是"补发奖品"，要员工审批后经过 Java 命令网关执行。

两种身份，两个入口：

| 身份 | 用哪个码 | 能看到什么 |
|---|---|---|
| 抽奖用户 | 普通邀请码 | 只有抽奖页（`raffle.` 子站点）：抽奖、对结果提反馈、看客服答复 |
| 客服 / 运营 | 员工码 | Agent 排查台（主站）：排查过程、证据、审批补发；还有顶栏的「运营后台」「底座监控」 |

### 第一步：以用户身份抽奖并提反馈（1 分钟）

1. 用**普通邀请码**登录，点「去底座抽奖页 →」。
   - 页面会自动分配一个访客账号，并发一笔体验积分（50～100）。
   - 用积分兑换抽奖次数，在大转盘或九宫格上抽几次。两个调的是同一个抽奖接口，停在哪一格由底座的结果决定。
   - 抽奖页右上角的「项目说明」（`raffle.<主机>/about.html`）有抽奖业务流、策略域横向扩展的压测报告和 Agent 的排查方式，主站顶栏也有入口。
2. 在任意一条抽奖记录上点「对结果有疑问？」，提交反馈。
   - 这条反馈会带上是哪一次抽奖，Agent 只查这一次。
3. 大约 10 秒后，「我的反馈」里出现答复。
   - 正常的抽奖会答复"已核对你这次抽奖的全过程，抽奖和发奖都正常完成……"。
   - 售罄、黑名单、风险名单这类内部原因不会告诉用户，答复和正常抽奖是同一句。只有次数锁会多说一句"继续抽奖就有机会解锁"。
   - 用户只看得到这句答复：看不到阶段、故障码、证据，也看不到 Agent 本身。

### 第二步：以员工身份看排查过程（1 分钟）

1. 用**员工码**登录主站，打开「历史」。
2. 刚才那条反馈的来源标着「用户反馈」，点开后能看到：
   - **用户原话**：用户写了什么、针对的是几点那一次抽奖、最后回了用户什么。
   - 报告里的「客服口径」写的是内部真实原因（例如"奖品售罄走了兜底"），只给员工看，和回给用户的答复是分开的。
   - **排查过程**：抽取工单（隔离节点，原文不进入后续节点，防提示注入）→ 8 个阶段并发取证 → 代码按链路不变量定位断点 → 模型提假设、选取证点 → 出报告。
   - **排查报告**：结论、置信度、引用的证据。点任意一条证据，能看到它对应的原始记录。

### 第三步：注入真实故障（2～3 分钟）

在「排查演示」页选一个场景，点「注入」：Agent 在大营销上真实地充值、抽奖、制造故障，大约 10～30 秒。然后点「开始排查」。

| 场景 | 在底座上做了什么 | Agent 应该得出 |
|---|---|---|
| **F1** 发奖消息丢失 | 给发奖队列下发拒收策略，消息丢了，任务表却记成已发送 | 找到根因 · S7，并给出补发审批卡 |
| **F2** Redis 库存被改成 0 | 随机积分的 Redis 库存 SET 0，数据库里还有货 | 找到根因 · S5 库存不一致 |
| F3 次数锁走兜底 | 不改底座，挑一个被"抽满 N 次才解锁"拦下的用户 | 不是故障，并给出客服口径（内部原因） |
| F4 规则树接错 | 给规则树加一条"扣库存成功 → 兜底"的连线 | 找到根因 · S4 |
| F5 活动未装配就开放 | 删掉 Redis 里的奖品库存 key，再开放抽奖 | 找到根因 · S5 未装配 |
| F6 黑名单接管 | 把用户加进黑名单再抽奖 | 不是故障 |
| F7 风控封号 | 模拟外部风控把账号列入高风险名单 | 不是故障 |

推荐顺序：**F1 → F3 → F2**。

- **F1** 最完整。报告里的补发审批卡：
  1. 打开时自动试执行：命令网关检查发奖消费者是否在线、近 5 分钟发奖成功率，不落库。
  2. 点「批准并执行」：Java 命令网关验票后真的补发，并回读核对已到账。
  3. 再批准一次：被幂等表拦下（ALREADY_DONE）。
- **F3** 看 Agent 能分清"预期结果"和"故障"，不会乱报。
- **F2** 看证据链：同时段同阶段的聚合（说明不是个例），加上断点前的 Redis 手工修改记录。

每次注入前，系统都会自动还原上一次的改动，并把演练抽掉的奖品库存补满（演练的背景用户是真实抽奖）。点「显示标准答案」可以对照期望的结论。

### 值得一问的地方

- **模型能决定什么，不能决定什么**
  - 计数、阈值、置信度、处置建议全部由代码算。
  - 报告必须引用证据库里的 `evidence_id`，引用不过校验就不允许下"找到根因"。
  - 数字和证据原文对不上，会被打回重写。
  - 置信度只看引用证据的最高等级：L4 变更关联为高，L3 同时段聚合为中，只有原始记录为低。所以一次正常抽奖的"不是故障"会显示"置信度 低"：这表示没有更强的旁证，不代表结论可疑。
- **工具调用的 8 步生命周期**：参数校验 → 权限 → 顺序检查 → 预算与循环检测 → 审批 → 执行 → 结果处理 → 记录。出错作为结果返回，不会抛到图外。
- **可靠性**
  - kill 一个 worker，另一个会从 Postgres checkpoint 接着跑：有租约和 fence，工具不会重复执行。
  - SSE 断线重连时带 `Last-Event-ID`，续传不丢事件。
- **评测**：「评测结果」页有 F1–F8 × 普通 / 干扰版共 16 个用例，统计准确率、误报率、幻觉率、步数 P95，不达标时 CI 失败。
- **监控**：「底座监控」（Grafana）看大营销本身的接口 QPS、耗时、RabbitMQ、JVM、连接池。「运营统计」页看抽奖订单的分布。
- **成本**：每日模型预算用完后，提交排查会收到友好提示，不会继续花钱。

### 已知边界

- **Agent 在底座种子数据里查出的真实缺陷**：大营销的 `big_market.sql` 里，`tree_lock_3` 的次数锁"放行"连到了兜底节点。抽满 3 次、已解锁的用户抽中奖品 105，也会被直接送去兜底。
  - 用户对这种抽奖提反馈，Agent 会给出 S4 规则树错配，证据是断点 + 静态检查。
  - 没有相关变更，所以置信度为"中"：说明是配置本来就错，不是最近改坏的。
  - 这个缺陷故意不修，留作演示。
- **OpenAI 类奖品的到账**：这类奖品（会员卡、模型额度）由大营销调外部接口发放，发完不回写到账状态。Agent 只能以发奖任务表为准，这类奖品的消费端失败在只读数据里看不出来。F1 只注入积分类奖品。
- **ES 30 天试用**：运营后台的订单页依赖 ES 的 SQL 查询，用的是 30 天试用许可证。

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
| 能演示 | F1–F8 仿真场景、评测页 | 另外加上真实底座上的 F1–F7 注入与排查、审批后的真实补发 |

系统用 Ubuntu 22.04/24.04，只开放 80 / 443。真实底座的中间件（MySQL、Redis、RabbitMQ、ES、canal）只在内部网络上，不映射任何端口。资源大致是：Postgres 1G、Redis 256M、gateway 300M、worker 2×400M、Caddy 50M；底座部分 ES 1G、MySQL 600M、RabbitMQ 300M、canal 两个各 768M 封顶（镜像默认堆 2～3G，编排里用 `JAVA_OPTS` 压到 512M）、底座应用 800M、agent-adapter 400M。模型走外部 API，不占本机算力。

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
