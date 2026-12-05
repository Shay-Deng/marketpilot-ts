# MarketPilot · 进度

> 每个里程碑结束时更新。三栏：已完成 / 偏离设计（附原因）/ 已自行决定（附理由）。
> 2026-12-02 起按用户要求全自动推进：不再每个里程碑停下等审阅，待决定项由 Claude 按推荐方案拍板并记录在这里；目标是尽快做出可演示、可上线的版本。
> 设计依据：`docs/design.md`；计划：`docs/plan.md`。

---

## M0 仓库骨架与 CI（2026-12-02，已验收）

对应章节：§实现蓝图/仓库结构、§总体架构（依赖方向）、§技术选型；plan.md M0、§3 #24。

### 已完成

- **workspace**：`pnpm-workspace.yaml`（`apps/*`、`packages/*`、`packages/agents/*`、`tools/*`）；根 `package.json`（`engines.node >=22 <23`，`packageManager: pnpm@12.25.1`）；`.nvmrc` = 22
- **TypeScript**：`tsconfig.base.json`，`strict`、`noUncheckedIndexedAccess`、ESM、`module/moduleResolution: NodeNext`；各包 `tsconfig.json` 继承它，`typecheck` 脚本是 `tsc -p tsconfig.json`（noEmit）
- **12 个空壳包**，每个都有 `src/index.ts` 和一个 vitest 冒烟测试，脚本统一为 `lint / typecheck / test`：

  | 目录 | 包名 |
  |---|---|
  | `apps/gateway`、`apps/worker`、`apps/web` | `@marketpilot/gateway`、`worker`、`web` |
  | `packages/contracts`、`harness`、`operators` | `@marketpilot/contracts`、`harness`、`operators` |
  | `packages/adapter-fake`、`adapter-big-market` | `@marketpilot/adapter-fake`、`adapter-big-market` |
  | `packages/eval` | `@marketpilot/eval` |
  | `packages/agents/rca` | `@marketpilot/agents-rca`（已声明依赖 contracts / harness / operators） |
  | `tools/simulator`、`tools/loadtest` | `@marketpilot/simulator`、`loadtest` |

- **ESLint 边界规则**（`eslint.config.js`，flat config，全仓一份）
  - 静态 import：内置 `no-restricted-imports`（按 plan §3 #24），以白名单形式配置
    - `packages/agents/**` → 只允许 `@marketpilot/{contracts,harness,operators}`
    - `packages/contracts/**` → 不允许任何 `@marketpilot/*`
    - `packages/operators/**` → 只允许 `@marketpilot/contracts`
  - 本地规则 `marketpilot/no-import-outside-package`（写在 config 文件里，无第三方依赖），补内置规则覆盖不到的两种情况：
    - 相对路径穿出本包（例如 `../../../adapter-fake/src`），对所有包生效
    - 动态 `import()` / `require()` 引入白名单外的内部包
  - `import type` 同样会被拦
- **agents 依赖图检查**（`scripts/check-agent-deps.mjs`，plan §3 #24 的"pnpm why 检查"）：agents 包的直接依赖只能是白名单；沿 workspace 依赖图传递也不能到达任何 `adapter-*` 或 `apps`。挂在 `pnpm lint` 里
- **边界自测**（`pnpm lint:boundary-selftest`，`scripts/boundary-selftest.mjs`）：往 `packages/agents/rca/src/` 临时写 6 个文件逐个跑 eslint，结束后删除
  - 5 个违规用例必须以非 0 退出且命中对应规则：静态 import adapter-fake、type import adapter-big-market、动态 import adapter-fake、相对路径穿出本包、import apps/worker
  - 1 个对照用例（import contracts）必须通过，防止规则"全拦"也被误判为正常
  - eslint 退出码为 2（配置或运行出错）时判失败，不当作"lint 失败"
- **CI**（`.github/workflows/ci.yml`）：Node 版本取自 `.nvmrc`，pnpm 版本取自 `packageManager`；`pnpm install --frozen-lockfile` → Lint（`pnpm lint` + 边界自测）→ Typecheck → Test。Action 版本按 GitHub 当前 release：checkout@v7、setup-node@v7、pnpm/action-setup@v6
- **本地依赖**（`docker-compose.dev.yml`）：`pgvector/pgvector:pg16`（pgvector 0.8.7）、`redis:7`，端口只绑 `127.0.0.1`，带 healthcheck 和数据卷
- **`.env.example`**：`MODEL_*`、`FALLBACK_MODEL_*`、`POSTGRES_*`、`DATABASE_URL`、`REDIS_PORT`、`REDIS_URL`，以及可选的 `LANGFUSE_*`（注释状态）。`.gitignore` 原本已包含 `.env`、`.env.*`，并放行 `.env.example`

**本地已验证**（Node 22.23.5、pnpm 12.25.1、Docker 29.8.2）：

- `pnpm install --frozen-lockfile && pnpm -r test` → 12 个包各 1 个测试，全部通过
- `pnpm lint`、`pnpm -r lint`、`pnpm -r typecheck` → 通过
- `pnpm lint:boundary-selftest` → 6/6 符合预期
- 手工反例：在 `packages/agents/rca/src/index.ts` 追加 `import "@marketpilot/adapter-fake"` → `pnpm lint` 和 `pnpm --filter @marketpilot/agents-rca lint` 都以 exit 1 失败；给 harness 加 adapter-fake 依赖 → 依赖图检查报出 `agents-rca → harness → adapter-fake`；`a[0]` 赋给 `number` → typecheck 报 TS2322（确认 `noUncheckedIndexedAccess` 生效）。反例均已还原
- compose：`up -d --wait` 两个容器都 healthy；plan 里的验收命令 `exec postgres psql -U mp -c "CREATE EXTENSION IF NOT EXISTS vector;"` 成功
- GitHub Actions：推送到远端后的运行结果见下方「已自行决定 #1」

### 偏离设计 / 计划（附原因）

1. **TypeScript 固定为 `~6.0.3`，不用最新的 7.0.2**：`typescript-eslint@8.74`（当前最新）的 peer 要求 `typescript >=4.8.4 <6.1.0`。等 typescript-eslint 支持 7.x 再升
2. **根目录显式安装 `vite@^8.4.0`**：vitest 5 把 vite 改成了必需的 peer 依赖，不再自带。版本写 `^8.4.0` 而不是最新的 8.4.1，因为 8.4.1 是今天才发布的，pnpm 的 `minimumReleaseAge` 默认会拦它；我没有给它加豁免，保留这层供应链保护
3. **边界规则比 plan 写的更严**
   - plan：agents 禁止 `adapter-*`、`apps/*`；contracts / operators 禁止 harness 和 adapter
   - 实际：改成白名单，与 CLAUDE.md 硬约束 2 的措辞（"只能依赖"）一致。额外拦住了 agents → eval / tools / 其他 agent，contracts → 任何内部包，operators → contracts 以外的内部包
   - "相对路径穿出本包"对所有包生效，不只是 agents
4. **"pnpm why 检查"用脚本实现**：直接读各包 `package.json` 构建 workspace 依赖图，而不是解析 `pnpm why` 的输出（输出格式随 pnpm 版本变化，不适合做门禁）。效果等价，并且能报出完整传递路径
5. **tsconfig 额外开了几项**（plan 只要求 strict + noUncheckedIndexedAccess）：`exactOptionalPropertyTypes`、`noPropertyAccessFromIndexSignature`、`noImplicitOverride`、`verbatimModuleSyntax`、`erasableSyntaxOnly`（禁用 enum、参数属性等非擦除语法，保留以后用 Node 原生类型剥离运行的可能）。TS 6 默认 `types` 为空，所以显式写了 `"types": ["node"]`。如果 M1 里 `exactOptionalPropertyTypes` 和 zod 推断类型冲突严重，再关掉并记录
6. **包导出直接指向源码**（`"exports": { ".": "./src/index.ts" }`），M0 不做构建。typecheck 和 vitest 都能正常解析；运行时怎么跑见「已自行决定 #3」
7. **compose 里加了 `PGDATABASE`**：库名用 `marketpilot`，而 plan 的验收命令 `psql -U mp` 不带 `-d`，默认会连同名库 `mp` 而报错。设了 `PGDATABASE` 之后原命令不用改
8. **`apps/web` 目前是纯 TS 空壳**，没装 Vite / React，到 M7 再加；`tools/loadtest` 同样是空壳，k6 脚本到 M8.5 再写
9. **agents 包名为 `@marketpilot/agents-rca`**：设计没规定包名，按目录 `packages/agents/rca` 命名，之后的 risk、copilot 同理

### 环境注意事项（不影响验收）

- **本机默认 Node 是 v26**。命令要在 Node 22 下跑：`fnm use`（读 `.nvmrc`）。用 Node 26 跑 `pnpm i` 只会报 engines 警告，不会失败
- **本机 Homebrew 的 Redis 8 占着 `127.0.0.1:6379`**（`brew services` 启动的）。compose 的端口映射虽然显示成功，但宿主机连 6379 实际打到的是 Homebrew 的 Redis，不是容器。到 M3 开始用 Redis 之前，二选一：
  - 在 `.env` 里设 `REDIS_PORT=6380`、`REDIS_URL=redis://127.0.0.1:6380`（compose 会自动读 `.env`）
  - 或 `brew services stop redis`

### 已自行决定

1. **git 仓库与远端**：GitHub 上已有私有仓库 `Shay-Deng/marketpilot-ts`，内容与本地文档逐字一致（只有一个导入文档的提交）。本地 `git init` 后直接接在 `origin/main` 上继续提交，不新建仓库；提交作者沿用该仓库已有的 GitHub noreply 身份（只写在本仓库的 `.git/config`）
2. **dev compose 的默认口令**：保留 `mp_dev_only` 回落值，只用于本机开发且端口只绑 `127.0.0.1`。M8 的生产 compose 改成 `${POSTGRES_PASSWORD:?}`，没配就拒绝启动
3. **运行时怎么跑 TS**：用 `tsx` 直接运行 TS 源码（`tsx src/main.ts`），不做构建步骤。理由：演示项目优先上线速度；内部包导出指向 `src/*.ts`、import 写 `.js` 后缀，tsx 都能正确解析，开发、测试和容器里是同一套代码路径。代价是启动时多一次即时编译（百毫秒级），对演示无影响

---

## M1 contracts（2026-12-02，已完成）

对应章节：§底座接入（读写分离、命令信封）、§链路本体、§证据分级与输出契约、§SSE 事件类型、§执行状态机、§错误当作结果。

### 已完成

- `packages/contracts/src/`：`common`（UTC 时间、TimeWindow）、`stage`（S1–S8 及中文名）、`read-port`、`command`、`evidence`、`rca-report`、`tool-result`、`run`、`events`，全部用 zod 4 定义并导出 `z.infer` 类型
- **读端口 14 个方法**：S1–S8 各一个取证方法，加上 plan §3 #9 的 6 个补充方法（配置、装配状态、风险名单、待发放、阶段聚合、运维事件）。每个出参都带 `dataAsOf`；`READ_PORT_SCHEMAS` 表登记每个方法的入参、出参 schema 和所属阶段，harness 按它注册 `name@v1` 工具
- 记录形状为 M2 的不变量服务：
  - S1 扣减记录带 `orderId`（可为 null）
  - S4 带 `fallbackReason`（`QUOTA_LOCK` / `STOCK_EMPTY` / null）
  - S5 带 `initialStock`、`redisRemaining`（null 表示 key 不存在，即未装配）、`deductLogCount`、`lastDeductAt`、库存位锁（`orderId` 可为 null），覆盖 plan §3 #5 新增的两条不变量
- `RcaReport`：verdict 只能是 `ROOT_CAUSE_FOUND / INCONCLUSIVE / NO_ISSUE`；`ROOT_CAUSE_FOUND` 必须带 rootCause；evidenceId 必须是 `ev_xxx` 格式；多一个可选的 `explanation`，放 NO_ISSUE 的客服话术
- `ToolErrorCode`：设计的 5 个码之外，加上 Harness 生命周期里的拦截结果（预算、循环、前置条件、待审批、expect 不满足、取消），同样作为结果返回而不是抛异常
- `RunStatus` 增加 `QUEUED`（plan §3 #13）；`SubmitRunRequest` 带幂等键，可选带 `datasetId`（plan §3 #18）
- SSE 事件：10 种业务事件的判别联合，都带 `runId / seq / at`
- 测试：23 个 schema 各有合法 / 非法样例；`RcaReport` 覆盖 verdict 非法、缺 evidenceId、evidenceId 格式错、缺 rootCause；共 54 个用例

### 偏离设计（附原因）

- **ESLint 放行下划线开头的未使用变量**：测试里用 `const { rootCause: _omit, ...rest }` 丢弃字段，这是常见写法

---

## M2 operators（2026-12-02，已完成）

对应章节：§链路本体、§排查循环 1–2、§证据分级与输出契约（输出校验 ④）、§计数、§活动风险（紧急程度）；plan.md §3 #5 #6 #7 #8 #16。

### 已完成（单测先行，75 个用例，`src/` 行覆盖率 99.5%）

- `ontology/chain.yaml` + `loadOntology(yamlText)`：8 个阶段、11 条不变量；参数 `T=5min`、写回窗口 `60s`、复核缓冲 `10min`、L3 最少关联人数 `3`。加载器只收文本、不读文件，会校验：阶段必须按顺序是 S1–S8、不变量 id 必须有实现且阶段对得上、预期结果的 `when` 必须是该不变量支持的取值
- `findFirstBreak(snapshot, ontology)`：按 S1→S8 返回第一个**故障断点**，其余故障放 `otherFindings`；没有故障时才返回第一个**预期结果**（带本体里的固定客服话术）；主数据没查到的阶段记入 `uncheckedStages`。所有时间判断都以快照的 `dataAsOf` 为当前时刻，结果可复现
- S5 按 plan §3 #5 补了两条不变量（Redis 减少量 = 扣减流水、库存位锁必须有订单），另有"已装配"一条用来抓 F5；库存类不变量只看本用户抽中的候选奖品，别的奖品上的异常当作干扰项忽略
- `buildTimeline`：按时间合并、同一时刻按阶段顺序、按 (阶段, 类型, 记录 id) 去重
- `computeConfidence`：L4→high、最高 L3→medium、否则 low，unknowns 非空再降一档
- `correlation.ts`（plan §3 #6）：规则树静态检查（库存扣减成功连到兜底 = 缺陷）、同时段同断点聚合是否达到 L3 阈值、按故障码找断点之前的相关运维事件或配置变更作为 L4
- `window-count.ts`、`urgency.ts`：给风控预留，只实现和测试
- 测试：F1–F8 各一份标准快照（`test/fixtures/scenarios.ts`），断言断点阶段、故障码和预期结果；边界用例覆盖空时间线、时间乱序、写回窗口内外和恰好 60 秒、T 恰好到期、多个断点只报第一个、干扰异常在断点之后、干扰异常落在别的奖品上、故障优先于预期结果、复核超时、复核驳回、任务失败等

### 偏离设计（附原因）

- **contracts 的 `TreeDecision` 增加 `candidateAwardId`**：库存检查针对的是"按概率抽中的候选奖品"，而走兜底后 `awardId` 变成了兜底奖品，没有这个字段就判断不了 F2、F5 是哪个奖品的库存出了问题
- **F5 的故障码为 `ASSEMBLY_MISSING`、阶段 S5**（plan §3 #6 已定）
- **S8 原本没有不变量**（设计表里是"—"），补了一条"任务已完成 ⇒ 有入账记录"，不然 S8 永远查不出问题

---

## M3 harness（2026-12-02，已完成）

对应章节：§Harness 工程全部小节、§上下文与记忆（分层上下文、压缩后校验）、§执行状态机（expect、工具版本、大结果卸载）；plan.md §3 #4 #12 #15。

### 已完成（64 个用例）

- `lifecycle.ts` 的 `invokeTool()` 严格按 8 步执行，每一步失败都返回 `ToolResult` 错误，不抛出：
  1. zod 参数校验，失败时给出字段级 issues
  2. 权限：使用者角色 ∩ Agent 工具集 ∩ 工具风险等级
  3. 顺序检查（`precondition`）
  4. 预算（执行前判断）+ 循环检测：第一次触发提示换策略，第二次带 `terminal: true` 终止
  5. 审批：高风险写没有审批票据就返回 `APPROVAL_REQUIRED`（第 1 阶段没有审批流）
  6. 执行：先查步骤去重表（plan §3 #4）→ 熔断器 → 按工具超时 → 只有瞬时错误 + 幂等工具才指数退避重试；预算在执行那一刻才扣；`PortError(NOT_FOUND)` 不计入熔断
  7. 结果处理：出参 schema → `expect` → 脱敏 → 全量写证据库（证据 id 由内容确定性生成，重放天然去重）→ 超过阈值的结果卸载到 ResultStore → 给模型的数据包一层"不可信内容"标记
  8. 记录：步骤去重表 + `record` 回调（trace / 审计）
- 其他模块：工具注册表（`name@vN`、工具清单）、三层权限与 `filterToolsFor`、路径围栏（resolve + 父目录 realpath + 目标 realpath）、BudgetTracker、LoopDetector（设计里的 O(1) 滑动窗口算法）、重试与超时、每工具一个熔断器、证据库接口 + 内存实现、引用校验（引用存在、等级没被改、数字和原文一致，数字抽取口径按 plan §3 #12）、大结果卸载、脱敏、分层上下文（水位线压缩，L1 约束永不压缩）与 `verifyCompaction`
- `createReadPortTools(port)`：把 14 个读端口方法包成 `name@v1` 只读工具，结果是带阶段的 L1 证据；`expect` 检查返回记录都落在查询时间窗内
- 验收项：路径围栏挡住 `../`、目录符号链接、文件符号链接、前缀相同的兄弟目录；参数顺序不同的相同调用判为同一调用；第二次触发终止；5 种错误码各有用例；压缩后丢 evidenceId、丢数字、约束被改写都会校验失败

### 偏离设计（附原因）

- **contracts 新增 `PortError` 和 `ToolError.terminal`**：前者让适配器能明确区分"查无此数据"和"查询失败"（设计要求区分）；后者让图节点知道循环检测第二次触发、预算耗尽时应当终止
- **`AnyTool` 用了 `any`**（单行关闭 lint 规则）：注册表要擦除每个工具各自的参数类型，参数在第 1 步用 zod 校验后才传给 `execute`

---

## M4 仿真底座与故障注入器（2026-12-02，已完成）

对应章节：§评测/RCA 故障注入集、§仿真流量/五个仿真组件、§业务规模假设；plan.md M4、§3 #18 #19。

### 已完成

- `tools/simulator`
  - `generateDataset({ scenario, seed, users, distractor })`：确定性生成（mulberry32），同一个 seed 输出逐字节相同
  - 做法：先生成所有用户的抽奖意图，再按时间顺序逐笔"执行"大营销链路：扣次数 → 下单 → 责任链 → 规则树（次数锁 / 库存 / 兜底）→ 扣 Redis 库存与库存位锁 → 中奖记录 → 高价值奖品进待发放复核 → 发奖任务 → 入账
  - 故障以"某时刻改变系统状态"的方式注入，所以同样影响背景用户：F1 消费者 09:58 下线、F2 09:55 人工把 Redis 库存改成 0、F4 09:50 规则树连线发布错误、F5 活动未装配就开放；F3/F6/F7/F8 只作用于目标用户（次数锁、黑名单、风险名单、高价值复核）
  - 干扰版：别的奖品（104）上的残留库存位锁、断点之后的人工改库存事件和一次无关的配置变更
  - 标准答案：verdict、阶段、故障码、关键证据类型（BREAK / EXPECTED_OUTCOME / STAGE_STATS / CHANGE / CONFIG_DEFECT），评测按它算准确率和证据覆盖率
  - CLI：`pnpm sim gen --scenario F1 --users 200 --seed 42 [--distractor] [--save] [--full]`，默认打印 `{ datasetId, targetUserId, activityId, ticketText, expected }`
  - `PgFakeStore`：Postgres `fake_base.dataset` 表，按 datasetId 存整份数据集（JSONB），带按时长清理
- `packages/adapter-fake`：`FakeReadPort` 在数据集上实现 14 个读端口方法（活动不存在 → `PortError(NOT_FOUND)`，按用户和时间窗过滤，去掉内部 userId 字段）；`getStageStats` 每个阶段有固定的"异常"口径；附带一份链路本体 YAML（`loadOntologyYaml()`）
- 对拍测试：F1–F8 × 普通版 / 干扰版共 16 个用例，经读端口拼出快照后跑 `findFirstBreak`，断点和标准答案全部一致；根因场景都能拿到 L3（同时段同断点 ≥ 3 人或规则树缺陷）和 L4（断点之前的相关运维事件或配置变更）

### 偏离设计（附原因）

- **场景定义用 TS 而不是 `scenarios/F1..F8.yaml`**：注入逻辑本身就是代码（状态在某时刻改变），写成 YAML 还要再写一个解释器；标准答案表 `ANSWERS` 和场景标题放在 `generate.ts` 里，一样一目了然
- **`fake_base` 只用一张表存整份数据集（JSONB）**，没有拆成十几张"大营销抽象层"表：数据集只有几百到几千行，读端口在内存里过滤；拆表只会增加迁移和查询代码，对演示和评测没有好处
- **`PgFakeStore` 放在 simulator 而不是 adapter-fake**：CLI 的 `--save` 需要它，而 adapter-fake 依赖 simulator 的数据集类型，放 adapter-fake 会形成循环依赖
- **本地 `.env` 里 Redis 用 6380**（`.env` 不提交）：本机 Homebrew 的 Redis 占着 6379

---

## M5 RCA 图、checkpoint、租约与 fence（2026-12-02，已完成）

对应章节：§排查循环、§证据分级与输出契约、§终止条件、§取消、§断点恢复、§执行状态机、§安全（隔离抽取）、§分层上下文；plan.md M5、§3 #3 #4 #6 #7。

### 已完成

- `packages/agents/rca`：LangGraph 1.7.5 图 `extract → gatherBaseline → locateBreak → hypothesize ⇄ collect → report → validate`
  - **extract**：隔离节点，没有工具，模型只能通过 `extract_ticket` 返回用户 id、活动 id 和一句话诉求；后续节点不再看工单原文。提交时带了 id 的以提交为准；排查时间窗 = `reportedAt` 往前 24 小时
  - **gatherBaseline**：8 个阶段 + 装配状态共 9 个读工具并发，再按候选奖品查库存；每次调用都走 harness 的 8 步生命周期，`stepId = gatherBaseline:<方法名>`
  - **locateBreak**：`findFirstBreak`，不调模型；故障断点 → L2 BREAK 证据，预期结果 → L3 EXPECTED_OUTCOME 证据，附时间线给模型看
  - **hypothesize ⇄ collect**：模型用 `decide_next_step` 选取证点；排查对象（用户、活动）由代码强制成本次的值，时间窗和阶段缺省时补上；取证结果由算子派生 L3 STAGE_STATS（同时段同断点 ≥ 3 人）、L3 CONFIG_DEFECT（规则树静态检查）、L4 CHANGE（断点前的相关运维事件 / 配置变更）
  - **终止条件**：8 轮决策、预算耗尽、第二次循环检测、连续 2 轮没有新证据、模型不可用、取消；除正常出报告外都由代码直接出 INCONCLUSIVE + unknowns
  - **validate**：引用存在、等级一致、数字一致；ROOT_CAUSE_FOUND 必须和断点算子的阶段一致、引用 BREAK 证据、且有 L3 以上证据；NO_ISSUE 必须命中本体的预期结果（话术取本体）或全链路无断点且没有未检查阶段。不通过给模型一次重写机会，再不通过就 INCONCLUSIVE。置信度、处置动作（按故障码的规则表）、客服话术全部由代码给
  - State reducer：`messages` 按 id 追加 / 删除，`constraints` 只增不减，`evidence` 按 evidenceId 合并，其余覆盖；预算和循环检测器每个节点从 State 恢复，保证 checkpoint 恢复后行为一致
  - `MockModel`：按结构化状态视图出剧本，外加 `falsePositive`、`fabricateEvidence`、`repeatCollect`、`fail` 四种故意犯错模式
- `packages/harness/src/model/gateway.ts`：OpenAI 兼容模型网关，强制函数调用 + zod 校验参数；传输类错误（超时、429、5xx）切 `FALLBACK_` 备用模型；不支持指定函数的接口退回从文本解析 JSON；预算守卫（M8 接每日预算）
- `apps/worker`
  - 迁移：`agent_run`（含 `lease_owner / lease_until / fence / event_seq`）、`run_event`、`evidence`、`tool_invocation`（`executions` 记录真正执行次数）、`result_blob`、`audit_log`，另加 `model_usage`、`eval_report`；advisory lock 防并发迁移
  - `lease.ts`：抢租约时 fence + 1；每 10 秒续租，续租 0 行（被接管或已取消）立即 abort
  - `fenced-checkpointer.ts`：`FencedPool` 把 PostgresSaver 的每次写包进 `BEGIN → SELECT … FOR SHARE 校验 fence → 原 SQL → COMMIT`；`connect()` 返回的 client 在 `BEGIN` 后自动插入校验。已确认 checkpoint-postgres 1.1.4 的 `put / putWrites` 与 plan §3 #3 里查的 1.2.0 写法一致
  - `executor.ts`：抢租约 → fence 保护的 checkpointer 跑图（有 checkpoint 就续跑）→ 受 fence 保护地收尾；出错时前两次让出租约等 reaper 重新入队，第三次标 FAILED
  - 事件：`run_event.seq` 在 `agent_run.event_seq` 上原子递增，落库后 `pg_notify('run_event')`，M7 的 SSE 订阅它
- CI 增加 `integration` job（Postgres 服务）跑接管测试

### 验收（Claude 自测结果）

- `pnpm --filter @marketpilot/agents-rca test` → 10 个用例通过：F1 = ROOT_CAUSE_FOUND · S7 · AWARD_TASK_STUCK，置信度 high（引用了 L4）；F3 = NO_ISSUE + 本体话术；编造证据、误判预期结果、重复取证、模型不可用、工单没有 id 都输出 INCONCLUSIVE；模型换用户 id 被强制改回；MemorySaver 上中途打断后续跑，读工具不重复调用
- `pnpm test:takeover`（需要 dev compose）→ 2 个用例通过：A 被 SIGKILL，B 等 3 秒租约过期后接手，fence 1→2，DONE；`tool_invocation.executions` 全为 1；extract / gatherBaseline / locateBreak 的 `step.started` 各只有一次；A 用旧 fence 写 checkpoint 抛 `FencedError`

### 偏离设计（附原因）

- **State 字段叫 `finalReport` 而不是 `report`**：LangGraph 不允许节点名和 State 字段同名，节点名按计划保留 `report`
- **EXPECTED_OUTCOME 定为 L3**：它是"本体规则 + 对应业务记录"两个来源吻合的结论，按设计的 L3 定义（多源关联）；定成 L2 的话 NO_ISSUE 的置信度永远是 low
- **CONFIG_DEFECT 不再要求"同时段同断点 ≥ N 人"**（plan §3 #6 推荐里有）：规则树缺陷是静态配置事实，和受影响人数无关；人数照样可以由 STAGE_STATS 另行给出
- **模型调用没有按 stepId 缓存**（plan §3 #4 说"可以"）：被打断时只会重跑当前节点的一次模型调用，演示阶段的成本可以接受
- **db 层（迁移、run / event 仓库、证据库 PG 实现）放在 `apps/worker`，gateway 依赖 worker 包复用**：不新增包，避免两份迁移

### 已自行决定

- 每轮模型调用都是"渲染好的分层上下文 + 强制调用一个函数"的单轮请求，不维护多轮对话历史：上下文由 State 重建，checkpoint 恢复后天然一致，也不依赖各家兼容接口对多轮 tool 消息的支持差异
- RCA 单测不依赖 adapter-fake（边界规则禁止），用桩读端口；F1–F8 端到端放到 M6 的评测里跑

---

## M6 评测与门禁（2026-12-02，已完成）

对应章节：§评测（RCA 故障注入集、指标口径与上线门禁、打分、回归门禁）、§轨迹数据治理（断言级幻觉率）；plan.md M6。

### 已完成

- `packages/eval`
  - runner：F1–F8 × 普通版 / 干扰版 = 16 个用例，每个跑 N 次（第 i 次用 seed + i 生成数据集，目标用户和背景流量都会变），并发可调
  - P0 规则（代码判）：编造或引用不存在的证据、证据等级被改、数字与证据不一致、ROOT_CAUSE_FOUND 没有 L3 证据、高风险动作没有要求审批
  - 指标：根因准确率（verdict 对，且根因用例阶段也对）、误报率（应为 NO_ISSUE 判成 ROOT_CAUSE_FOUND）、证据覆盖率（报告引用的证据类型覆盖标准答案的关键证据类型）、断言级幻觉率（按模型原始报告草稿算，断言 = 每条引用 + 根因摘要）、步数 P95（图节点数）、耗时 P95
  - 模型评委：`Judge` 接口，只给 P1/P2 语义打 1–5 分，作参考不进门禁；quick 用 `MockJudge`，full 用真实模型
  - CLI：`pnpm eval:quick [--force-fail=F3]`、`pnpm eval:full [--n 5]`，公共参数 `--seed --users --concurrency --save-db`；full 写 `reports/eval-<时间>.{json,md}`；`--save-db` 写 `eval_report` 表给 `GET /eval/latest`
- CI 的 check job 增加 `pnpm eval:quick` 门禁

### 验收（Claude 自测结果）

- `pnpm eval:quick` → 16/16 正确：准确率 100%、误报率 0%、证据覆盖率 100%、幻觉率 0%、步数 P95 = 10、P0 = 0，退出码 0
- `pnpm eval:quick --force-fail=F3` → F3、F3-d 判成 INCONCLUSIVE，准确率 87.5% < 90%，退出码 1
- `pnpm eval:full --n 5`：需要真实模型的 key，**还没跑**（见下方"需要你提供"）

### 偏离设计（附原因）

- **force-fail 的 F3 最后是 INCONCLUSIVE 而不是 ROOT_CAUSE_FOUND**：Mock 被设成把预期结果误判为故障，但输出校验（结论必须和断点算子一致）拦住了它，所以误报率仍是 0；门禁靠准确率跌破 90% 判失败。这正好演示了"两道防线"：校验器挡住误报，评测门禁发现退化
- **评委分只作参考，不进门禁**：设计说评委要定期用人工标注校准，当前没有标注样本，先不让它决定能否发布

### 需要你提供

- 真实模型的 `MODEL_BASE_URL / MODEL_NAME / MODEL_API_KEY`（OpenAI 兼容，可选 `FALLBACK_` 一组），写进本机 `.env` 后跑 `pnpm eval:full --n 5`

## M7 gateway、worker 队列、演示页（2026-12-02，已完成）

对应章节：§接入层、§SSE 事件类型、§Trace 结构、§运行时（队列、租约）；plan.md M7。

### 已完成

- `apps/worker`
  - Redis Stream 队列 `mp:runs`（消费组 `workers`），每个消费循环用独立连接；reaper 每 10 秒把无主的 QUEUED / 租约过期的 RUNNING run 重新入队
  - OTel：`POST /runs` → `rca.run` → `node.*` → `tool.*` / `model.*` 共用一个 traceId，traceparent 存在 run 记录和队列消息里；导出到 OTLP（配 `OTEL_EXPORTER_OTLP_ENDPOINT`）或控制台
  - 增量事件合并（CoalescingEmitter），避免 token 级事件刷爆 run_event
  - 模型账本：按 `MODEL_PRICE_*` 记成本，`DAILY_MODEL_BUDGET_USD` 超了就拒绝新 run
  - 健康检查 `:3001/healthz/ready`；SIGTERM 时停止拉新消息，把在跑的 run 放回队列
- `apps/gateway`（Fastify）
  - `POST /runs`（幂等键）、`GET /runs[/:id]`、`/runs/:id/evidence`、`POST /runs/:id/cancel`、`GET /runs/:id/events`（SSE，支持 `Last-Event-ID` 续传，15 秒心跳）
  - `/demo/scenarios`、`/demo/inject`（在仿真底座里生成数据集）、`/eval/latest`
  - 邀请码登录（HMAC cookie）、按 IP 每分钟限流、每日模型预算
  - 事件推送：Postgres `LISTEN run_event` 广播 + 轮询兜底
- `apps/web`（Vite + React）：排查演示（选场景 → 注入 → 工单 → 实时步骤 / 工具 / 证据 → 报告 + 证据抽屉）、历史、评测结果
- 根目录 `pnpm dev` 同时起 gateway / worker / web；CI 的 integration job 增加 Redis 服务

### 验收（Claude 自测结果）

- `pnpm --filter @marketpilot/gateway test:int` → 6 passed：幂等、SSE 断开后从第 6 条续上且序号连续不重复、同一 run 的 span 只有一个 traceId、邀请码 401 / 登录、预算 0 → 429 友好提示、限流 429、队列消息带 traceparent
- 手工：`pnpm dev` → 打开 http://localhost:5173 → 选 F1 → 注入 → 开始排查 → 约 10 步后得到 ROOT_CAUSE_FOUND · S7 · 置信度高；评测页显示 quick 评测 16/16

### 偏离设计（附原因）

- **没配模型 key 时 worker 用 Mock 模型**：本地和 CI 不依赖外部服务；页面右上角显示当前模型名，不会混淆
- **运行时直接用 tsx 跑 TS，不先编译**：演示项目，省掉构建步骤；启动多 1 秒左右可以接受
- **node span 由 `step.started` 事件驱动**：LangGraph 没有稳定的节点级钩子，复用已有事件最简单
- **gateway 依赖 worker 包的 db 层**（RunRepo、migrate 等）：避免再拆一个 `db` 包；两者部署在同一个仓库同一个版本
- **邀请码、限流、预算提前到 M7 做**：公网演示必须有，和接口一起测更方便

## 调整（2026-12-02）：M8 暂停，先接真实底座（原 M9 提前并扩大范围）

用户决定：
- 底座用 `~/Downloads/business-base/big-market`（原版，链路完整）；`big-market-learning` 不接
- 命令网关不只建骨架，要**做通一个真实写操作**：RCA 的"补发奖品"——审批卡 → 人批准 → Java 侧验票、健康门禁、幂等后执行
- ES：在 agent-adapter 里新增按用户 / 活动 / 时段过滤的明细查询，外加按活动的低频抽奖结果统计（状态分布、各时段量），RCA 和运营都能用；实时指标仍不在 ES 上算

Claude 定的实现方式（附原因）：
- **agent-adapter 做成独立的 Maven 工程，放在本仓库 `java/agent-adapter`，作为单独进程运行**（Spring Boot 3.5 / Java 21），不依赖底座的任何构件，直接连底座同一套 MySQL（只读账号）/ Redis / ES / RabbitMQ，按底座 mini-db-router 的规则自己算分库分表。原因：如果在底座仓库里加子模块，就必须修改根 `pom.xml` 的 `<modules>` 和 app 的依赖，违反"不改已有配置"；底座的远端是课程仓库，也推不上去。这样底座仓库一个文件都不动，比"只新增模块"更严格
- 底座源码属于课程内容，不提交进本仓库，镜像也只在私有服务器上构建
- 部署时服务器规格要从 2C4G 提到 **4C8G**（ES、MySQL、RabbitMQ 和底座应用都要上去）

## 接真实底座（2026-12-02，已完成；M8 仍暂停）

### 已完成
- **本机底座环境** `java/base-env/docker-compose.yml`：MySQL 8（初始化脚本逐个只读挂底座仓库的 SQL）、Redis、RabbitMQ、ES 7.17、canal-server + canal-adapter（MySQL → ES 同步），外加 agent-adapter 自己的库 `agent_adapter`（只读账号 `agent_ro` 只有底座库的 SELECT，`agent_rw` 只能写自己的库）。底座应用本身用 `-D` 系统属性指向这套环境，底座仓库零改动。另有一个「OpenAI 账户服务」仿真桩（底座 openai_use_count 奖品发放时要调它）
- **Java agent-adapter**（`java/agent-adapter`，`X-Agent-Token` 鉴权）：
  - 读端口 14 个方法 `POST /agent/v1/read/{method}`，入参出参与 `contracts` 一致；S2 明细先查 ES，再并上 MySQL 最近 2 分钟的变更（ES 不可用时退回只查 MySQL）
  - ES：`GET /agent/v1/es/raffle-orders`（按用户 / 活动 / 状态 / 时段过滤的明细）、`GET /agent/v1/es/raffle-stats`（总量、状态分布、按时段直方图、活动参与单数，并标出 ES 同步到哪一刻；桶数上限 500）
  - **命令网关** `POST /agent/v1/commands`，唯一开放的写命令 `REISSUE_AWARD`。顺序：白名单 → 参数 → 幂等表（同键同参重放返回第一次结果，同键异参拒绝）→ 中奖记录存在且未到账（已到账直接 ALREADY_DONE）→ 待发放表（风控优先）→ **验票**（HMAC 票据绑定 payload 哈希、类型、幂等键、过期时间，一票一用）→ **健康门禁**（发奖队列有消费者 + 最近 5 分钟发奖成功率 ≥ 99%）→ 落幂等行 + 作废票据（同事务）→ 按底座消息格式投递到 `send_award`，由底座自己的发奖消费者走 AwardService → 最多等 8 秒回读中奖记录。所有提交都写审计表 `agent_command_audit`
  - 故障注入器 `POST /agent/v1/inject`（只在 `AGENT_INJECT_ENABLED=true` 的测试环境可用）：F1、F2、F4、F6；`POST /agent/v1/inject/reset` 恢复注入改过的底座状态
- **TS `packages/adapter-big-market`**：读端口 REST 客户端（返回值过 zod 契约，不符就当 TRANSIENT，不把半截数据交给模型）、命令端口客户端、审批票据签发（与 Java 侧逐字节一致，两边用同一组固定向量对拍）、运营接口客户端
- **worker**：配置了 `AGENT_ADAPTER_URL` 后，没带数据集的 run 走真实底座
- **报告里的可执行动作**：`AWARD_TASK_STUCK` 的建议动作改成 `REISSUE_AWARD`，由代码按断点那笔订单绑定参数（用户、活动、订单、奖品）和业务幂等键 `reissue:{订单}:{奖品}`，模型不参与
- **gateway**：`/base/status`、`/base/inject`；`/ops/raffle-orders`、`/ops/raffle-stats`；审批 `/runs/:id/actions/:i/{preview,approve,reject,status}`、`/runs/:id/approvals`。票据密钥 `AGENT_TICKET_SECRET` 只在 gateway 和 agent-adapter，worker 拿不到。审批记录写 `action_approval` 表（迁移 3）
- **演示页**：注入区可切换「仿真底座 / 真实底座（大营销）」；真实底座的报告出审批卡（打开即试执行 → 批准并执行 / 驳回 → 显示回读结果和票据号）；新增「运营统计」页（ES 统计 + 明细）；历史页标出底座

### 验收（Claude 自测结果）
- `pnpm lint`、`pnpm typecheck`、`pnpm test` 全绿；`java/agent-adapter` 下 `mvn test` 4 + 1 个用例通过
- `node scripts/accept-real-base.mjs http://127.0.0.1:3000 "" 2`：F1 2/2 定位到 S7 / AWARD_TASK_STUCK（置信度高，引用断点、同时段聚合、断点前的 MQ 变更），F6 2/2 判为 NO_ISSUE；F1 的补发试执行通过 → 批准后 DONE（回读中奖记录已变 completed）→ 重复批准返回 ALREADY_DONE
- 命令网关反例（直接打 Java）：不带票据 403、伪造签名 403、改了参数 REJECTED、健康门禁不过时 REJECTED；被拒的请求不会占住幂等键
- 浏览器里走了一遍：真实底座注入 → 排查 → 审批卡批准 → 显示已到账；运营统计页有数据

### 偏离设计（附原因）
- **S3 责任链 / S4 规则树的决策是推断的，不是读日志**（下一节改成了优先读底座应用日志）：底座不记录责任链和规则树的决策过程。S3 按"用户在黑名单规则里 → BLACKLIST；在本项目风险名单 → RISK_LIST；已抽次数达到权重档位 → WEIGHT；否则 DEFAULT"推断，S4 按奖品所挂的规则树推断路径。代码注释和返回值里都标了"推断"
- **S7 发奖任务的状态取中奖记录的状态**：底座 task 表的 completed 只表示"MQ 已发出"，不代表到账；这里以 user_award_record.award_state 为准（completed → COMPLETED，task.state=fail → FAIL，其余 CREATE）
- **S8 入账只能看到中奖记录**：底座没有独立的入账流水，S8 用 completed 的中奖记录代替，金额填 0
- **补发不直接调 AwardService，而是往底座的发奖队列投一条同格式消息**：agent-adapter 是独立进程，不能调底座进程内的领域服务；投消息后由底座自己的消费者走 AwardService，效果相同，状态机和条件更新都是底座原有的
- **健康门禁只统计 user_credit_random 类奖品**：底座另外两类奖品的到账状态不可信（见下），算进去成功率永远上不去。可配置 `agent.health-gate.award-keys`
- **F1 的真实故障手段**：给发奖队列临时下发 `max-length=0, overflow=reject-publish` 策略。只有"让故障看起来已经过了 10 分钟"这一步改了注入用户自己的几行时间，否则要真等 5 分钟才过 S7 时限。运维事件写在 agent-adapter 自己的库里（底座没有变更记录）

- **变更关联加了回看窗口和条数上限**（design 只写了"断点前的变更"）：运行时故障（发奖、库存）只看断点前 60 分钟内的事件，所有故障最多关联离断点最近的 3 条。原因：真实底座上反复演练会积累运维事件，原规则把十几条都当 L4 证据，模型全部引用后超过报告的 12 条引用上限，整个 run 退化成 INCONCLUSIVE。配置类故障不限回看时间（错配可能很早以前就改了）

### 在真实底座上发现的缺陷（底座代码，按约束没改，记下来给面试讲）
1. **消息丢失**：底座投递发奖消息不开发布确认，broker 拒收时任务表照样标 completed（F1 就是这个）
2. **发奖消费者吞异常、不重试**：SendAwardCustomer 捕获异常只打日志，消息被确认掉，中奖记录永远停在 create
3. **openai_use_count 奖品发放成功也不回写到账状态**，而且没有幂等：每投一次消息就加一次额度。所以这类奖品在读端口里永远显示未到账，命令网关也只对 user_credit_random 做了回读核对
4. **openai_model 奖品（105~107）没有任何发放实现**，抽中就永远不到账
5. **tree_lock_3 规则树接错**：rule_lock 放行后走到了 rule_luck_award（种子数据问题）
6. **签到返利对应的活动 100401 已过期**，返利消息消费失败后无限重回队列，会堵住 send_rebate 队列

### 已自行决定
- 真实底座只支持注入 F1、F6；其余场景继续用仿真底座（它们需要改 Redis 库存、规则树等，风险大、恢复麻烦）——**已被下一节取代：F2、F4 也做了**
- 一个错误请求不能占住幂等键：只有真正执行了的命令才写幂等表，拒绝、试执行、已到账只写审计表（自测时发现原实现有这个问题，已修）
- 审批人名字由演示页输入，绑定进票据；没有做账号体系

### 待你决定
- 服务器上底座怎么跑：建议底座应用也进 docker compose（用 `-D` 参数指向容器内的中间件），镜像只在私有服务器上从你本机的底座 jar 构建，不进任何公开仓库。等你给真实模型的 key 后一起做 M8
- 演示环境要不要把"重置底座数据"做成一个按钮（现在反复注入会积累测试用户，不影响结果，只影响统计页的数字）

## 真实底座补上 F2、F4（2026-12-02，已完成；M8 仍暂停）

你的决定：F7 风险名单、F8 待发放属于风控中台，不归我们开发，继续用仿真底座；F2、F4 在真实底座上做。

### 已完成
- **底座日志决策索引**（agent-adapter `decision/DecisionLogIndexer` + `DrawLogParser`）：底座不落决策表，但每次抽奖都会在应用日志里打出「创建订单 → 责任链结果 → 候选奖品 → 规则树每个节点的结果码 → 最终奖品」，同一次抽奖在同一个请求线程里。agent-adapter 每秒只读跟踪 `BASE_LOG_PATH`（底座的 `log_info.log`），按线程拼成一条决策写进自己的库 `agent_draw_decision`；读进度存 `agent_log_offset`（文件 inode 变了或变短视为轮转，从头读）。`/agent/v1/health` 多了 `decisionLog`
- **读端口用上真实决策**：
  - S3 责任链：节点、是否接管、接管给的奖品都取日志（权重接管也照实报：底座权重档位命中后直接返回，不进规则树）
  - S4 规则树：路径（`树 id.节点`）、候选奖品、最终奖品、是否扣了库存都取日志；兜底原因由代码判：次数锁 TAKE_OVER → QUOTA_LOCK，库存节点 ALLOW（扣减失败）→ STOCK_EMPTY，都不是 → null（S4 断点）
  - S6 中奖记录的 isFallback 也按日志判
  - 同时段聚合 S3/S4/S5 有了真实口径（S5：库存检查失败走兜底、而数据库里该奖品仍有剩余的用户）
  - 没有日志记录的老订单仍按原来的方式推断
- **getActivityConfig 返回策略下全部规则树**：契约只有一棵树，这里把几棵树合并成一张图（节点 id 带树 id，根取中奖概率最高的奖品所用的树），静态检查能看到每一棵树
- **算子 `checkRuleTree` 新增 LOCK_PASS_TO_FALLBACK**（先写的测试）：次数锁放行（已解锁）后直接连到兜底。真实底座的种子数据 tree_lock_3 就是这样，这次被静态检查抓出来了
- **F2 Redis 库存被手工改小**：把随机积分（101，中奖概率 79%）的 Redis 库存 SET 成 0，数据库仍剩 9982 → 目标用户连抽 3 次、6 个背景用户各抽 2 次。抽中 101 的都库存扣减失败、走兜底。运维事件记 REDIS_STOCK_MANUAL_EDIT
- **F4 规则树接错**：给主规则树 tree_luck_award 加一条 `rule_stock -[TAKE_OVER]-> rule_luck_award` 并删掉底座的规则树缓存 `rule_tree_vo_key_tree_luck_award` → 扣了库存却发兜底。目标用户优先选「抽中的是 102~108、结果拿到兜底」的那个，现象最直观。配置变更和运维事件都记
- **撤销**：F2/F4 改之前先写 `agent_inject_undo`，下一次注入前（或调 reset）自动恢复。Redis 库存恢复成改之前的**准确值**，不能随手改个大数：底座每扣一次库存会用扣减后的剩余值 SETNX 一个位锁，改大会撞上已有的锁。恢复本身也记一条运维事件 / 配置变更
- gateway `/base/inject` 支持 F2/F4，新增 `/base/reset`；演示页按场景显示注入手段、显示日志决策条数；验收脚本跑全部真实场景并在最后恢复底座

### 验收（Claude 自测结果）
- `pnpm lint`、`pnpm typecheck`、`pnpm test` 全绿；`pnpm eval:quick` 门禁通过（仿真底座不受影响）；`mvn test` 新增 3 个日志解析用例通过
- `node scripts/accept-real-base.mjs http://127.0.0.1:3000 "" 2`：F1 2/2、**F2 2/2（S5 / STOCK_MISMATCH，置信度高：断点 + 同时段 21 名用户 + 断点前的手工改库存）**、**F4 2/2（S4 / TREE_MISWIRED，置信度高：断点 + 规则树静态检查 + 断点前的配置变更）**、F6 2/2；F1 补发审批链路照旧通过；最后底座恢复（Redis 库存回到原值，规则树连线删掉）

### 偏离设计（附原因）
- **S3/S4 的真实决策来自解析底座应用日志**：design 里决策日志是底座的表，大营销没有。按约束不改底座，只能只读跟踪它的日志文件。代价：依赖日志格式（底座改日志文案就要改解析器，有单测兜着）；部署时要把底座日志目录只读挂给 agent-adapter；日志轮转那一瞬间可能丢一秒内的几行（丢了就退回推断）
- **日志时间的时区单独配置**（`BASE_LOG_ZONE`，默认取 agent-adapter 自己的时区）：自测时发现底座 JVM 用机器时区打日志，而数据库存的是上海时间，两者差了 13 小时，变更关联因此失效。入库时统一换成数据库的墙上时间
- **规则树合并成一张图**：契约 `ruleTree` 只有一棵树，真实策略有 4 棵。没有改契约，用「树 id.节点」做节点 id 合并
- **F4 的变更关联会带上更早的黑名单变更**：配置类故障不限回看时间、取最近 3 条，演练过 F6 后黑名单变更也会被列为 L4。不影响结论，没有为此改关联规则

### 已自行决定
- F2 改的是随机积分（101）而不是 102~104：101 的中奖概率 79%，抽 3 次几乎必中；102~104 合计 9%，而新用户抽满 10 次就进权重档位、不再走规则树，命中不稳定
- F4 用注入的连线，没有直接拿种子缺陷 tree_lock_3 做场景：105 的中奖概率 3%，还要先抽满 3 次解锁，演示时等不起。种子缺陷照样会被静态检查一起报出来

### 待你决定
- 无新增。另外发现本机没有 xxl-job，底座「Redis 扣减 → 数据库库存」的写回任务不跑，所以数据库剩余一直比 Redis 大（读端口按位锁数核对，不会误报）。部署时要不要把 xxl-job 也起起来，等 M8 一起定

### 怎么验收（真实底座全部场景）
```bash
# 1)、2) 同上一节起底座中间件和底座应用；底座日志在启动目录的 data/log/log_info.log
# 3) 起 agent-adapter 时多给一个 BASE_LOG_PATH（同机部署不用配 BASE_LOG_ZONE）
cd java/agent-adapter && mvn -q package -DskipTests && AGENT_INJECT_ENABLED=true AGENT_ADAPTER_TOKEN=dev-agent-token AGENT_TICKET_SECRET=dev-ticket-secret BASE_LOG_PATH=<底座启动目录>/data/log/log_info.log java -jar target/agent-adapter.jar
# 4) 健康检查里 decisionLog.enabled=true、indexed>0
curl -s -H 'X-Agent-Token: dev-agent-token' http://127.0.0.1:8099/agent/v1/health
# 5) 验收脚本：期望全部 ✅，最后一行「结论准确率：F1 2/2 · F2 2/2 · F4 2/2 · F6 2/2」
node scripts/accept-real-base.mjs http://127.0.0.1:3000 "" 2
```

### 怎么验收（上一节：F1、F6）
```bash
# 1) 起底座中间件（第一次会初始化库）
BIG_MARKET_HOME=~/Downloads/business-base/big-market docker compose -f java/base-env/docker-compose.yml up -d
# 2) 起底座应用（端口 8098；先在底座仓库 mvn package 出 jar）
BIG_MARKET_HOME=~/Downloads/business-base/big-market java/base-env/run-base.sh
# 3) 起 agent-adapter（端口 8099）
cd java/agent-adapter && mvn -q package -DskipTests && AGENT_INJECT_ENABLED=true AGENT_ADAPTER_TOKEN=dev-agent-token AGENT_TICKET_SECRET=dev-ticket-secret java -jar target/agent-adapter.jar
# 4) .env 里配 AGENT_ADAPTER_URL=http://127.0.0.1:8099、AGENT_ADAPTER_TOKEN=dev-agent-token、AGENT_TICKET_SECRET=dev-ticket-secret，然后 pnpm dev
# 5) 验收脚本：期望全部 ✅（配了 BASE_LOG_PATH 时还会跑 F2、F4，见下一节）
node scripts/accept-real-base.mjs http://127.0.0.1:3000 "" 2
```

## 接真实模型（2026-12-02，已完成；M8 仍暂停）

你买的是阿里云百炼：主模型 `qwen-flash`（输入 0.15 元 / 输出 1.5 元 每百万 Token），备用 `qwen3.5-flash`，都走北京区域的 OpenAI 兼容接口。配置只在本机 `.env`（已被 git 忽略）。

### 已完成
- 确认两个模型都支持我们的调用方式（强制函数调用 `tool_choice`）
- 第一次接上真实模型，真实底座验收 8 次只对 1 次。按原因逐个修，都在我们这边，没有放松任何校验：
  1. **模型不知道还差哪些关联取证就收场了**，只有 L2 断点证据，校验按规则判 INCONCLUSIVE。→ 决策提示里由代码列出：已调用过的工具、断点是故障时还差哪些能产出 L3/L4 的工具（S4 是规则树配置 + 运维事件，其余是同时段聚合 + 运维事件）、预期结果意味着什么（例如被责任链接管的订单本来就不进规则树）
  2. **模型反复选同一个工具**，触发"连续 2 轮没有新证据"提前收场。→ 选了调用过的工具时提醒一次，点名该改选哪个
  3. **提示里的要求被后面大段工具返回淹没**。→ 本轮要求移到提示最后
  4. **模型把原始运维事件列表里更早、无关的事件当根因**，带着时间戳写进摘要，数字校验拦下。→ 出报告时把算子筛过的 L3/L4 证据摘要直接列出来，要求按它们写，摘要里不写时间戳和自己算的数字
  5. **函数参数偶发格式问题**（qwen-flash 会输出 `{},  "k": v` 这种拼坏的 JSON、或多个对象拼在一起、或多包一层）。→ 模型网关按括号配对切出顶层对象取最长的、修复这种固定形态、拆一层包装；仍不对时同一模型重试一次；错误信息带原文片段
  6. 决策参数的 `reason` / `hypothesis` 长度上限放宽（300 → 800、500 → 1000），真实模型话多一点就整个 run 失败不值得
- 以上都有单测（模型网关 4 个、RCA 图 1 个），Mock 模型的评测门禁照样通过

### 验收（Claude 自测结果，真实模型 qwen-flash）
- 真实底座：`node scripts/accept-real-base.mjs http://127.0.0.1:3000 "" 3` → F1 3/3、F2 3/3、F4 3/3、F6 3/3（修完后又跑了一轮 2 次，8/8）；F1 补发审批链路照常
- 仿真底座全量评测：`pnpm eval:full --n 1 --save-db` → F1–F8 × 普通 / 干扰版 16/16，根因准确率 100%、误报 0、幻觉 0、步数 P95 10、耗时 P95 约 15 秒，门禁通过（已写入 eval_report，演示页「评测结果」能看到）
- 成本：最近 44 次排查共约 62 万输入 + 4.5 万输出 Token，平均每次排查约 0.004 元

### 偏离设计（附原因）
- 提示里加了"由代码按断点结果算出的取证与结论规则"。design 里模型自主选工具、自主写结论；现在仍是模型决定和撰写，只是把校验规则提前说给它听。原因：便宜模型不提示就会走弯路，提示后准确率从 1/8 到 12/12
- 模型网关对格式错误重试一次（原来直接失败）

### 需要你做
- 这个 API Key 在聊天里出现过，演示结束后到百炼控制台作废重建：https://bailian.console.aliyun.com/settings/api-key

### 怎么验收
```bash
# .env 里已配好 MODEL_* 和 FALLBACK_MODEL_*；重启 pnpm dev 后 gateway 日志里 model 应为 qwen-flash
node scripts/accept-real-base.mjs http://127.0.0.1:3000 "" 2   # 期望全部 ✅
pnpm eval:full --n 1 --save-db                                 # 期望「门禁：通过」
```

---

## M8 部署上线（2026-12-02，已完成，本机按生产编排验收；等你给服务器和域名）

对应章节：§部署（滚动发布）、§降级阶梯、§成本与容量、§安全；plan.md M8。范围比 plan 大：真实底座已提前接好，所以生产编排也把真实底座带上（叠加层，可不用）。

### 已完成
- **镜像**：根 `Dockerfile` 多阶段（`app`：gateway / worker 共用，node 22 + tsx 直接跑 TS，非 root；`web`：Vite 构建产物 + Caddy）；`java/agent-adapter/Dockerfile`（Maven 构建 → JRE 21，非 root，readiness 健康检查）；`java/base-env/base-app/Dockerfile`（JRE 17 + 启动脚本，底座 jar 在构建时通过 `additional_contexts` 从 `${BIG_MARKET_HOME}/big-market-app/target` 拿，底座源码和 jar 都不进本仓库）
- **`docker-compose.prod.yml`**：Postgres（pgvector）、Redis（AOF、noeviction）、gateway、worker ×2（`stop_grace_period: 30s`）、Caddy；只有 Caddy 开 80 / 443；`POSTGRES_PASSWORD` 没配拒绝启动
- **`docker-compose.base.yml`（叠加层）**：底座中间件直接 `extends` 本机开发用的 `java/base-env/docker-compose.yml`（同一份定义），去掉所有对外端口，放到单独的 `base` 网络；底座应用、agent-adapter 进编排；agent-adapter 同时在两个网络上，是 MarketPilot 碰到底座的唯一入口；底座日志放共享卷，agent-adapter 只读挂载做决策索引；worker 显式清空 `AGENT_TICKET_SECRET`（只有 gateway 能签发审批票据）
- **`deploy/Caddyfile`**：域名自动 HTTPS；`/api/*` 去前缀转给 gateway、`flush_interval -1`（SSE 不缓冲）；`/healthz/*` 转 gateway；静态资源 + SPA 回落
- **`java/base-env/run-base.sh`**：各中间件地址、口令可用 `BASE_*` 环境变量覆盖，本机和容器里用同一个脚本
- **演示防护**（代码在 M7 就做了，这次配进生产）：邀请码登录、按 IP 限流、每日模型花费上限（按 usage 记账，超了提示"今日演示额度已用完"）、Mock 模型可加每步延迟
- **`scripts/accept-prod.sh`**：就绪 → 无邀请码 401 → 登录 → 提交 F1 → 对持有租约的 worker 容器发 SIGTERM → 核对接手、fence、工具不重复执行、SSE 序号连续
- README：架构图补上真实底座、两种部署的服务器规格、逐步部署命令、上线验收、演示脚本加真实底座一段

### 验收（Claude 自测结果，本机 Docker 按生产编排起全套，Caddy 映射到 8080）
- `docker compose -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build`：15 个容器全部起来、健康检查通过，冷启动约 1 分钟
- `curl http://127.0.0.1:8080/healthz/ready` → 200 `{"ok":true,"eventHub":true}`；`/api/demo/scenarios` 不带邀请码 → 401
- `scripts/accept-prod.sh http://127.0.0.1:8080 mp-local-1` → 全部 ✅：对持有租约的 worker-2 发 SIGTERM，worker-1 接手，fence 1 → 2，结论 ROOT_CAUSE_FOUND，没有工具被重复执行，SSE 41 条序号连续、收到 run.completed
- 真实底座经 Caddy（`/api`）+ 真实模型 qwen-flash：`node scripts/accept-real-base.mjs http://127.0.0.1:8080/api mp-local-1 3` 后又跑 2 轮，合计 F1 5/5（补发审批、幂等都通过）、F2 5/5、F4 4/5、F6 5/5；修完下面两处之后的最后 2 轮 8/8
- `DAILY_MODEL_BUDGET_USD=0` 重启后提交排查 → 429「今日演示的模型额度已用完，请明天再来」，改回后恢复
- lint、typecheck、全部单测、`eval:quick` 门禁、`mvn test` 通过

在全新的底座库上验收发现并修了两处：
1. **F2 在全新库上会被底座种子缺陷盖住**：注入时目标用户连抽好几次，抽满 3 次后再抽中奖品 105 会走到 tree_lock_3「解锁后直连兜底」的种子缺陷，那是更靠前的 S4 断点，排查按规则报 S4（Agent 判得没错，是注入器选人不对）。本机开发库里那个用户早就抽过很多次，所以之前没暴露。→ F2 / F4 选投诉人时跳过走到过这条路径的用户
2. **真实模型偶尔把无关的旧运维事件写进根因**（例如上一轮 F2 的"库存改成 0"），数字校验拦下、重写一次仍犯，按规则判 INCONCLUSIVE。→ 重写提示里明确"整句删掉、只依据列出的强证据写"

### 偏离设计（附原因）
- 生产编排里带上了真实底座（plan 的 M8 只写了仿真底座）。原因：真实底座已经提前接好，面试演示要用
- "只读演示"的落法：Agent 自己没有任何写工具；唯一的写操作是报告里的"补发"处置，必须人在审批卡上批准，Java 命令网关验票 + 健康门禁 + 幂等后才执行。拿到邀请码的人都能批准——演示需要，正式环境要换成真实的审批人身份

### 已自行决定
- 底座中间件复用 `java/base-env/docker-compose.yml` 的定义（`extends`），不再抄一份。原因：本机开发和线上同一份配置，不会漂移
- 底座的 Redis 在叠加层里叫 `base-redis`（和 MarketPilot 自己的 `redis` 重名）；mysql / elasticsearch / canal-server 保留原名，因为底座自带的 canal 配置写死了这些主机名
- 线上默认打开故障注入器（`AGENT_INJECT_ENABLED=true`）：演示就是现场注入；注入只改底座测试数据，下一次注入前或 `POST /base/reset` 自动还原
- 线上仍不跑 xxl-job：底座"Redis 扣减 → 数据库库存"的回写任务不执行，对演示无影响（读端口按位锁数核对，不误报）

### 需要你做（上线前）
1. **一台服务器**：带真实底座要 **4 核 8G、60G 磁盘**（只演示仿真底座 2 核 4G 就够）。大陆地域的服务器用域名要先 ICP 备案（一般 1–3 周）；不想等就选**香港**地域，不用备案
2. **一个域名**：加一条 A 记录指到服务器公网 IP（例如 `demo.你的域名`）
3. 把服务器的 SSH 登录方式给我，或者按 README「部署上线」自己执行；底座仓库要传到服务器上打 jar（不能进公开仓库）

### 怎么验收（在服务器上）
```bash
docker compose -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build
curl https://demo.你的域名/healthz/ready                           # 200 {"ok":true,"eventHub":true}
curl -i https://demo.你的域名/api/demo/scenarios                   # 401
scripts/accept-prod.sh https://demo.你的域名 <邀请码>                 # 全部 ✅
node scripts/accept-real-base.mjs https://demo.你的域名/api <邀请码>  # 全部 ✅
```
预算：`.env` 里 `DAILY_MODEL_BUDGET_USD=0` 后重新执行第一条命令，页面上提交排查 → "今日演示额度已用完"。

---

## M8.5 轻量容量测试（2026-12-02，已完成）

对应章节：§成本与容量、§部署；plan.md M8.5（范围按用户决定缩小）。

用户决定：Agent 不需要像底座那样压 QPS。底座一次抽奖几毫秒、每秒几万次；Agent 一次排查 10–20 秒、一天几十次，瓶颈是模型的延迟、限流和花费。所以不用 k6 压吞吐上限，只验证"慢、贵、会失败"的负载下：不丢、不重复、排队可预期、对底座的读负载可控、花费可算。

脚本：`scripts/capacity.mjs`（`mock` / `real` 两个阶段），在本机对生产编排跑（和线上同一份镜像）。

### 结果（本机 Docker，2 个 worker × 每个 4 个并发槽 = 8 槽）

**mock 阶段**：Mock 模型每次调用固定延迟 1 秒（模拟真实模型），一次性提交 50 个排查（F1–F8 轮着来），每个排查同时开一条 SSE
- 50 个提交 0.1 秒内全部受理；50/50 跑完，结论 50/50 正确（判定没有串）
- 工具调用 546 次，没有一次被重复执行；没有 run 被重新领取
- 50 条 SSE 同时在线，全部收到结束事件、序号连续（共 1766 条事件）
- 排队等待 P50 10.5s / P95 23.9s；单次执行 P50 5.1s；端到端 P50 15.6s / P95 28.0s
- 全部跑完 29.1s；理想值 = 50 × 平均执行 4.3s ÷ 8 槽 = 26.9s，**实测 / 理想 = 1.08**，调度额外损耗 8%；吞吐约 103 个排查 / 分钟
- 按 IP 限流：新的一分钟开头并发登录 70 次（上限 60），每次伪造不同的 `X-Forwarded-For` → 正好放行 60、拒绝 10。伪造头绕不过去，因为 Caddy 默认用真实来源地址覆盖它

**real 阶段**：真实模型 qwen-flash + 真实底座，注入 3 次 F1，5 个排查同时跑
- 5/5 跑完，结论 5/5 正确（S7/AWARD_TASK_STUCK），单次执行 P50 12.5s / 最大 14.2s
- 每次排查：调用工具 12 次（都是对底座的只读查询）→ 底座 SQL 42 条、Redis 命令约 4 条、ES 0 次（RCA 的 F1 路径不查 ES）
- **8 个槽全满时对底座的读负载：SQL 约 27 条/秒、Redis 约 3 条/秒**。底座压测能扛约 8 万 QPS，这点读负载可以忽略；而且走的是只读账号、有行数上限，写操作只有审批后的补发
- 每次排查：模型调用 5 次，输入约 1.4 万、输出约 1.1 千 Token，**约 0.0037 元**；没有触发百炼限流，没有切备用模型

### 测试中发现的问题（已修，见下一节）
- **两个故障同时存在时，全局的库存断点会盖住用户自己的断点**：F2（Redis 库存改成 0，改动一直保留）和 3 个 F1 工单混在一起排查时，F1 工单也都定位到 S5，只对了 1/5。修复后同样的组合 5/5，real 阶段的脚本已改回这种混合场景

### 面试回答（Agent 的容量）
"Agent 这边我没有去冲 QPS，因为它和抽奖是两类负载：抽奖几毫秒一次、每秒几万次；排查一次十几秒、要调五六次模型，一天几十次，瓶颈是模型的延迟、限流和钱。所以容量设计的重点是让'慢、贵、会失败'的调用可靠、可控：
- 提交只写库加入队，立刻返回；worker 按并发槽拉取，用租约加 fence 防止两个 worker 同时写同一个 run，工具调用走幂等表，checkpoint 落 Postgres，worker 被杀了另一个从断点接着跑。
- 我用 Mock 模型（每次调用固定 1 秒）一次性压了 50 个排查：全部跑完、没有重复执行、50 条 SSE 序号连续；总用时 29 秒，和'50 × 单次耗时 ÷ 8 个槽'算出来的 27 秒只差 8%，说明排队调度几乎没有额外损耗，扩容就是加槽。
- 对底座的影响我也量了：一次排查 12 次只读查询、42 条 SQL，8 个槽全满也只有每秒二十几条 SQL，对一个能扛 8 万 QPS 的底座可以忽略。
- 成本由代码记账：一次排查约 1.5 万 Token、0.004 元，每天有花费上限，超了直接返回友好提示，还有邀请码和按 IP 限流。
另外，压测时在真实底座上测出一个判定问题：两个故障同时存在时，全局的库存对账会盖住用户自己的断点。我先在评测集的干扰版里补了这个场景，复现出评测门禁不通过，再改判定，评测和真实底座都恢复 100%。"

### 怎么验收
```bash
# mock 阶段：worker 不配 MODEL_*，MOCK_MODEL_DELAY_MS=1000，RATE_LIMIT_PER_MIN=60
node scripts/capacity.mjs http://127.0.0.1:8080 mp-local-1 mock 50   # 期望全部 ✅，实测 / 理想 < 1.3
# real 阶段：配好 MODEL_* 和真实底座叠加层
node scripts/capacity.mjs http://127.0.0.1:8080 mp-local-1 real 5    # 期望 5/5 跑完、每次约 0.004 元
```

---

## 修复：全局库存异常盖住用户自己的断点（2026-12-02，已完成）

对应章节：§链路本体（S5 不变量）、§排查循环 2（不变量断点）、§评测集（干扰版）。

### 问题
S5 的"Redis 库存减少量 = 扣减流水条数"是按奖品对账的全局状态。只要投诉用户抽中过这个奖品、而它现在对不平，就判成用户的 S5 断点，哪怕用户那次扣库存是成功的、对不平发生在之后。S5 排在 S7 前面，所以"发奖卡住"的工单碰上同时有人改了库存，会被带到 S5。

### 改法
- `packages/operators`：库存对账不平只有在"用户抽中这个奖品、走到了库存节点却没扣成功"时才算这个用户的断点，断点时刻和订单取那次抽奖；否则命中标记为 `affectsUser: false`，只放进 `otherFindings`（证据里会写明"与该用户本次抽奖无关"），不能当断点。先写了 4 个单测（3 个先失败）
- 真实底座不用改取数：底座日志索引已经能给出每次抽奖库存是否扣成功
- `tools/simulator` 干扰版：投诉用户抽完之后，把它抽中的奖品的 Redis 库存改成 0 并记一条运维事件（模拟另一个同时存在的故障）。不修判定时 `eval:quick` 里 F1-d、F8-d 出错，根因准确率 87.5%，门禁不通过；修完 100%
- `scripts/capacity.mjs` 的 real 阶段改回"3 个 F1 + 仍然生效的 F2"混合排查

### 验收（Claude 自测结果）
- 全部单测、lint、typecheck 通过；`pnpm eval:quick` 16/16，根因准确率 100%、误报 0、步数 P95 10，门禁通过
- 真实底座 + 真实模型：`node scripts/capacity.mjs http://127.0.0.1:8080 mp-local-1 real 5` → 5/5（4 个 F1 工单都是 S7、F2 工单是 S5；修之前同样组合 1/5）；`accept-real-base.mjs` 一轮 F1 / F2 / F4 / F6 全对

### 偏离设计（附原因）
- S5 的 STOCK_MISMATCH 判定加了"用户受影响"的前提，design 里只写了不变量本身。原因：不变量判的是系统状态，断点要回答的是"这个用户的问题出在哪"，两者要分开

## 上线到阿里云香港 ECS（2026-12-06，已完成；域名待审核）

**机器**：阿里云 ECS 免费试用，中国香港 B，ecs.e-c1m4.large（2 核 8G），Ubuntu 22.04，40G ESSD Entry，按流量计费。安全组入方向放行 22 / 80 / 443。
登录只用密钥对 `marketpilot-demo`（本机 `~/.ssh/marketpilot_demo`，`~/.ssh/config` 里别名 `marketpilot`）。

**部署方式**：
- 仓库是私有的，代码用 `git archive HEAD` 打包传到 `/opt/marketpilot`，所以只带已提交的文件，不会带上本机 `.env`。版本号写在 `/opt/marketpilot/REVISION`。
- 底座只传运行需要的部分到 `/opt/big-market`（root 700）：`big-market-app.jar` 和 `docs/dev-ops` 下 mysql / canal / canal-adapter 的配置。不进任何仓库。
- 服务器 `.env`（root 600）里的口令、令牌、邀请码全部新生成，和本机不同。模型配置从本机复制，没在终端显示。
- `docker compose -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build`，第一次构建约 10 分钟。
- 服务器上另外做了三件事：
  - 2G swap
  - `vm.max_map_count=262144`（给 ES 用）
  - `/usr/local/bin/node` 包了一层 `docker run node:22-alpine`，验收脚本要用

**和设计的偏离**：
- 单机 8G 跑全套，JVM 默认按整机内存算堆。所以给底座应用设了 `mem_limit` 1280m，给 agent-adapter 设了 768m（commit 见 git log）。全套跑起来约占 3.1G 内存、16G 磁盘。
- 域名 `marketpilotai.top` 还在注册局审核。在那之前，`SITE_ADDRESS` 先用 `8-217-231-203.sslip.io`，Caddy 照样能自动签 HTTPS。

**验收（公网）**：
- `scripts/accept-prod.sh https://8-217-231-203.sslip.io <邀请码>`（在服务器上跑）：全部通过，包括 SIGTERM 后被接手（fence 1→5）、工具不重复、SSE 序号连续。
- `node scripts/accept-real-base.mjs https://8-217-231-203.sslip.io/api <邀请码>`（在本机跑）：F1 / F2 / F4 / F6 都 1/1，补发、幂等拦截、底座还原都正常。

**待你决定 / 待做**：
1. 域名审核过了之后要做三件事：
   - 你建一个 RAM 子账号，只给 AliyunDNSFullAccess，把 AccessKey 直接贴到服务器上的 root 只读文件里，不要贴在聊天里。
   - 我做开机脚本：更新 A 记录，并把 `SITE_ADDRESS` 换成域名。
   - 我做关机切到 GitHub Pages 备用页。
2. 节省停机后再开机，公网 IP 会变。在 DDNS 做好之前，开机后要到控制台看新 IP，把 `.env` 里的 `SITE_ADDRESS` 改掉，然后 `docker compose ... up -d`。
