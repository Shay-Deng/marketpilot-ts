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
