# MarketPilot

接在"大营销"抽奖平台上的 TypeScript Agent 服务，线上有四块能力：

| 能力 | 做什么 | 模型的角色 |
|---|---|---|
| **抽奖链路根因排查 Agent（RCA）** | 输入一条客服工单（"用户说抽中了没到账"），沿抽奖链路 8 个阶段取证，给出根因、证据链、置信度和处置建议 | 提假设、选取证点、写报告；结论必须引用证据 |
| **工单分诊与归并** | 用户反馈先分诊成 4 类；同一个故障很多人投诉时归并成一个 incident，每组只跑一次代表排查，其余人由代码逐人核对、按人补发 | 只做一次隔离抽取，分诊、计数、突发、分组、核对全是代码 |
| **活动配置 Copilot** | 一句话描述活动需求，方案经确定性校验、成本模拟、网关试执行，人工批准后写进底座 | 把需求翻成方案、缺信息时反问；校验和成本由代码算 |
| **知识检索与规则答疑** | 活动规则、配置字典、故障码、底座代码摘要、结案报告入库；"规则看不懂"的反馈按条款答复并注明出处 | 只依据检索到的条款作答，过忠实度校验 |

核心原则：**模型只负责提议和推理；计数、阈值、置信度、校验、权限全部由代码完成；结论必须引用证据库里的证据，引用校验不过不允许下"找到根因"的结论；所有写底座的动作都要人工审批，经 Java 命令网关验票、查幂等表后执行。**

设计依据：[docs/design.md](docs/design.md) · 实施计划：[docs/plan.md](docs/plan.md)、[docs/plan-phase2.md](docs/plan-phase2.md) · 进度与偏离记录：[docs/progress.md](docs/progress.md)

## 演示指南（给面试官，基础 5 分钟，全看约 12 分钟）

> 线上地址：`https://marketpilotai.top`。邀请码向我要。
> 底座是真实运行的「大营销」抽奖系统（Java / DDD），Agent 只读它的数据。写操作只有两类：补发奖品、Copilot 新建活动 / 补库存，都要员工审批后经过 Java 命令网关执行。

时间不够时只看第一～三步；第四～六步是工单归并、Copilot 和知识检索。

两种身份，两个入口：

| 身份 | 用哪个码 | 能看到什么 |
|---|---|---|
| 抽奖用户 | 普通邀请码 | 只有抽奖页（`raffle.` 子站点）：抽奖、对结果提反馈、看客服答复 |
| 客服 / 运营 | 员工码 | Agent 排查台（主站）：排查演示、工单、活动配置、知识库、历史、评测；还有顶栏的「运营后台」「底座监控」 |

### 第一步：以用户身份抽奖并提反馈（1 分钟）

1. 用**普通邀请码**登录，点「去底座抽奖页 →」。
   - 页面会自动分配一个访客账号，并发一笔体验积分（50～100）。
   - 用积分兑换抽奖次数，在大转盘或九宫格上抽几次。两个调的是同一个抽奖接口，停在哪一格由底座的结果决定。
   - 抽奖页右上角的「项目说明」（`raffle.<主机>/about.html`）有抽奖业务流、策略域横向扩展的压测报告和 Agent 的排查方式，主站顶栏也有入口。
2. 在任意一条抽奖记录上点「对结果有疑问？」，提交反馈。
   - 这条反馈会带上是哪一次抽奖，Agent 只查这一次。
   - 反馈先变成一张工单、进入口分诊：「结果不对」「系统报错」交给排查 Agent；「规则看不懂」按活动规则答疑；无关的直接回一句固定答复。
3. 大约 10 秒后，「我的反馈」里出现答复。
   - 正常的抽奖会答复"已核对你这次抽奖的全过程，抽奖和发奖都正常完成……"。
   - 售罄、黑名单、风险名单这类内部原因不会告诉用户，答复和正常抽奖是同一句。只有次数锁会多说一句"继续抽奖就有机会解锁"。
   - 用户只看得到这句答复：看不到阶段、故障码、证据，也看不到 Agent 本身。
4. 再提一条，类型选「规则看不懂」，例如"大奖要抽几次才能抽中？"。
   - 答复按活动规则条款作答，并注明依据的是第几条（例如"根据活动规则第4条 奖品解锁"）。
   - 只引用对用户公开的活动规则，配置字典、代码摘要这些员工可见的资料不会出现在答复里。

### 第二步：以员工身份看排查过程（1 分钟）

1. 用**员工码**登录主站，打开「历史」。
2. 刚才那条反馈的来源标着「用户反馈」，点开后能看到：
   - **用户原话**：用户写了什么、针对的是几点那一次抽奖、最后回了用户什么，还有入口分诊打的标签。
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

### 第四步：工单归并——同一个故障 60 人投诉（3 分钟）

员工身份打开「工单」页。

1. 点「工单生成器 × 12」：按 4 类模板生成 12 张工单，其中有 2 张提示注入样本。
   - 每张工单显示分诊标签和三路信号；注入样本会打上可疑标记，只影响标签，不会产生任何写动作。
2. 点「突发演示：F1 卡住 60 人」：在真实底座上注入发奖故障，卡住 60 个用户，再由他们按自己的真实抽奖记录提交工单。注入约 1～2 分钟。
3. 工单交完后约 1.5 分钟，incident 打上 🔥 突发标记。
   - 突发由代码判断：每分钟按用户去重计数；数据不足 60 分钟时只看绝对人数（≥ 50 人）。
4. 展开 incident：
   - **分组**：按底座记录把人分到 `S7 | 发奖任务超时 | AWARD_TASK_STUCK` 这样的分组键。每组只起**一次**代表排查（RCA），组结论是"补发"。
   - **逐人核对**：前 200 人立即核对，之后的人进后台队列限速核对，每人都对照自己的底座记录，不靠组结论推。
   - **补发卡**：按人生成，每张 ≤ 50 人。批准后经命令网关逐人补发，逐人记录成败。
5. 被补发的用户在抽奖页看到"已为你补发，请到账户里查收"，看不到阶段和故障码。

线上实测（2026-12-07）：60 人卡住，交完 1.5 分钟告警，代表排查 1 次，一张卡 50/50 补发成功。

### 第五步：活动配置 Copilot（2 分钟）

打开「活动配置」页，上方有 4 个示例，点一下就会填进输入框：

| 示例 | 预期 |
|---|---|
| 新建活动（"做一个周末积分抽奖，预算 3 万元，预计 5000 人……"） | 生成方案 → 校验 → 模拟最坏成本（不超预算）→ 网关试执行 → 审批卡。批准后底座新建活动并装配，回读查找表和预期一致 |
| 缺信息（"下周搞个抽奖……"） | 先反问预算、预计人数；回答之前不能批准 |
| 补库存（"活动 900001 奖品 104 补库存 50 份"） | 走同一条审批链 |
| 改运行中概率（"把活动 100301 的大奖概率调高一点"） | 被拒：运行中的活动只允许补库存、延长结束时间、增删黑名单成员，其余配置冻结 |

可以看的点：
- 审批卡上的票据号：批准时 gateway 签票据，命令网关验票后才执行；重复批准返回 409，只执行一次。
- 写底座用的是只给配置表 `SELECT / INSERT / UPDATE` 权限的受限 MySQL 账号，没有改底座的代码和表结构。

### 第六步：知识库（1 分钟）

打开「知识库」页：
- 上面是各知识源的段落数：活动规则、配置字典、故障码、底座代码摘要、结案报告。
- 下面可以检索，例如"发奖任务一直是 create 状态"，看三路召回（关键词、向量、元数据精确匹配）经 RRF 融合、再精排后的结果。
- 活动规则按版本存，检索时按事件发生的时间选版本：活动开始之前的时刻查不到这场活动的规则。
- 员工在 RCA 报告上点「确认结案」后，报告进知识库，之后的排查可以检索到。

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
- **为什么工单归并不用模型逐个看**：60 人投诉同一个故障，逐个跑 RCA 要 60 次模型调用，结论还可能不一致。这里模型只在入口做一次隔离抽取（原文不进入后续节点），分组、计数、突发、核对都由代码按底座记录完成，每组只跑一次代表排查。分组的代表由 Postgres 条件更新抢占，多个 worker 同时处理也只起一次。
- **Copilot 怎么防止写坏底座**：
  - 模型只出方案。方案要过 7 条确定性校验（纯函数）：结构、概率精度（会不会被底座的查找表截断）、最坏成本不超预算、规则树（每条路径有去向、不成环）、引用完整性、装配可行性、运行中活动的变更分级。不过时，报错里带着代码算好的上限，让模型照着改。
  - 网关先试执行（不落库），再出审批卡；批准后才签票据。
  - 版本号用"这个活动当前全部配置行的内容哈希"，配置在审批期间被改过就拒绝执行。
- **知识检索**：三路召回 + RRF 融合 + 精排；向量接口超时只走关键词，不拖慢排查。可见性分两级：只有活动规则是公开的，可以出现在给用户的答复里；其余资料只有员工能查到。
- **评测**：
  - 「评测结果」页有 F1–F8 × 普通 / 干扰版共 16 个用例，统计准确率、误报率、幻觉率、步数 P95，不达标时 CI 失败。
  - 另外几套评测也在 CI 里：工单分诊（去向准确率 100%）、归并（分组、补发覆盖 100%，误补 0）、Copilot（12 条用例，收敛率、结局 100%）、知识检索（Recall@5 = 1.0，答疑忠实率 1.00）。
- **监控**：「底座监控」（Grafana）看大营销本身的接口 QPS、耗时、RabbitMQ、JVM、连接池。「运营统计」页看抽奖订单的分布。
- **成本**：每日模型预算用完后，提交排查会收到友好提示，不会继续花钱。

### 已知边界

- **Agent 在底座种子数据里查出的真实缺陷**：大营销的 `big_market.sql` 里，`tree_lock_3` 的次数锁"放行"连到了兜底节点。抽满 3 次、已解锁的用户抽中奖品 105，也会被直接送去兜底。
  - 用户对这种抽奖提反馈，Agent 会给出 S4 规则树错配，证据是断点 + 静态检查。
  - 没有相关变更，所以置信度为"中"：说明是配置本来就错，不是最近改坏的。
  - 这个缺陷故意不修，留作演示。
- **OpenAI 类奖品的到账**：这类奖品（会员卡、模型额度）由大营销调外部接口发放，发完不回写到账状态。Agent 只能以发奖任务表为准，这类奖品的消费端失败在只读数据里看不出来。F1 只注入积分类奖品。
- **ES 30 天试用**：运营后台的订单页依赖 ES 的 SQL 查询，用的是 30 天试用许可证。
- **运行中活动的冻结只在我们这边**：底座的装配接口不会拒绝重写概率表，要拒绝就得改底座代码。所以冻结做在命令网关的白名单里，另有每分钟的配置哈希比对，发现漂移会标出来。
- **代码摘要离线入库**：底座源码不放在线上服务器。代码摘要在本机生成，再导入线上私有库，只有员工能查到。底座代码变了要重新导一次。
- **生成内容审核**：给用户的答复目前只做了引用和忠实度校验，没有接敏感词表和审核模型。

## 架构

```
浏览器 ──HTTPS──▶ Caddy ──/api──▶ gateway (Fastify)
                   │                 │  POST /runs（幂等键）→ agent_run 表 + Redis Stream
                   │                 │  POST /raffle/feedback、/tickets → ticket 表（按用户 + 内容 + 分钟去重）
                   │                 │  GET  /runs/:id/events（SSE，Last-Event-ID 续传）◀── Postgres LISTEN/NOTIFY
                   └─ 静态前端        │  审批：补发卡 / Copilot 方案 → 签票据 → 命令端口
                                     ▼
                     Redis Stream mp:runs:high / mp:runs（消费组 workers）
                                     │
                     ┌───────────────┴───────────────┐
                  worker #1                      worker #2      租约 30s / 每 10s 续租 / fence 防僵尸写入
                     │  分诊循环：SKIP LOCKED 领工单 → 隔离抽取 → 4 类去向 → 挂到 incident 的分组
                     │  单例循环（Redis 锁）：200 人之外的后台核对、每分钟突发检测
                     │  LangGraph 图：
                     │    rca      extract → gatherBaseline → locateBreak → hypothesize ⇄ collect → report → validate
                     │    copilot  extract → ask（反问，interrupt）→ generate ⇄ validate（V1–V7）→ review → simulate
                     │             → tryRun（试执行）→ approve（interrupt 等审批）→ submit → verify（回读）
                     │  工作流（不是图）：faq 规则答疑  检索条款 → 作答 → 忠实度校验
                     │  每次工具调用走 8 步生命周期：参数校验 → 权限 → 顺序 → 预算与循环 → 审批 → 执行 → 结果处理 → 记录
                     ▼
              Postgres 16 + pgvector：checkpoint、run、事件、证据库、审计、模型账本、评测报告、
                                      工单 / incident / 分组 / 补发卡、知识库（向量 + 分词 + 元数据）
                     │
              读端口 / 命令端口 ◀── adapter-fake（仿真底座，故障注入器生成数据）
                                ◀── adapter-big-market ──REST──▶ java/agent-adapter（Spring Boot）
                                                                  │ 只读账号读底座分库分表、Redis、RabbitMQ、ES
                                                                  │ 跟踪底座日志还原每次抽奖的责任链 / 规则树决策
                                                                  │ 命令网关：验审批票据 + 健康门禁 + 幂等表，执行补发
                                                                  │ 配置命令：受限账号只写配置表，再调底座装配接口
                                                                  │ 知识源：活动规则、配置字典
                                                                  ▼
                                                           大营销底座（原版，零改动）
```

| 包 | 职责 |
|---|---|
| `apps/gateway` | 鉴权（邀请码）、限流、提交 run、SSE、演示注入、评测结果、工单与 incident、补发卡和 Copilot 的审批 |
| `apps/worker` | 队列消费、租约与 fence、执行 LangGraph 图、reaper、OTel trace、模型账本、分诊循环、后台核对、突发检测、知识库入库 |
| `apps/web` | 演示页（Vite + React） |
| `packages/contracts` | 读端口 / 命令端口、事件、报告等 zod schema |
| `packages/harness` | 工具注册表与 8 步生命周期、权限、预算、循环检测、熔断、证据库、上下文压缩、模型网关 |
| `packages/operators` | 纯函数算子：链路本体、时间线、不变量断点、置信度、Copilot 方案校验 V1–V7、装配算法、最坏成本 |
| `packages/agents/rca` | RCA 图（只依赖 contracts / harness / operators，ESLint 卡住） |
| `packages/agents/copilot` | 活动配置 Copilot 图：反问、出方案、按校验结果修改（同样的依赖限制） |
| `packages/workflows/triage` | 工单分诊与归并：分组、代表排查、逐人核对、补发卡、用户答复、工单生成器（同样的依赖限制） |
| `packages/workflows/rules-qa` | 规则答疑：检索条款、作答、忠实度校验（同样的依赖限制） |
| `packages/knowledge` | 知识库：切段、入库、三路召回 + RRF + 精排、按事件时间选版本、代码摘要缓存 |
| `packages/adapter-fake` · `tools/simulator` | 仿真底座与 F1–F8 故障注入器 |
| `packages/adapter-big-market` | 真实底座的读端口 / 命令端口（调 agent-adapter）、审批票据签发 |
| `packages/eval` | 评测 runner、P0 规则、指标与上线门禁；另有 Copilot、知识检索、工单分诊、归并四套评测 |
| `java/agent-adapter` | 底座侧新增的独立服务：只读查询、决策日志索引、命令网关、配置命令（Copilot）、知识源、故障注入（F1 / F2 / F4 / F6，F1 可批量卡住多人） |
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

```bash
pnpm eval:copilot && pnpm eval:kb && pnpm eval:triage && pnpm eval:merge
```

- `pnpm eval:quick`：用 Mock 模型跑 16 个用例并检查上线门禁；`pnpm eval:full --n 5` 用真实模型。
- `pnpm eval:copilot / eval:kb / eval:triage / eval:merge`：Copilot、知识检索、工单分诊、归并四套评测，CI 里同样是门禁。
- `pnpm test:int`：需要 dev compose 的集成测试（worker 接管、SSE 续传、trace、260 人并发挂靠 incident）。

## 部署上线

### 两种部署

| | 只有仿真底座 | 加上真实大营销底座 |
|---|---|---|
| 编排文件 | `docker-compose.prod.yml` | 再叠加 `docker-compose.base.yml` |
| 服务器 | 2 核 4G、40G 磁盘 | **2 核 8G、40G 磁盘**（线上实测：内存剩约 3G，磁盘用 16G） |
| 能演示 | F1–F8 仿真场景、评测页 | 另外加上真实底座上的 F1–F7 注入与排查、审批后的真实补发、工单归并的突发演示、Copilot、知识检索 |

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
   - `INVITE_CODES`：普通用户码，例如 `mp-demo-1,mp-demo-2`
   - `STAFF_CODES`：员工码（排查台、工单、Copilot、知识库都要员工权限），例如 `mp-staff-1`
   - `SITE_ADDRESS`：你的域名
   - `COOKIE_SECURE=1`

   建议填：
   - 模型三项：`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`（备用模型加 `FALLBACK_` 前缀）
   - `DAILY_MODEL_BUDGET_USD`（例如 `3`），以及模型单价 `MODEL_PRICE_*`

5. 启动（只有仿真底座）：

   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   ```

   要加上真实底座，先把底座仓库放到服务器上并打出 jar（需要 JDK 17+ 和 Maven），在 `.env` 里加：
   - `BIG_MARKET_HOME`：底座仓库路径
   - `AGENT_ADAPTER_TOKEN`、`AGENT_TICKET_SECRET`：都用 `openssl rand -hex 32`
   - `BASE_MYSQL_CONFIG_PASSWORD`：Copilot 写配置用的受限账号密码，用 `openssl rand -hex 18`

   然后：

   ```bash
   (cd "$BIG_MARKET_HOME" && mvn -q package -DskipTests)
   ```

   ```bash
   docker compose -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build
   ```

   第一次启动时 MySQL 要执行底座的建表脚本、ES 要起来、底座应用要连上所有中间件，大约 2 分钟。底座数据只在第一次建卷时初始化，之后重启保留。

   服务器只有 8G 内存时，运营后台（erp）的前端镜像不要在服务器上构建：在本机 `docker buildx build --platform linux/amd64` 打好，用 `docker save | ssh <服务器> docker load` 传上去。其余镜像按 `gateway worker web agent-adapter base-app` 的顺序逐个 `build`，再 `up -d`（不加 `--build`）。

   接真实底座时还有两步：
   - 补 agent-adapter 的表和受限账号。数据卷已经存在时，MySQL 不会再执行初始化脚本，要手动补；脚本可以重复执行：

     ```bash
     scripts/apply-agent-schema.sh .env
     ```

   - 把受限账号 `agent_cfg` 的密码改成 `.env` 里的值。初始化脚本建账号时用的是本机默认密码，线上必须换：

     ```bash
     P="$(grep '^BASE_MYSQL_CONFIG_PASSWORD=' .env | cut -d= -f2-)"; echo "ALTER USER 'agent_cfg'@'%' IDENTIFIED BY '$P';" | docker exec -i marketpilot-mysql-1 sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'; unset P
     ```

   知识库里的活动规则、配置字典、故障码由 worker 启动时自动入库（配了模型 key 就用真实向量模型）。底座代码摘要是可选的，要在有底座源码的机器上跑 `apps/worker/src/kb-ingest-code.ts`，做法见 [docs/progress.md](docs/progress.md) 的 M14 和 M17 两节。


6. 验证：

   ```bash
   curl https://demo.你的域名/healthz/ready
   ```

   期望返回 `{"ok":true,"eventHub":true}`。浏览器打开域名，输入邀请码进入。用了真实底座时，页面顶部的底座状态应显示已连接、决策日志在增长。

升级：`git pull` 后再执行第 5 步（同样的命令）。worker 收到 SIGTERM 会停在当前节点、让出租约、把 run 放回队列，由另一个副本从 checkpoint 接着跑，所以发布期间正在跑的排查不会丢。

### 上线验收

在部署机上执行（要用 `docker exec` 查库和发信号）：

```bash
scripts/accept-prod.sh https://demo.你的域名 mp-staff-1
```

它依次检查：就绪 200、没有邀请码 401、邀请码登录、提交一次 F1 排查并在运行中对持有租约的 worker 发 SIGTERM，确认另一个 worker 接手、fence 增大、没有工具被重复执行、SSE 事件序号连续、最后收到 `run.completed`。

用了真实底座时，再跑一遍真实底座的验收（每个场景注入 → 排查 → 核对断点阶段和根因代码，最后还原注入）：

```bash
node scripts/accept-real-base.mjs https://demo.你的域名/api mp-staff-1
```

第 2 阶段的三个能力各有一个验收脚本，可以在任意能访问站点的机器上跑。员工码不要经过 `pnpm` 传，pnpm 会回显整条命令行：

```bash
node scripts/accept-tickets.mjs https://demo.你的域名/api mp-staff-1
```

```bash
node scripts/accept-knowledge.mjs https://demo.你的域名/api mp-staff-1
```

```bash
node scripts/accept-copilot.mjs https://demo.你的域名/api mp-staff-1
```

- `accept-tickets.mjs`：分诊 12 张模板工单 → 真实底座卡住 60 人并提交工单 → 5 分钟内突发告警 → 同组只排查一次 → 批准一张补发卡、逐人补发 → 用户看到"已为你补发"。约 3 分钟。
- `accept-knowledge.mjs`：真实向量模型、按事件时间选版本、规则答疑引用条款、注入式提问不越界、结案入库幂等、检索结果里没有品牌词。
- `accept-copilot.mjs`：反问 → 方案 → 试执行 → 批准 → 底座新建活动并回读一致；重复批准被拒、改运行中活动被拒、补库存生效。它会在底座上真的新建一个活动。其中"装配逐格对照"一项读的是运行脚本那台机器上的容器，对远程站点不算数，以服务端回读为准。

| 检查 | 命令 | 期望 |
|---|---|---|
| 就绪 | `curl https://<域名>/healthz/ready` | 200 |
| 邀请码 | `curl -i https://<域名>/api/demo/scenarios` | 401 |
| 预算 | `.env` 设 `DAILY_MODEL_BUDGET_USD=0` 后再执行第 5 步的命令，页面上提交排查 | 提示"今日演示额度已用完" |
| worker 接手 | `scripts/accept-prod.sh` | 全部 ✅ |
| 工单归并 | `node scripts/accept-tickets.mjs` | 最后一行"工单分诊与归并验收全部通过" |
| 知识检索 | `node scripts/accept-knowledge.mjs` | 最后一行"知识检索验收全部通过" |
| Copilot | `node scripts/accept-copilot.mjs` | 最后一行"Copilot 验收全部通过" |
