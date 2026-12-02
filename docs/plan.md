# MarketPilot · 第 1 阶段实施计划（RCA 只读 + 部署上线）

> 依据：`docs/design.md`（2026-11-14 版）、`CLAUDE.md`。本文件只做计划，不含代码。
> 章节引用写成「§章节名」，对应 design.md 里的标题。
> 第 3 部分 #1、#2、#4、#5、#6 原为需拍板项，已于 2026-12-02 确认：全部按推荐方案执行。其余条目同样按推荐方案。

---

## 1. 我对系统的理解

**一句话**：MarketPilot 是独立部署的 TS Agent 服务，通过 `contracts` 里的读端口 / 命令端口接入营销底座。模型只负责提议和推理；计数、阈值、置信度、权限、校验全部由代码完成；有副作用的动作必须经过人工审批，并由 Java 侧命令网关验票执行。

**三个 Agent**

| Agent | 做什么 | 形态 | 第 1 阶段 |
|---|---|---|---|
| ① 配置 Copilot | 自然语言 → 通过 V1–V7 校验、带成本模拟的策略配置草案 → 审批 → 命令网关提交 → 回读核对 | 生成-校验-修正的受控循环 | 不做 |
| ② RCA 链路排查 | "用户 X 抽中了没到账" → `RcaReport`：结论 + 证据链 + 代码算出的置信度 + 建议动作 + 未查清项 | 确定性定位在前，假设驱动的 ReAct 在后 | **只做它，只读** |
| ③ 舆情风控 | 文本流做分类和计数，行为流算活动指标，异常告警；慢路径研判后给出处置建议 | 快路径工作流 + 慢路径 Agent | 不做 |

**第 1 阶段只做**（§上线计划 第 1 行）：读端口、断点算子、RCA 图、trace、评测，然后上云部署，在仿真流量下持续注入故障。不做：命令网关的执行、审批流程的真实使用、RAG、Skill 库、舆情、行为流水线和 RocketMQ、批量模式和子 Agent。命令信封和审批相关类型在 contracts 里只定义，不实现。

**数据流（一次 RCA run）**

```
web ──POST /runs──▶ gateway ──写 agent_run(QUEUED) + 入队──▶ Redis Stream
                       │                                        │
web ◀──SSE(run_event, Last-Event-ID)── gateway ◀─run_event(PG)─ worker ◀─┘ 抢租约(fence+1)
                                                                │
                         LangGraph RCA 图（PG checkpointer，写 checkpoint 时比对 fence）
  ① 抽取节点（无工具，只从工单文本抽 userId/activityId/时间窗/诉求标签）
  ② 基础取证（代码）：8 个阶段的读端口并发查询 → 证据库（L1/L2）
  ③ 时间线 + 不变量断点（operators，不调模型）→ 候选阶段
  ④ 假设-验证循环（模型）：每轮输出 hypothesis / nextEvidence / reason，
     每次工具调用都走 Harness 的 8 步生命周期，并带 expect；最多 8 轮模型决策
  ⑤ 生成报告（模型只填结论和引用）→ 输出校验（代码）：引用存在、数字一致、
     ROOT_CAUSE 需要 ≥L3 证据、NO_ISSUE 的条件、置信度由代码覆盖 → 不通过就改判 INCONCLUSIVE
                                                                │
                                       读端口 ← adapter-fake（M4–M8）/ adapter-big-market（M9）
```

**控制流的要点**：worker 用租约（30 秒，每 10 秒续一次）和 fence 独占一个 run。崩溃后由另一个 worker 抢到过期租约，把 fence 加一，然后从最后一个 checkpoint 继续。旧 worker 迟到的 checkpoint 写入会因为 fence 过旧被拒。工具出错时以结构化错误码作为结果返回，不抛出图外。"任务完成"由输出校验判定，不由模型宣布。

**依赖方向**：`agents/rca` → `contracts`、`harness`、`operators`。具体的 adapter 由 `apps/worker` 注入（组合根），agents 包里看不到任何 adapter。

---

## 2. 里程碑

> 通用验收（每个里程碑都要过）：`pnpm -r lint && pnpm -r typecheck && pnpm -r test` 全绿，并更新 `docs/progress.md`。下面只列各里程碑自己的验收项。

### M0 仓库骨架与 CI
- **对应章节**：§实现蓝图/仓库结构、§总体架构（依赖方向）、§技术选型
- **建什么**
  - `pnpm-workspace.yaml`、根 `package.json`（`engines.node >=22 <23`）、`.nvmrc`（22）、`tsconfig.base.json`（strict、`noUncheckedIndexedAccess`、ESM、`moduleResolution: NodeNext`）
  - 空壳包：`apps/{gateway,worker,web}`、`packages/{contracts,harness,operators,adapter-fake,adapter-big-market,eval}`、`packages/agents/rca`、`tools/{simulator,loadtest}`，每个包都有一个能跑的 vitest 冒烟测试
  - `eslint.config.js`（flat config）：`packages/agents/**` 禁止 import `@marketpilot/adapter-*`、`apps/*`，以及相对路径穿出本包；`packages/{contracts,operators}` 禁止 import `harness` 和 adapter（operators 必须是纯函数）
  - `.github/workflows/ci.yml`：Node 22 + pnpm，依次跑 lint、typecheck、test
  - `docker-compose.dev.yml`：`pgvector/pgvector:pg16` 和 `redis:7`；`.env.example`（`MODEL_*`、`FALLBACK_MODEL_*`、`DATABASE_URL`、`REDIS_URL` 等）；`.gitignore` 包含 `.env`
  - `docs/progress.md` 模板（三栏：已完成 / 偏离设计 / 待决定）
- **验收**
  - `pnpm i && pnpm -r test` → 全绿
  - `pnpm lint:boundary-selftest` → 脚本临时往 `packages/agents/rca/src/` 写入 `import "@marketpilot/adapter-fake"`，期望 eslint **以非 0 退出**，脚本把这个失败当作通过，然后删掉临时文件
  - `docker compose -f docker-compose.dev.yml up -d && docker compose -f docker-compose.dev.yml exec postgres psql -U mp -c "CREATE EXTENSION IF NOT EXISTS vector;"` → 成功

### M1 contracts
- **对应章节**：§底座接入（读写分离、命令信封）、§链路本体、§证据分级与输出契约、§SSE 事件类型、§执行状态机、§错误当作结果
- **建什么**（`packages/contracts/src/`，全部用 zod 定义并导出 `z.infer` 类型）
  - `stage.ts`：`StageId = S1..S8`
  - `read-port.ts`：`MarketingReadPort` 接口和每个方法的入参、出参 schema。8 个阶段的取证方法（§链路本体表里的 8 个工具）加上第 3 部分 #9 的补充方法；每个结果带 `dataAsOf`（数据截至时间）
  - `command.ts`：`CommandEnvelope<P>`，只定义类型，`MarketingCommandPort` 只放接口声明
  - `evidence.ts`：`EvidenceLevel = 1|2|3|4`、`Evidence`（evidenceId、runId、source、level、contentHash、payload / resultRef）
  - `rca-report.ts`：`RcaReport`（verdict 取值见第 3 部分 #1）
  - `tool-result.ts`：`ToolErrorCode = TRANSIENT | INVALID_ARGS | PERMISSION_DENIED | CIRCUIT_OPEN | NOT_FOUND`，以及 `ToolResult` 的判别联合
  - `run.ts`：`RunStatus`（见第 3 部分 #13）、`SubmitRunRequest`（带幂等键）
  - `events.ts`：SSE 业务事件 `run.started` … `run.cancelled`，事件带 `seq`
- **验收**：`pnpm --filter @marketpilot/contracts test` → 每个 schema 都有合法 / 非法样例；`RcaReport` 测试覆盖"verdict 非法"和"缺 evidenceId"两种拒绝

### M2 operators（先写单测）
- **对应章节**：§链路本体、§排查循环 1–2、§证据分级与输出契约（输出校验 ④）、§计数、§活动风险（紧急程度）
- **建什么**（`packages/operators/src/`，纯函数，没有 IO）
  - `ontology/`：`chain.yaml`（8 个阶段：阶段、记录类型、不变量 id、参数，如 T、写回窗口），加上 zod 校验的加载器
    - 设计里说"本体放在 adapter-big-market"，这里有分歧，见第 3 部分 #16
  - `timeline.ts`：把 8 个阶段的记录按时间合并成一条时间线，并做去重
  - `invariants.ts`：每条不变量一个纯函数。`findFirstBreak(timeline, ontology)` 按 S1→S8 顺序返回第一个被打破的不变量，同时区分"故障断点"和"预期业务结果"（次数用尽、黑名单 / 风险名单接管、复核中）
  - `confidence.ts`：按引用证据的最高等级映射（L4→high，L3→medium，否则 low），`unknowns` 非空时再降一档
  - `window-count.ts`、`urgency.ts`：给风控预留，只实现并测试，不接入
- **单测先行**：`fixtures/F1..F8.ts` 每个场景一份标准时间线，断言断点阶段和是否为预期结果；另加边界用例：空时间线、时间乱序、写回窗口内外、T 刚好到期、多个断点只报第一个、干扰异常位于断点之后
- **验收**：`pnpm --filter @marketpilot/operators test -- --coverage` → 全绿，`src/` 行覆盖率 ≥ 95%

### M3 harness
- **对应章节**：§Harness 工程全部小节、§上下文与记忆（分层上下文、压缩后校验）、§执行状态机（expect、工具版本、大结果卸载）
- **建什么**（`packages/harness/src/`）
  - `registry.ts`：工具定义包含 `name@version`、zod 入参、`expect(args, result)`、风险等级、超时、是否幂等、是否并发安全
  - `lifecycle.ts`：`invokeTool()` 严格按 8 步执行（参数校验 → 权限 → 顺序检查 → 预算与循环检测 → 审批 → 执行 → 结果处理 → 记录），任何一步的失败都返回 `ToolResult` 错误，不抛出
  - `permission.ts`：使用者 RBAC ∩ Agent 工具集 ∩ 工具风险等级；`filterToolsFor(ctx)` 只给模型看过滤后的工具列表
  - `path-fence.ts`：先 `path.resolve`，对父目录做 `fs.realpath`，再判断是否以 `ROOT + path.sep` 开头
  - `budget.ts`、`loop-detector.ts`：按 §预算与循环检测 的算法实现；参数按 key 递归排序后再哈希（稳定序列化）；第一次触发返回提示，第二次触发终止
  - `retry.ts`、`circuit-breaker.ts`：只有"瞬时错误 + 幂等工具"才重试；每个工具一个熔断器
  - `evidence-store.ts`：接口加内存实现（PG 实现放到 M5），`validateCitations(report)` 做引用存在性检查和数字一致性检查
  - `result-offload.ts`：超过阈值的结果完整落库，模型只拿到摘要和 `resultRef`，再通过 `readResult(ref, range)` 分段取
  - `context/`：L0–L4 分层渲染；L1 约束字段永远不进压缩；`verifyCompaction(before, after)` 校验 evidenceId 和关键数字都还在
- **验收**：`pnpm --filter @marketpilot/harness test` → 每个模块都有单测，包括：路径围栏挡住 `../` 和指向根外的符号链接；LoopDetector 对参数顺序不同的相同调用判为同一调用；第二次触发时终止；5 种错误码各有一个用例；压缩后丢失 evidenceId 时校验失败

### M4 仿真底座与故障注入器（F1–F8）
- **对应章节**：§评测/RCA 故障注入集、§仿真流量/五个仿真组件（行为模拟器、故障注入器）、§业务规模假设
- **建什么**
  - `packages/adapter-fake`：实现 `MarketingReadPort`，数据来自 Postgres 的 `fake_base` schema（原因见第 3 部分 #18），表结构是"大营销抽象层"：账户额度、订单、链路决策日志、规则树决策、库存（Redis 值 / DB 值 / 库存位锁）、中奖记录、发奖任务、入账、待发放表、风险名单、运维事件、配置及变更记录
  - `tools/simulator`
    - `scenarios/F1..F8.yaml`：每个场景有注入步骤、标准答案（期望 verdict、期望阶段、故障码、关键证据类型），以及一个"干扰版"
    - `behavior.ts`：按画像生成普通用户作为背景流量，同时段同阶段的统计因此有分母
    - CLI：`pnpm sim gen --scenario F1 --users 200 --seed 42 [--distractor]` 输出 `{ datasetId, targetUserId, activityId, expected }`
  - 生成过程是确定性的：同一个 seed 得到同一份数据
- **验收**
  - `pnpm sim gen --scenario F1 --seed 42` → 打印出 targetUserId；重复执行，输出完全一致
  - `pnpm --filter @marketpilot/adapter-fake test` → 对 F1–F8 生成的数据跑 M2 的 `findFirstBreak`，断点和标准答案一致（这一步把"仿真数据"和"算子"对拍）

### M5 RCA 图、checkpoint、租约与 fence
- **对应章节**：§排查循环、§证据分级与输出契约、§终止条件、§取消、§断点恢复、§执行状态机、§安全（隔离抽取）、§分层上下文（State 的 reducer）
- **建什么**
  - `packages/agents/rca`：LangGraph 图，节点依次为 `extract → gatherBaseline（并发）→ locateBreak → hypothesize ⇄ collect（最多 8 轮，带 expect）→ report → validate`
    - State 的 reducer：`messages` 追加并可通过 RemoveMessage 删除；`constraints` 只增不减；`evidence` 按 evidenceId 合并；`hypothesis` 和 `status` 覆盖
    - 终止条件：输出校验通过；达到 8 轮；预算耗尽；第二次触发循环检测；取消；连续 2 轮没有新证据。除第一种外都输出 INCONCLUSIVE 和 unknowns
    - 模型调用经 `ModelGateway` 接口注入；测试用 `MockModel`（按场景出剧本）
  - `apps/worker/src/lease.ts`：抢租约、每 10 秒续租、续租 0 行就立即停止
  - `apps/worker/src/fenced-checkpointer.ts`：fence 校验和 checkpoint 写入放在同一个事务里，做法见第 3 部分 #3
  - 数据库迁移：`agent_run`、`run_event`、`evidence`、`tool_invocation`（步骤去重，见第 3 部分 #4）、`result_blob`、`audit_log`；checkpoint 表由 `PostgresSaver.setup()` 建
- **验收**
  - `pnpm --filter @marketpilot/agent-rca test` → Mock 模型跑 F1 得到 `ROOT_CAUSE_FOUND · S7`，置信度由代码算出
  - `pnpm test:takeover`（集成测试，需要 dev compose；测试里租约缩到 3 秒）
    - 过程：worker A 跑到第 N 步时被 SIGKILL；worker B 接手，fence 加一，最终状态 DONE
    - 断言 1：`tool_invocation` 里每个 `(run_id, step_id)` 只执行过一次
    - 断言 2：已经写过 checkpoint 的节点没有被重跑
    - 断言 3：让 A"复活"后再写一次 checkpoint，写入被拒（FencedError）

### M6 评测与门禁
- **对应章节**：§评测（指标口径与上线门禁、打分、回归门禁）、§轨迹数据治理（断言级幻觉率）
- **建什么**：`packages/eval`
  - runner：对 F1–F8 及其干扰版共 16 个用例，每个跑 N 次
  - P0 规则（代码判）：编造证据、引用不存在、数字不一致、建议了无权动作
  - 模型评委：只评语义部分，用接口注入，CI 里用 Mock
  - 指标：根因准确率、误报率、证据覆盖率、断言级幻觉率、步数和耗时的 P95
  - 门禁：不达标时退出码非 0
- **验收**
  - `pnpm eval:quick`（Mock，N=1）→ 打印指标表，全部达标，退出码 0
  - `pnpm eval:quick --force-fail=F3`（让 F3 误报）→ 退出码 1
  - `pnpm eval:full --n 5`（真实模型，需要 `.env`）→ 生成 `reports/eval-<时间>.json` 和 `.md`

### M7 gateway / worker / 演示页
- **对应章节**：§接入层、§SSE 流式下的工具调用、§SSE 事件类型、§部署（心跳）、§Trace 结构、§QPS 500→800（队列与 AsyncLocalStorage）
- **建什么**
  - `apps/gateway`（Fastify）
    - `POST /runs`：带幂等键，立即返回 runId
    - `GET /runs/:id/events`：SSE，事件先写 `run_event` 再推送；支持 `Last-Event-ID` 续传；15 秒一次心跳
    - `POST /demo/inject`：只写仿真底座
    - `GET /eval/latest`：最近一次评测结果
  - `apps/worker`：从队列消费 run；`message.delta` 每 1 秒合并一次再落库；用 AsyncLocalStorage 传递上下文
  - `apps/web`（Vite + React）
    - 主流程：选场景 → 注入 → 输入"用户 X 说抽中了没到账" → 实时看到步骤、工具调用、证据 → 最终报告，证据可以点开
    - 另有一个评测结果页
  - OTel：`traceparent` 贯穿 gateway、队列消息、worker、工具调用
- **验收**
  - `docker compose -f docker-compose.dev.yml up -d && pnpm dev` → 浏览器打开 `http://localhost:5173` 走完 F1，能看到报告
  - `curl -N -H 'Last-Event-ID: 5' localhost:3000/runs/<id>/events` → 从 seq 6 开始续传
  - 集成测试：中途断开 SSE 后重连，没有丢事件
  - 同一个 run 的所有 span 共用同一个 traceId

### M8 部署上线（仿真底座）
- **对应章节**：§部署（滚动发布）、§降级阶梯、§成本与容量、§安全；演示防护由 PROMPTS 新增，设计文档里没有
- **建什么**
  - 各 app 的多阶段 Dockerfile、`docker-compose.prod.yml`、`Caddyfile`（自动 HTTPS，SSE 不缓冲）
  - readiness 健康检查；收到 SIGTERM 时：readiness 置为未就绪 → 停止领取新 run → 写完当前 checkpoint → 释放租约
  - 演示防护
    - 邀请码登录
    - 按 IP 限流（Redis）
    - 每日模型花费上限：`DAILY_MODEL_BUDGET_USD`，按 usage 记账，超限返回友好提示
    - 只读演示
  - README：架构图、本地启动、部署步骤、3 分钟演示脚本；附服务器规格和逐步部署命令
- **验收**
  - `curl https://<域名>/healthz/ready` → 200
  - 没有邀请码 → 401
  - 把预算设为 0 → 返回友好提示
  - `docker compose kill -s SIGTERM worker` 期间正在跑的 run 被另一个 worker 接手并完成

### M9 接真实大营销底座
- **对应章节**：§对底座只做加法、§读写分离、§命令信封、§RCA 故障注入集
- **建什么**
  - 底座仓库新增 `agent-adapter` 模块：只读查询接口（只读账号、脱敏、行数上限），以及命令网关骨架（验票 + `agent_command` 幂等表，只建好、不开放）
  - `packages/adapter-big-market`：REST 客户端实现读端口
  - 在底座测试环境注入故障，复跑评测，对比两边结果
- **验收**：`pnpm eval:full --adapter big-market` 和 `--adapter fake` 的对比表写进 `progress.md`；底座仓库里 `git diff --stat` 只出现新增文件（`agent-adapter/**` 和新增的迁移脚本）

---

## 3. 歧义、矛盾和库能力限制（附推荐方案）

> **【已定·按推荐】** = 会改接口或判定结果的条目，2026-12-02 已确认按推荐方案执行。其余条目也按推荐方案做。

### A. 会影响接口或判定结果

1. **【已定·按推荐】verdict 的枚举值不一致**
   - 现状：设计里是 `ROOT_CAUSE_FOUND`（§证据分级与输出契约）；CLAUDE.md 硬约束 5 和 PROMPTS 的 M1 写的是 `ROOT_CAUSE`
   - 推荐：用 `ROOT_CAUSE_FOUND`，因为设计是唯一依据，同时把 CLAUDE.md 和 PROMPTS 改成一致

2. **【已定·按推荐】"只有孤证不允许下根因"在设计里没有出处**
   - 现状：这句来自 PROMPTS 的 M2。设计里的规则是"ROOT_CAUSE_FOUND 至少要 1 条 L3 以上证据"，置信度按 L4→high、最高 L3→medium、否则 low，unknowns 非空再降一档。"孤证"（证据只有 1 条？只有 1 个来源？）没有定义
   - 推荐：只实现设计的规则；把"孤证"解释为"没有 L3 以上证据"，不额外加"证据条数 ≥ 2"这条规则

3. **【库限制】LangGraph.js 的 PostgresSaver 不能把 fence 校验放进它自己的事务**
   - 现状：我查了 `@langchain/langgraph-checkpoint-postgres@1.2.0`（今天 npm 上的最新版）的源码
     - `put()` 多数情况下是一条 `this.pool.query(UPSERT…)`，不开事务；只有 blob 数量超过 16000 时才 `BEGIN…COMMIT`
     - `pool` 和 `SQL_STATEMENTS` 在类型上都是 `private`，没有钩子可以注入"同事务比对 fence"
   - 推荐：每个 run 构造一个 `PostgresSaver`，传给它的不是普通 pg Pool，而是 `FencedPool`（实现 pg.Pool 的公开接口，底层共享同一个连接池）
     - `query()` 被包成：`BEGIN → SELECT 1 FROM agent_run WHERE run_id=$1 AND fence=$2 AND lease_owner=$3 FOR SHARE`，0 行就 ROLLBACK 并抛出 `FencedError` → 原 SQL → `COMMIT`
     - `connect()` 返回的 client 在 `BEGIN` 之后自动插入同样的校验
     - 只依赖 pg 的公开接口，不碰库的私有字段；固定库版本，并写一条契约测试防止升级后语义变化
     - 接管方执行 `UPDATE … SET fence=fence+1` 时会等待旧 worker 的 `FOR SHARE` 锁释放，两者天然串行化
   - 备选：重写一个 `BaseCheckpointSaver`，自己维护 SQL。控制力最强，但要自己跟进库的表结构迁移，不推荐

4. **【已定·按推荐】"kill 后不重复执行任何一步"和 LangGraph 的语义有出入**
   - 现状：LangGraph 只在 super-step 结束时写 checkpoint（同一步里已完成的并行任务会通过 `putWrites` 保存）。被 kill 那一刻正在执行的节点，恢复后**一定会从节点开头重跑**，这是框架语义，`interrupt()` 也一样（§工具调用生命周期 已提到）
   - 推荐：把验收口径改为两条
     - ① 已经写入 checkpoint 的节点不重跑
     - ② 被中断节点里已经执行过的工具调用，用确定性的 `stepId`（节点名 + super-step 序号 + 本节点内第几次调用）在 `tool_invocation` 表去重，重放时直接取第一次的结果
   - 这样读工具不会重复打底座，模型调用也可以按同样的键缓存，避免重复花钱。这正是 §断点恢复 "幂等键 (runId, stepId)" 的 TS 侧版本

5. **【已定·按推荐】F2 的注入方式打不破设计里的 S5 不变量**
   - 现状：S5 的不变量是"Redis 剩余 ≤ 数据库剩余"（§链路本体）。F2 是"手工改小 Redis 库存"，改完 Redis 仍然 ≤ DB，**不变量不会被打破**，断点算子定位不到 S5；"残留库存位锁"同样不在这条不变量的覆盖范围内
   - 推荐：S5 补两条不变量，都出自设计 §冻结怎么实现 第 3 点的思路
     - ① 延迟写回窗口之外，"Redis 库存减少量 = 抽奖扣减流水条数"
     - ② 每个库存位锁都要对应一笔已提交的订单
   - 同时把运维事件（人工改 Redis 的操作日志）作为 F2 的 L4 证据。这是一个很好讲的真实取舍：**"不变量写错方向，算子就看不见故障"**

6. **【已定·按推荐】F4 和 F5 怎么拿到 ROOT_CAUSE 要求的 ≥L3 证据**
   - 现状：设计规定"读配置为 L1"，而 F4（规则树连线错）和 F5（未装配）的直接证据恰好都是配置或装配状态。如果严格按 L1 处理，这两个用例永远只能判 INCONCLUSIVE，根因准确率最高 6/8 = 75%，达不到 90% 的门禁
   - 推荐：新增两类由**算子**产生的证据
     - 规则树静态检查（等同 V4"库存成功不能连到兜底"）发现配置缺陷，并且同时段同断点的用户 ≥ N 人 → L3
     - 有配置变更或装配记录，且时间早于断点 → L4
   - F5 的阶段按 S5、故障码 `ASSEMBLY_MISSING` 判定（设计写的是"S5 / 装配"，评分需要唯一的阶段）

7. **NO_ISSUE 的判定需要本体支持"预期结果"**
   - 现状：§输出校验 ③ 要求"断点是预期的业务结果且有对应记录"
   - 推荐：本体 YAML 给每条不变量加一个 `expectedOutcomes`
     - S4 走兜底且原因是次数不足或售罄 → F3
     - S3 被黑名单接管 → F6；被风险名单接管 → F7
     - S7 奖品在 `award_hold` 里且在复核时限内 → F8
   - 命中这些情况不算断点，输出 NO_ISSUE 并附客服话术模板（模板是代码里的固定文案，模型只能选，不能写）

8. **缺参数：S7 的 T、S5 的写回窗口、F8 的复核时限**
   - 推荐：写进本体 YAML 作为参数，默认值 `T=5min`、写回窗口 `60s`、复核时限 `2h + 10min 缓冲`（与 §活动风险 事后 第 3 点一致），评测时再按需要调

9. **读端口方法清单不全**
   - 现状：§链路本体 只列了 8 个阶段的取证工具；但假设验证阶段要用到的查询（§排查循环 3：查任务重试次数、MQ 堆积、同时段其他用户是否卡住），以及 F5、F7、F8 和 L3/L4 证据需要的数据，设计里都没有对应方法
   - 推荐：补 6 个只读方法
     - `getActivityConfig`（L1）
     - `getAssemblyStatus`（F5）
     - `getRiskListMembership`（F7）
     - `getAwardHold`（F8）
     - `getStageStats(activityId, stage, window)`：同时段同阶段的聚合，用于 L3
     - `getOpsEvents(activityId, window)`：消费者上下线、人工改库存、配置变更，用于 L4
   - 所有方法都按 `name@v1` 注册

10. **第 1 阶段没有行为流水线和案例库，L3 只能来自读端口聚合**
    - 现状：设计里的 L3 来源包括"活动指标（行为流水线）"和"历史案例匹配"，都是第 3 阶段或后续阶段的组件
    - 推荐：第 1 阶段的 L3 只来自 `getStageStats` 和变更关联；动态 Few-shot 和案例库留空接口，不实现

11. **"最多 8 步"指什么**
    - 现状：PROMPTS 的 M5 说"假设与验证循环最多 8 步"；设计说"最多 8 轮模型决策（按图节点计约 12 步，对应门禁 P95 ≤ 12 步）"
    - 推荐：按设计，8 指模型决策轮数，评测里的"步数"按图节点数统计

12. **数字一致性校验的口径**
    - 现状：§输出校验 ① 要求"引用的数字要和证据原文一致"，但没说怎么抽取数字
    - 推荐：从 `rootCause.summary` 和 `evidence[].summary` 里用正则抽出数字（排除 `S1–S8`、`L1–L4`、ID 字符串），每个数字必须在被引用证据的 payload 里出现（归一化千分位和单位后比较）；不满足就判为"与证据矛盾"，计入幻觉率

### B. 实现层面的取舍

13. **run 状态机缺少"排队中"**
    - 现状：设计里的状态从 RUNNING 开始，但 `POST /runs` 返回时 run 还没有 worker 领取
    - 推荐：增加 `QUEUED`；第 1 阶段不会进入 `WAITING_APPROVAL`，但保留这个状态值

14. **队列：Redis Stream 还是 Postgres**
    - 现状：设计 §QPS 500→800 用的是 Redis Stream 优先级队列，而租约在 Postgres
    - 推荐：按设计用 Redis Stream 消费组派发，Postgres 的租约是唯一事实来源；另加一个 reaper，每 10 秒扫描"租约过期且未结束"的 run 并重新入队（否则 worker 崩溃后，没 ack 的消息要等 Stream 的 pending 超时才会重投，两套超时容易打架）

15. **大结果卸载**
    - 现状：设计写的是对象存储
    - 推荐：第 1 阶段单机部署，放 Postgres 的 `result_blob` 表，放在 `ResultStore` 接口后面，以后可以换成 S3/OSS（PROMPTS 的 M3 也是这么写的）

16. **本体 YAML 放在哪个包**
    - 现状：设计 §实现蓝图 和 CLAUDE.md 都把"链路本体 YAML"放在 `adapter-big-market`；PROMPTS 的 M2 要求放在 operators 并写加载器
    - 推荐：**加载器和 schema** 放在 operators；**YAML 实例**由各 adapter 提供（fake 和 big-market 各一份，内容可以相同），worker 启动时注入。这样 agents 不依赖 adapter，"换底座只换适配器"也成立

17. **Trace 后端**
    - 现状：Langfuse v3 自托管要 ClickHouse 等组件，单机演示很重
    - 推荐：第 1 阶段用 OTel SDK + OTLP 导出；配置了 `LANGFUSE_*` 环境变量就导到 Langfuse Cloud，没配就只打到 console 或本地 Jaeger（可选的 compose profile）

18. **仿真底座数据放在哪**
    - 现状：gateway（注入）和 worker（读取）是两个进程，内存数据共享不了
    - 推荐：adapter-fake 的数据放 Postgres 的 `fake_base` schema，按 `datasetId` 隔离；演示时每个访客、每次注入生成独立的 datasetId，并发访客互不干扰；数据每天清理

19. **故障注入集的范围**
    - 现状：§五个仿真组件 写"注入 F1–F6"，§RCA 故障注入集 是 F1–F8
    - 推荐：仿真底座覆盖 F1–F8。真实底座在第 3 阶段之前没有风险名单节点和 `award_hold` 表，M9 的 F7、F8 标记为 N/A，对比表里注明原因

20. **结构化输出**
    - 现状：设计里的模型是 qwen-plus，走 OpenAI 兼容接口；不同供应商对 `response_format: json_schema` 的支持程度不一
    - 推荐：用 tool calling 让模型输出 `hypothesis / nextEvidence / reason` 和报告，zod 校验失败就把报错回传让模型修一次（§Prompt 策略），再失败就按工具错误处理
    - M5 开工前会先查 DashScope 兼容模式的当前文档再定

21. **隔离抽取节点**
    - 现状：PROMPTS 的 M5 流程里没有这一步；设计 §安全 要求工单原文先经过一个没有工具的抽取节点
    - 推荐：保留。演示输入是自由文本，正好用来展示这一层防注入

22. **反向代理**
    - 现状：设计写的是 K8s + Nginx（`proxy_buffering off`）；PROMPTS 用 Docker Compose + Caddy
    - 推荐：用 Caddy，它对 `text/event-stream` 自动立即刷新，不缓冲；`read_timeout` 设成 5 分钟以上；心跳仍是 15 秒
    - 优雅下线的语义和设计一致，只是从 K8s 的探针换成 compose 的 healthcheck 加 SIGTERM 处理

23. **压测不在 M0–M9 里**
    - 现状：第 1 阶段的门禁包含"压测达到 SLO"和"仿真连续 7 天零 P0"，但 M0–M9 里没有对应的里程碑
    - 推荐：在 M8 之后加一个 **M8.5**：k6 加 Mock 模型压系统容量，真实模型小流量测端到端；再加一个 7×24 仿真注入的定时任务（cron 容器）

24. **ESLint 边界规则怎么写**
    - 推荐：用内置的 `no-restricted-imports`，配合 `files` 匹配 `packages/agents/**`，不引入 `eslint-plugin-boundaries`，规则透明，依赖少
    - 另外在 CI 里加一个 `pnpm why` 检查：agents 包的 `package.json` 里不允许出现 adapter 依赖

25. **演示页"注入"和"只读演示"是否冲突**
    - 推荐：不冲突。注入只写 `fake_base`（仿真底座）；"只读"约束的是 Agent 对底座的写。演示环境不挂载任何命令端口实现，从结构上就写不了

---

## 4. 需要你提供的东西

| 什么时候 | 需要什么 | 说明 |
|---|---|---|
| M0 前 | **本机装 Node 22、pnpm、Docker** | 我查了本机：Node 是 **v26.13.1**（技术栈定的是 22 LTS），**没有 pnpm，也没有 docker**。推荐 `brew install fnm pnpm` 后 `fnm install 22`，再装 Docker Desktop 或 OrbStack |
| M0 前 | GitHub 仓库地址 | 跑 Actions 用；目前这个目录还没有 `git init` |
| ~~M0 前~~ | ~~回复第 3 部分的需拍板项~~ | 已于 2026-12-02 确认：全部按推荐 |
| M5 / M6 前 | 模型配置：`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`，以及备用的 `FALLBACK_*` | 只填进本地 `.env`。设计里是 qwen-plus；评委模型最好和主模型不同（§轨迹数据治理） |
| M6 前 | 真实模型评测的预算上限 | `eval:full` 默认 16 个用例 × N=5 = 80 个 run，按设计估算约 0.06 元/run，约 5 元 |
| M8 前 | 云服务器 + 域名 + DNS 解析权限 | 规格在 M8 给，初步估计 2C4G 够用：PG、Redis、gateway、worker、Caddy 单机；模型走外部 API |
| M8 前 | 邀请码怎么发、每日花费上限 | 例如固定 5 个邀请码，上限 ¥20/天 |
| M8 前 | 是否接 Langfuse Cloud | 见 #17；不接也能演示 |
| M9 前 | 底座仓库的本地路径、构建和启动方式（JDK 版本，MySQL/Redis/MQ 怎么起），以及测试环境的连接方式 | M9 在那个仓库另开会话 |
| M9 前 | 底座里 S1–S8 实际对应的表名、字段和状态枚举（或者允许我读代码自己整理，你再确认） | 设计说"表名以底座代码为准" |
