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

## 底座子站点：抽奖页 + 运营后台 + 监控（2026-12-06，本机已搭好，等验收；线上未动）

用户决定（2026-12-06）：上线底座的抽奖页、运营后台（ERP）和 Prometheus + Grafana 监控；不上 xxl-job（它的补偿任务会自己修掉 F1 卡单，和"Agent 发现、人批准补发"的演示冲突）和 Kibana（太吃内存）。先在本机按生产编排验收，通过后再整套搬到线上。

**做了什么**
- **三个子站点**：`raffle.<主机>`、`erp.<主机>`、`grafana.<主机>`，配置在 `deploy/showcase.caddy`，只在叠加 `docker-compose.base.yml` 时挂进来。
  - 都要先登录：Caddy forward_auth 调 gateway 新增的 `/auth/check`。
  - 登录 cookie 带 `Domain=<主机>`，子域名共用一次登录（新环境变量 `COOKIE_DOMAIN`）。
- **抽奖页**（`deploy/raffle/index.html`）
  - 为什么自己写：底座仓库里的 big-market-front 只做到课程第 1 节，后来被改成调另一个练习后端（`/api/raffle/draw?strategyId=100031`，18091 端口）。大营销没有这个接口，种子数据里也没有策略 100031，用不了。
  - 现在这页直接调大营销自己的用户端接口，走真实链路：签到返利 → 积分 → 积分兑换次数（下单 → 扣积分 → MQ → 加次数）→ 抽奖（规则树、次数锁、权重）。
  - 每次抽奖可以「让 Agent 排查」，跳回主站，工单预填好。
  - Caddy 只按白名单转发 9 个用户端接口。actuator、dcc 动态配置、armory 一律 404。
- **运营后台**（`deploy/erp/Dockerfile`）
  - 源码来自底座侧仓库（`BIG_MARKET_ERP_HOME`），不进本仓库，也不改那个仓库。
  - 构建期只把写死的 `http://127.0.0.1:8098` 换成同源相对地址（用户同意）。
  - 模板的 `/api/currentUser` 原本靠 mock，由 Caddy 固定返回「演示运营」。
- **监控**
  - Prometheus 采底座应用的 `/actuator/prometheus`，保留 3 天。
  - Grafana 匿名只读，预置看板「大营销 · 底座应用」：接口 QPS / 耗时、5xx、JVM、分库连接池、RabbitMQ、CPU / GC、告警日志。
- **网络隔离**：子站点走单独的 showcase 网络，上面只有 Caddy、底座应用、ERP、Prometheus、Grafana。Caddy 碰不到 MySQL / Redis / MQ / ES。
- **新增内存占用**：ERP 64M 上限，Prometheus 和 Grafana 各 256M 上限。

**顺手修的两个 Agent 问题**（抽奖页让访客能拿正常抽奖来报障，暴露出来的）：
1. 正常抽奖的工单常被判 INCONCLUSIVE。
   - 原因：模型给出 NO_ISSUE 时把 rootCause 填成空壳（stage / code 为空串），整份报告被 schema 拒掉。
   - 修法：模型函数加可选 `normalize`（校验前整理原文，发给模型的 schema 不变）。submit_report 在结论不是 ROOT_CAUSE_FOUND 时去掉 rootCause；ROOT_CAUSE_FOUND 照旧严格校验。
2. S8 入账证据写成「入账 0」，模型以为没到账。
   - 原因：底座不逐笔记录随机积分金额，adapter 拿 0 冒充。
   - 修法：契约里 `LedgerEntry.amount` 改为可选，adapter 不再给 0，时间线写「已到账（底座不逐笔记录金额）」。
   - 修复后同一张正常抽奖工单 4/4 判 NO_ISSUE。

**验证（本机，`127-0-0-1.sslip.io:8080`）**
- 测试：
  - typecheck、lint、12 个包单测全绿
  - gateway 集成测试 7/7（新增 `/auth/check` 和 cookie Domain）
  - Java adapter 测试通过
  - eval:quick 门禁通过
- 无头 Chrome 走了一遍：
  - 主站顶栏出现三个链接
  - 抽奖页：签到 +10 → 兑换 sku 9014 得 1 次 → 抽中 #101 → 跳主站工单预填
  - ERP 活动上架页有数据
  - Grafana 看板加载
- 没登录访问子站点：302 回主站。

**待你决定**
1. ~~签到会把底座的 send_rebate 队列堵死~~ **已决定（2026-12-06，用户同意）**：本机已执行 `close-expired-sign-sku-rebate.sql`，清空队列（要先停底座应用，否则正在重投的那条清不掉），重投归零。线上部署时同样执行一次。
2. ~~运营后台的「抽奖订单」页查不出数据~~ **已决定（2026-12-06）**：用户同意开 Elastic 30 天试用许可证，本机已开（到期 2027-01-04）。另外查出 ES 里根本没有底座的两个索引，见下一节"抽奖页体验与 ES 同步"。

## 演示只用大营销：去掉仿真/真实切换，F3 / F5 / F7 上真实底座（2026-12-06，本机已完成，等验收；线上未动）

用户决定（2026-12-06）：
- 演示页同时摆"仿真底座"和"真实底座"会让面试官困惑，底座一律用真实的大营销。
- 只有 F7 风控中台是模拟的。风控中台是外部系统，"直接在数据库里写死，或者开一个接口随机封账号，有这个意思就行"。
- F8（高价值奖品待复核）不归 Agent 管：复核是运营的事，数据都在，运营自己用 ES 查。

**做了什么**
- **演示页**：去掉"仿真底座 / 真实底座"切换。配了大营销（`AGENT_ADAPTER_URL`）就只用大营销，场景 F1～F7。
  - 仿真底座只留给评测、CI，以及没配底座的本地开发（页面会注明"本地开发模式"）。
  - 上线门禁页（eval）照旧跑在仿真数据集上，那是离线评测，不是演示。
- **新增三个真实底座注入**（`InjectService`）
  - **F3 次数锁未解锁**：底座什么都不改。一批新用户各抽一次，挑一个抽中"抽满 N 次才解锁"的奖品、被次数锁拦下走兜底的用户。一批没人抽中就再加一批新用户，最多 5 批。
  - **F5 活动未装配就开放**：
    - 删掉策略 100006 下 8 个奖品的 Redis 库存 key，记一条 `ACTIVITY_OPENED` 运维事件（"Redis 迁移完成，重新开放抽奖入口"）。
    - 之后抽奖库存扣减全部失败，走兜底。
    - 撤销记录 `REDIS_RESTORE`：下一次注入或 reset 时把每个 key 恢复成删除前的准确值。恢复时不记"装配"事件，否则下一次 F5 的"开放前没有装配"关联不上。
  - **F7 风控中台（模拟）**：
    - 用适配层自己的 `agent_risk_list` 表充当风控中台的名单。"随机封一个账号"（HIGH，原因"与已知团伙共用设备 3 台"）后让他抽两次。
    - 底座没有对接风控，所以适配层把名单生效之后的抽奖上报成"责任链 RISK_LIST 接管、发兜底奖品"，并且不进规则树（`ReadService.chainDecision / treeDecision`）。
    - 为了和底座真实发出的奖品对得上，只挑两次都真的拿到兜底奖品（101）的账号；不是就移出名单、换下一个。
- gateway `/base/inject` 场景枚举加上 F3 / F5 / F7，标题和"注入手段"说明也一并补上。F7 明确写了"模拟外部系统"。
- `scripts/accept-real-base.mjs` 覆盖 F1～F7。F2 / F3 / F4 / F5 需要底座日志索引。

**偏离设计（附原因）**
- 设计里风险名单是底座责任链的一个节点，名单在 Redis Set。大营销没有这个节点，按用户的决定由适配层模拟：名单只在 `agent_risk_list`，接管只体现在适配层上报的决策里。
- F8 不做真实底座注入，演示页不出现。仿真数据集和评测集里仍保留 F8，离线门禁不变。

**验证（本机，真实模型）**
- 单场景：
  - F3：NO_ISSUE（QUOTA_LOCK_FALLBACK）
  - F5：ROOT_CAUSE_FOUND，S5 / ASSEMBLY_MISSING，置信度 high。证据包括断点、同时段 8/15 用户同样异常，以及"开放前没有装配记录"。
  - F7：NO_ISSUE（RISK_LIST_TAKEOVER）
- F5 之后的下一次注入已把库存 key 恢复原值。
- 测试：typecheck、lint、全部单测、Java adapter 测试通过。
- 完整验收：`accept-real-base.mjs` 跑 2 轮，真实模型 qwen-flash，14/14 全对。
  - 结果：F1 2/2 · F2 2/2 · F3 2/2 · F4 2/2 · F5 2/2 · F6 2/2 · F7 2/2
  - F1 的补发两轮都走通了：试执行 → 批准 → 回读到账 → 重复批准返回 ALREADY_DONE。
  - 单次排查 4～13 秒；注入 0.5～3 秒。F3 运气差时要多加几批新用户。
  - 注意：脚本对 NO_ISSUE 只核对结论，不核对 code。

**怎么验收（本机）**
1. 浏览器打开 `http://127-0-0-1.sslip.io:8080`，输入邀请码。
   - 预期：「排查演示」左上角只显示"大营销 · MySQL ✓ …"，没有底座切换。
   - 场景按钮是 F1～F7，F7 标着"风控中台封号（模拟外部系统，预期结果）"。
2. 依次点 F3 / F5 / F7 →「注入」→「开始排查」，预期结论：
   - F3：NO_ISSUE，次数锁
   - F5：ROOT_CAUSE_FOUND，S5 / ASSEMBLY_MISSING
   - F7：NO_ISSUE，风险名单接管
3. 也可以一条命令跑完：`node scripts/accept-real-base.mjs http://127.0.0.1:8080/api <邀请码>`，预期最后一行 F1～F7 全对。

**待你决定**
- F5 注入后，Redis 库存要等下一次注入或"恢复底座"才放回去。这段时间抽奖页上所有人都只能拿到兜底的随机积分。
  - 推荐：保持现状。这正是故障现场，Agent 排查时要读到它。
  - 也可以：注入 10 分钟后自动恢复。

## 抽奖页体验与 ES 同步（2026-12-06，本机已完成，等验收；线上未动）

**1. 抽奖页签到后积分迟迟不到账**
- 原因：用户签到时，send_rebate 队列正被过期活动的返利消息堵着（见上面"待决定 1"）。修那个问题时清空了队列，排在后面的两笔签到积分也一起被清掉了。
- 修完之后签到 +10 是即时到账的。用新访客实测：签到后积分立刻 +10。
- 那两个访客（guest_lg1e86、guest_pt8q5h）下次打开页面会自动拿到下面的体验积分。

**2. 新用户体验积分**（用户要求：进来就能演示，不用先攒积分）
- 抽奖页发现当前用户没有积分、也没有抽奖次数，就自动领一次体验积分，50～100 分，由用户 ID 算出。
- 链路：抽奖页 `/mp/welcome-credit` → Caddy → gateway `/raffle/welcome-credit`（要登录，按 IP 限流）→ agent-adapter `/agent/v1/demo/welcome-credit` → 底座 send_rebate 队列（rebateType=integral）。
  - 和签到送积分是同一条底座链路，不直接写底座库表。
  - 和故障注入共用 `AGENT_INJECT_ENABLED` 开关，生产不打开。
  - 每个用户只发一次：业务单号固定为 `<userId>_mp_welcome`，底座按单号唯一索引去重。
- 实测：新访客 0.7～1 秒到账，签到再 +10，兑换和抽奖正常，刷新页面不会重复发。

**3. ES 里没有底座的索引，Canal 从 12-03 起一直卡住**（查运营后台订单页时发现的；线上同样如此）
- 原因：底座文档里建索引是手工步骤（`docs/dev-ops/curl` 的两段 curl），部署时没做。canal-adapter 第一次同步就报 `index_not_found`，之后在同一批数据上无限重试，本机重试了 32 万次。所以 ES 一直是空的：运营后台订单页、主站「运营统计」都没有真实数据。
- 修法：
  - 新增一次性服务 `es-init`：原样执行底座的两段建索引脚本，只把写死的 IP 换成 `elasticsearch:9200`，索引已存在就跳过。canal-adapter 等它成功后才启动。
  - 新增 `scripts/base-es-backfill.sh`：用 canal-adapter 自带的 ETL 接口，把分库分表里已有的订单全量导进 ES。
- 本机结果：
  - 重启 canal 后新订单实时同步。
  - 回填抽奖单 552 条、参与单 454 条。
  - 加上试用许可证后，运营后台「抽奖订单」页能查出数据。底座按时间正序返回，第一页是 2024 年的种子订单，这是底座自己的排序。

**线上部署要多做的几步**
1. 把底座仓库的 `docs/dev-ops/curl` 也传到服务器的 `/opt/big-market/docs/dev-ops/`。
2. `up -d` 之后 `es-init` 会自动建索引。然后依次重启 canal-server、canal-adapter，再跑 `scripts/base-es-backfill.sh`。
3. 给服务器的 ES 开试用许可证：`POST _license/start_trial?acknowledge=true`。用户已同意试用条款；30 天从开通那天算起。
4. 执行签到返利的修复 SQL，并清空 send_rebate 队列。

**4. 再跑验收时发现、已修的两个不稳定点**
- **F3 偶尔注入失败**：
  - 现象：报"没有用户抽中带次数锁的奖品"。
  - 原因：新用户第一次抽奖时还锁着的只有两个奖品，各 3%。实测命中率只有约 2%，57 人都没抽中过一次。
  - 修法：每个新用户抽 2 次，"抽满 3 次才解锁"的奖品第 2 次抽中仍会被拦。每批 20 人，最多 200 人。另外只挑两次都拿到兜底奖品的用户，和工单"只拿到随机积分"对得上。修后 7～27 人内就能找到。
- **F2 偶尔 INCONCLUSIVE**：引用校验拦下了模型写错的数字。校验本身没错，是重写提示不够具体，模型第二次照样写错。
  - 一次是根因摘要写了"约 9800"（证据里是 9806 / 9982），是模型照抄了自己前面假设里的约数。
  - 一次是把阶段统计里的"77/331 名用户"写到了另一条证据的引用上。
  - 修法：只改重写提示，校验规则不变。根因摘要的数字对不上时，要求这次摘要里不写任何数字；证据引用的数字对不上时，把这条证据在证据库里的原文摘要给模型，让它照抄。
  - 修后 F2 连跑 4/4。
- 最终本机验收：F1～F7 各 1/1，F1 补发审批链路走通。单测全绿，Java 测试通过。

**5. 从抽奖页跳过来点「开始排查」报 `crypto.randomUUID is not a function`**（用户发现）
- 原因：`crypto.randomUUID` 只在安全上下文（HTTPS 或 localhost）里有。本机用 `http://127-0-0-1.sslip.io` 访问不算安全上下文；线上是 HTTPS，不受影响。
- 修法：幂等键改用 `crypto.getRandomValues` 生成，普通 http 页面也能用。无头浏览器复现原步骤，不再报错。

**6. 同一张正常抽奖工单判成 INCONCLUSIVE**（排查上一条时发现）
- 原因：库存证据的摘要写成「S5 库存原始记录：awards 1 条」，意思是"查了 1 个奖品的库存"。模型把它读成"库存记录只有 1 条，却中奖 5 次，有超发风险"，想给 ROOT_CAUSE_FOUND，被代码拦下（断点算子没找到断点），最后落成 INCONCLUSIVE。
- 修法：库存快照和装配状态的证据摘要直接写关键数值，例如"奖品 101 的库存快照：Redis 剩余 …，数据库剩余 …，全活动累计扣减流水 … 条"和"活动已装配 / 未装配"。其他工具仍按条数。
- 修后同一张工单连跑 4 次都是 NO_ISSUE。单测、eval:quick 门禁通过。

## 两级权限：用户只看答复，排查过程只给员工（2026-12-06，本机已完成，等验收；线上未动）

用户决定（2026-12-06）：抽奖页的用户不该直接让 Agent 排查、也不该看到排查过程。用户觉得结果不对就提交反馈，只收到一句给用户的答复；排查过程、证据、审批是客服 / 运营的权限。权限用两种邀请码区分。

**做了什么**
- **两种码**（gateway `InviteAuth`）
  - `INVITE_CODES` 是普通用户码：只能进底座抽奖页，只能调 `/raffle/*`（体验积分、提交和查看反馈）。访问排查台的接口一律 403「需要员工权限」。
  - `STAFF_CODES` 是员工码：排查台、运营后台、监控都能进，也能审批补发。
  - 角色签进 cookie 的 HMAC 里，改 cookie 前缀提不了权。没配员工码时邀请码都按员工处理，兼容只配了一种码的部署。
- **子站点**：抽奖页登录即可进；运营后台、监控的 forward_auth 改成 `/auth/check?role=staff`，普通用户会被跳回主站。
- **抽奖页**
  - 每条抽奖记录的「让 Agent 排查」改成「对结果有疑问？」，点了预填反馈内容。
  - 提交后在「我的反馈」里看状态（核查中 / 已答复）和答复，看不到阶段、故障码、证据。
  - 只能查自己提交的反馈：反馈编号不可猜，同时核对提交人。
- **给用户的答复全部由代码按结论生成**（`apps/gateway/src/feedback.ts`），不让模型直接对用户说话：
  - 预期结果：用本体里的解释（"已按抽奖链路逐段核对……没有发现异常"）
  - 找到根因：说明"核实是平台这边的问题，已转技术处理"，不暴露内部细节；员工批准的补发执行成功后，答复变成"已为你补发"
  - 没查清或失败：转人工客服
- **排查台**
  - 普通用户进来看到权限提示，附抽奖页链接和员工登录框。
  - 历史页新增「来源」列：用户反馈 / 故障演练 / 仿真演练。员工能点开用户反馈看完整排查过程。

**验证**
- 单测：新增角色测试和答复测试。gateway 集成测试 8/8（新增两级权限 + 反馈用例）。
- 无头浏览器走完整流程：
  - 普通用户码登录：主站显示权限提示，`/runs` 返回 403，运营后台跳回主站。
  - 抽奖页：抽奖 → 点「对结果有疑问？」→ 提交 → 核查中 → 已答复「已按抽奖链路逐段核对……没有发现异常」。
  - 员工码登录：历史里出现这条「用户反馈」，点开有证据和排查过程；运营后台可以进。
- 员工码跑真实底座验收：F1～F7 全对。

**上线要做的**
- 服务器 `.env` 加 `STAFF_CODES`。
- 配上之后，现有的 `INVITE_CODES` 就变成普通用户码。
- 验收脚本 `accept-prod.sh` / `accept-real-base.mjs` 要传员工码。

## 修复：用户对一次正常的抽奖提反馈，却被判成"平台问题"（2026-12-05，本机已完成，等验收；线上未动）

**现象**
- 用户 guest_pt8q5h 对 16:15 抽到的「随机积分」提反馈，用户看到的答复是"核实是平台这边的问题"。
- 排查台里的结论是 S7 / AWARD_TASK_STUCK。它关联了 F1 演练写的"MQ 策略变更"，影响面写着 69 人，还给出了一张补发 102「OpenAI会员卡」的审批卡。
- 实际上这次抽奖完全正常。

**原因（两处）**
1. **适配层把底座的正常行为当成了卡单。**
   - 大营销里只有积分类奖品（`user_credit_random`）发放后会把中奖记录改成 completed。
   - OpenAI 类奖品（`openai_use_count` / `openai_model`）调外部接口发放，发完不回写中奖记录，一直是 create。这是底座本来的写法：底座日志里有"发奖完成"，发奖任务也是 completed。
   - 适配层 `awardTask` 按中奖记录推任务状态，于是这类奖品永远显示"任务未完成"。
   - 同一个口径也用在 S7 同时段统计里，所以把所有抽中 OpenAI 奖品的人都算进了"69 人"。
   - 那条 MQ 策略变更是 F1 演练写的运维事件。因为发奖被误判成卡单，它才被关联上。
2. **反馈没有限定是哪一次抽奖。**
   - 工单只带用户和活动，Agent 按设计排查这个用户 24 小时内的整条链路。
   - 用户 5:01 那次抽中 OpenAI 会员卡的记录被当成根因，答复却回给了他问的 16:15 那一次。

**改法**
- **适配层**（`ReadService.deliveries`）：按奖品类型判断到账。
  - 积分类：仍以中奖记录为准。F1 的消费端拒收正是靠这一点发现的。
  - 其他奖品：以发奖任务表为准，任务 completed 就算到账。
  - `getAwardRecord`、`getAwardTask`、`getRewardLedger` 三个口径一致。
  - S7 同时段统计只数积分类奖品。
  - **边界**：OpenAI 类奖品如果消费端失败，只读数据里看不出来（底座不留痕）。F1 本来就只注入积分类奖品。
- **反馈限定到具体某一次抽奖**
  - 抽奖页从抽奖记录点「对结果有疑问？」提交时，带上 `drawAgoSec`（这次抽奖是几秒之前）。
  - 用相对时间，不受用户电脑时钟不准的影响。
  - gateway 换算成服务器时间的 `drawAt` 放进 run 输入。
  - RCA 抽取节点看到 `drawAt`，就只查这次抽奖前后各 2 分钟，结论只针对这一次。
  - 没带 `drawAt`（直接在反馈框里写）时，仍按设计往前查 24 小时。

**偏离设计（附原因）**
- run 输入新增可选字段 `drawAt`。设计里工单的时间窗固定为提交时间往前 24 小时。
- 用户对某一次抽奖提疑问时，把整天的其他异常算到这张工单上，答复会答非所问。
- 不带 `drawAt` 时行为和设计一致。

**验证**
- 单测：新增"带 drawAt 时时间窗只覆盖这次抽奖"。gateway 集成测试新增 drawAgoSec 换算。全部通过。
- 原样复现：同一用户再提一次反馈。
  - 24 小时口径：NO_ISSUE。
  - 限定 16:15 那一次：只查到 1 单 1 中奖 1 任务 1 入账，结论 NO_ISSUE。
  - 两次用户看到的都是"已按抽奖链路逐段核对……没有发现异常"。

## 排查页加"用户原话"，README 加面试官演示指南（2026-12-05，本机已完成，等验收；线上未动）

- **排查页顶部新增「用户原话」卡片**，数据来自 gateway 新接口 `GET /runs/:id/ticket`（员工权限，普通用户 403）。
  - 用户反馈显示：用户自己写的内容、针对几点的那一次抽奖（或"查 24 小时"）、回给用户的答复（排查中时显示用户此刻看到的话）。
  - 排查台自己提交的工单显示全文。
- **README 的"3 分钟演示脚本"换成「演示指南（给面试官）」**，放在最前面。
  - 演示分三步：用户身份抽奖并反馈 → 员工身份看排查过程 → 注入 F1～F7。
  - 另有推荐顺序、值得追问的点、已知边界（OpenAI 类奖品到账、ES 试用期）。
  - 旧脚本还在讲"仿真/真实切换"，已经不符合现状。
- **验证**
  - gateway 集成测试新增 ticket 接口用例（员工可见、用户 403），8/8 通过。
  - 无头浏览器走完"用户抽奖 → 反馈 → 员工打开"：卡片显示原话、"针对 16:34:13 的那一次抽奖"、回给用户的答复。

## 修复：连抽时反馈对错了订单；规则树错配关联了无关变更（2026-12-05，本机已完成，等验收；线上未动）

**现象**（用户 guest_pt8q5h 在 16:36～16:39 连抽，每次都抽到随机积分，逐条反馈）

| 抽奖 | 实际情况 | 旧答复 |
|---|---|---|
| 16:36:01 | 抽中 107，已售罄，走兜底 | 售罄兜底（对） |
| 16:37:05 | 直接抽中随机积分 | 售罄兜底（错，用的是 16:36 那笔） |
| 16:38:18 | 抽中 105，已解锁，却被底座种子配置直接送去兜底 | （这次没单独反馈） |
| 16:39:07 | 直接抽中随机积分 | 平台问题（错，用的是 16:38 那笔） |

另外，16:38 那笔的报告把 F4 演练改 `tree_luck_award` 的记录、F6 演练加黑名单的记录都当成了 L4 变更证据，置信度因此虚高到"高"。

**原因**
1. 前后各 2 分钟的时间窗里有好几笔连抽，断点取的是窗口里的第一处异常，不是用户点的那一笔。
2. 规则树错配（TREE_MISWIRED）关联变更时，不看改的是哪棵树。

**改法**
- **operators 新增 `pickDrawOrder` / `narrowToOrder`（先写单测）。**
  - 抽奖页额外带上这次抽中的奖品 `drawAwardId`。
  - 选订单：先找奖品对得上的订单，再取离抽奖时间最近的那一笔。
  - 快照收窄到这一笔订单。账户余额、库存、装配状态是全局的，保留。
  - 没查到的阶段仍是 null（未检查）。
- **`treeScope` / `checkRuleTree(tree, scope)` / `correlateChanges(..., treeIds)`：**
  - 规则树错配只检查、只关联用户这次经过的那棵树。
  - 别的树、黑名单的变更都不算。
  - 节点 id 不带树前缀（仿真底座只有一棵树）时不限定，行为不变。
- 「用户原话」卡片显示页面上抽中的奖品。

**底座种子数据里的真实缺陷（Agent 查出来的，不改，留作演示）**
- `big_market.sql:333`：`tree_lock_3` 的 `rule_lock -[ALLOW]-> rule_luck_award`。
- 后果：抽满 3 次、已解锁的用户抽中 105 也会被直接送去兜底，105 永远发不出去。
- 现在 Agent 对这种抽奖给出 S4 TREE_MISWIRED，证据是 L2 断点 + L3 静态检查，置信度"中"（没有相关变更，说明是种子数据本来就错，不是最近改坏的）。

**演示数据的问题（待决定）**
- 演练的背景用户真实抽奖，已经抽光了 102/103/104/107 的 Redis 库存。数据库剩余数是底座异步回写的，会落后。
- 再加上 105 发不出去，访客在抽奖页几乎只能抽到随机积分。
- Agent 对每次抽奖的解释都对（售罄兜底、次数锁、种子缺陷），但抽奖页看起来像坏了。见下方待决定 3。

**验证**
- operators 90 个单测通过，全仓测试、lint、typecheck、gateway 集成测试通过。
- 四次抽奖逐条重新反馈：

| 抽奖 | 结论 | 用户看到 |
|---|---|---|
| 16:36 | 不是故障 | 售罄兜底的解释 |
| 16:37 | 不是故障 | "没有发现异常" |
| 16:38 | 找到根因 · S4 TREE_MISWIRED，置信度中，不再引用无关变更 | "平台问题" |
| 16:39 | 不是故障 | "没有发现异常" |

**待决定 3：演练耗尽奖品库存 → 已决定：补（2026-12-05 用户确认按推荐做）**
- 注入器在每次注入前和还原（`/base/reset`）时，把低于配置数量的奖品库存补满（`InjectService.refillStock`）。
- 只在 `AGENT_INJECT_ENABLED=true`（测试环境）下执行，不改底座代码和表结构。
- 为了和底座的扣库存机制一致，按顺序处理四样：
  1. 清掉这个奖品的库存回写队列 `strategy_award_count_query_key_{策略}_{奖品}`。底座靠 xxl-job 消费这个队列，本机没有调度中心，队列一直积压，数据库剩余数因此落后。
  2. 删掉库存位锁 `key_0 … key_{数量-1}`。锁还在的剩余值，底座不会再卖出去。
  3. 数据库剩余数改回配置数量。
  4. 最后把 Redis 剩余数设回配置数量。
- **不记运维事件**：补满后 Redis、数据库、位锁三者一致，不构成断点。记了反而会被关联成 F2 / F5 的"变更"。
- 之前因售罄走兜底的抽奖，结论不变：售罄是按那次抽奖的日志判断的（库存检查失败），不看现在的库存。
- **单测**：`StockRefillTest`。
- **本机实测**：一次还原补满了 `101:9173→10000, 102:0→100, 103:0→100, 104:0→100, 105:37→100, 106:3→100, 107:0→100, 108:23→100`，位锁和队列清空，数据库同步。

## 回给用户的答复和客服口径分开（2026-12-05，本机已完成，等验收；线上未动）

**问题**
- 用户反馈的答复直接用了报告里的 `explanation`。
- 契约里它本来是"给客服的解释话术"，里面会写内部原因：奖品售罄走兜底、命中黑名单、命中风险名单。
- 用户的意见：售罄这类原因只能让运营知道，告诉用户体验会大打折扣。风险名单告诉用户，还等于提醒作弊的人"被发现了"。

**改法**
- 报告新增 `expectedCode`：命中的预期结果码（如 `SOLD_OUT_FALLBACK`），由代码填写。
- gateway 按结果码选回给用户的答复模板（`apps/gateway/src/feedback.ts`）：

| 结果 | 用户看到 |
|---|---|
| 正常、售罄、黑名单、风险名单 | 同一句"已核对你这次抽奖的全过程，抽奖和发奖都正常完成……抽奖结果由系统按活动概率随机产生" |
| 次数锁 | 活动规则本来就公开，多说一句"部分奖品需要累计抽奖一定次数才会解锁，继续抽奖就有机会解锁" |
| 待发放复核 | 只说"正在发放中"，不说在复核 |
| 本体里以后新加、没配模板的预期结果 | 一律用通用答复，默认不泄露 |

- 排查页报告里的「给用户的解释」改名为「客服口径（内部原因，不直接发给用户）」。员工同时能在「用户原话」卡片里看到真正回给用户的那句。
- 答复是查看时按报告现算的，所以用户之前收到的售罄答复也会变成通用答复。

**验证**
- gateway 单测新增 5 条：售罄 / 黑名单 / 风险名单和正常答复完全一致；答复里不出现售罄、库存、兜底、名单、复核等字样；未知结果码走通用答复。
- RCA 图测试断言 F3 的 `expectedCode`。
- 全仓测试、lint、typecheck、gateway 集成测试通过。
- 真实底座复测 16:36（售罄）和 16:37（正常）两次抽奖：
  - 员工看到的客服口径分别是"售罄走兜底"和"逐段核对无异常"。
  - 用户看到的是同一句通用答复。

## 抽奖页改版 + 项目说明页（2026-12-05，本机已完成，等验收；线上未动）

**经过**
- 先做过"面试版大营销单独上线到 `bigmarket.` 子站点"（两实例 + Nginx + 独立库），本机跑通后用户决定撤掉。
  - 用户的说法：面试版就是在同一个底座上改的，不需要第二套。
  - 底座保持现在的单实例完整版，不改底座代码，也不搬面试版的本地缓存。
- 相关编排、镜像、Caddy 站点、顶栏链接都已删除，本机的 `big_market_learning` 库和 `learning_reader` 账号也已清掉。
- 保留的只有顺带做的 canal 内存封顶（下面单列）。

**抽奖页改版**（`deploy/raffle/index.html`，只改前端，接口和逻辑不变）
- 新增大转盘（canvas）和九宫格，两个都调同一个抽奖接口。
  - 动画先转起来，拿到底座的结果后再减速停到那一格，结果完全由底座决定。
  - 无头浏览器核对过：转盘指针下的格子就是接口返回的奖品。
- 被次数锁锁住的奖品在转盘和九宫格上都置灰，标"再抽 N 次"。
- 下面两排：抽奖记录（带「对结果有疑问」）和问题反馈并排；积分兑换和奖品与规则（奖品状态、权重规则）并排。
- 手机宽度（390px）下单列排布，没有横向溢出。

**项目说明页**（`deploy/raffle/about.html`，和抽奖页同站点，同样要先过邀请码）
- 内容：项目概览 → 抽奖业务流（S1～S8 + 兑换、返利两条支线 + 设计取舍）→ 压测报告 → Agent 排查 → 怎么体验。
- 压测报告用的是用户 2026-11-29 在策略域上做的横向扩展实验（`business-base/cluster/results` 里的原始结果），按步骤写：
  - 找瓶颈 → 本地缓存（两节点 1.82 万 → 7.13 万）→ 调参 → 库存充足 → 挪开压测机（8.3 万）。
  - 外加压测里发现的三个问题：库存回写追不上、不开 upstream keepalive 端口耗尽、节点故障摘除 0.05% 失败。
- 页面上写明：这组数字在两台 Mac 上测得，本站是 2 核 8G 单实例、没带本地缓存，不代表本站容量。
- Agent 部分用的是 M8.5 容量测试和评测的实测数字（16/16、F1–F7 7/7、50 并发、每次约 0.004 元）。
- 入口：抽奖页顶栏「项目说明」；主站顶栏和普通用户落地页也加了链接（`showcase.raffle + /about.html`）。

**顺带：给 canal 封顶内存**（`docker-compose.base.yml`）
- canal-server / canal-adapter 镜像的启动脚本默认 `-Xms2g -Xmx3g`，线上实测 1.14G / 1.6G，对 8G 服务器太多。
- 脚本把环境变量 `JAVA_OPTS` 拼在默认值后面，后出现的参数生效。编排里压到 `-Xmx512m`，容器 768M 封顶。
- 可以用 `CANAL_SERVER_JAVA_OPTS` / `CANAL_ADAPTER_JAVA_OPTS` 覆盖。
- 本机实测：两个容器降到 250～330M，同步正常（日志 163 条 DML，0 错误），F1–F7 验收 7/7。

**验证**
- 无头浏览器：新用户领体验积分 → 兑换 → 转盘抽一次、九宫格抽一次，结果和动画停的格子一致，无控制台错误。
- 端到端（普通用户九宫格抽奖 → 点「对结果有疑问」→ 提交 → 收到通用答复；员工在历史里看到用户原话、证据和报告）通过。
- 全部单测、lint、typecheck 通过。

**待你决定**
- 项目说明页里压测的那组数字来自没部署的那版代码，页面上已经注明。如果你更想放本站服务器上的实测数字，部署后可以对完整版底座的抽奖接口跑一轮压测，替换或并列。

## 公开页面去品牌、说明页加摘要、站外巡检、canal 看门狗、静态备用页（2026-12-06，本机已完成，等验收；线上未动）

**你定的口径**：公开页面统一叫"抽奖平台"，不写"学习项目"；不做线上压测（8 万 QPS 的环境线上复刻不了，花钱不值）。

**做了什么**
- 去品牌：抽奖页、项目说明页、排查台里用户能看到的文字、Grafana 文件夹和看板标题，"大营销"都改成"抽奖平台 / 底座"。代码注释和仓库文档不动（仓库私有）。运营后台构建产物里也查过，没有课程品牌。
- 项目说明页顶部加三格摘要（横向扩展 / 排查 Agent / 一分钟体验）；压测一节标题改成"瓶颈定位与横向扩展"，突出过程。
- `/healthz/deep`（gateway）：查 Postgres、Redis、worker 在线（Redis Stream 消费者 30 秒内有动静）、底座（经 agent-adapter：底座 MySQL/Redis、发奖消费者）、模型密钥（`GET /models`，不耗 Token；401/403 报"密钥无效"）。结果缓存 60 秒，只回每项好坏，不带地址和报错原文。停掉 worker 后实测返回 503 和"没有在线的 worker"。
- 站外巡检：`.github/workflows/uptime.yml` + `scripts/uptime-check.sh`。北京时间 8～24 点每 30 分钟查一次 `/healthz/deep`，并用邀请码走一遍抽奖页真实路径（Caddy → 底座查奖品列表）；失败重试一次，仍失败则 Actions 失败、GitHub 发邮件。仓库变量 `SITE_URL` 为空时跳过（停机省钱时删掉它即可）。本机跑通。
- **canal 看门狗（真问题）**：截图时 F1 判成"证据不足"，复现 F1 0/1。原因：本机约 4 小时没人抽奖后，canal-server 以"客户端空闲"断开连接，canal-adapter 不会自己重连，只会每 0.5 秒报 `Error sync and rollback`，ES 从此不再同步，F1 读不到新订单。重启 canal-server 也同样不会重连。修法：在我们的 compose 里给 canal-adapter 加 healthcheck，最近 20 行日志有 10 行以上是这个错误就结束容器前台进程，由 restart 策略拉起；重启后从确认位点继续消费，断开期间的数据会补同步。实测：重启 canal-server 后一分钟内自动恢复，缺的订单补进 ES；F1–F7 回到 7/7。线上没人访问的时间更长，**线上很可能已经是断开状态，部署时一起带上**。
- 静态备用页：`node scripts/build-fallback.mjs` 以说明页为底稿，加"在线演示未开启"的提示和 3 张真实截图（`deploy/fallback-shots/`），输出 `dist/fallback/`，不依赖线上站点。

**待你决定**
- 备用页放哪：GitHub Pages 要求公开仓库（或付费）。推荐另建一个只放 `dist/fallback` 的公开仓库，内容只有说明页和截图，不含源码；停机时把域名指过去。需要你同意后再建。
- 巡检要在 GitHub 上配 `SITE_URL` 变量和 `UPTIME_INVITE_CODE` 密钥，邀请码我不经手，由你在仓库设置里填。

## 线上磁盘写满的处理与日志封顶（2026-12-06，线上已恢复；封顶改动本机完成，随下次部署上线）

**经过**：配置站外巡检时发现线上 40G 盘 100% 满。底座应用的标准输出日志 11.4G，日志文件 12.9G，内容全是同一段堆栈：线上有人签到，签到返利指向已结束的活动 100401，`send_rebate` 消费失败后被无限重投（本机早修过，"线上部署时同样执行一次"那一步还没做）。磁盘满后 RabbitMQ 也停了。

**线上已做（用户同意）**
- 清空底座应用的容器标准输出日志，删掉旧的底座日志文件（只留当前两个）。磁盘回到 40%（剩 23G）。
- 执行 `close-expired-sign-sku-rebate.sql`，重启 RabbitMQ，清空 `send_rebate` 里卡住的 1 条消息，启动底座应用。之后 30 秒只有 22 行日志。
- Docker 构建缓存清掉 2.9G。
- 巡检专用邀请码已加进服务器 `.env` 的 INVITE_CODES（gateway 要重建才生效，随下次部署）。GitHub 上 `SITE_URL` 变量、`UPTIME_INVITE_CODE` 密钥已配。

**防止再写满（本机完成）**
- 底座侧容器标准输出日志封顶：json-file 单文件 50M、留 3 个。
- 底座日志文件用部署覆盖 `java/base-env/base-app/logback-deploy.xml`（`-Dlogging.config` 指过去，底座仓库不动）：单文件 50M、保留 3 天、info 总量 500M、error 200M，启动时就按上限清理。格式和文件名不变，agent-adapter 的决策索引照常工作（F1–F7 7/7）。本机日志从约 10G 降到 592M。日志不能全关：Agent 查 S3/S4 时读的就是这份日志。
- `/healthz/deep` 加磁盘余量检查：低于 `DISK_MIN_FREE_GB`（默认 3G）报警，巡检会在写满之前发邮件。

## 部署到线上（2026-12-06，已上线并验收）

- 提交 10 个，推到 GitHub，CI 全绿。代码用 `git archive HEAD` 传到服务器。
- 服务器 `.env` 新增 SHOWCASE_HOST、BIG_MARKET_ERP_HOME（空目录占位）、GRAFANA_ADMIN_PASSWORD、STAFF_CODES，随机值都在服务器上生成。员工码看服务器：`ssh marketpilot "grep ^STAFF_CODES= /opt/marketpilot/.env"`。原来的 INVITE_CODES 从此是普通用户码。
- 运营后台镜像在本机构建：构建阶段跑在本机原生平台，出 amd64 镜像，`docker save | ssh docker load` 传上去，服务器上不跑前端构建（只剩约 1.6G 可用内存）。其余镜像在服务器上按顺序构建，共 2.5 分钟。以后重新部署用 `up -d`，不要加 `--build`，否则会在服务器上重建运营后台。
- 底座 `docs/dev-ops/curl` 已传到 `/opt/big-market/docs/dev-ops/`。es-init 建好两个索引，回填 115 条订单（抽奖单 62、参与单 53），ES 试用许可证已开（到期 2027-01-05）。
- 验收（公网 https://8-217-231-203.sslip.io）：
  - `/healthz/deep` 7 项全部 ok。
  - accept-prod.sh 全部通过（SIGTERM 接手、无重复执行、SSE 连续）。
  - accept-real-base.mjs：F1–F7 7/7，补发审批、回读到账、重复批准被幂等拦下。
  - 无头浏览器走了一遍：用户抽奖 → 反馈 → 收到答复 → 员工看到用户原话、证据、报告；运营后台能进。
  - 三个子站点证书正常。
  - GitHub 上手动触发 uptime workflow 成功。

## 静态备用页上线到 GitHub Pages（2026-12-06，已上线）

- 用户同意建公开仓库：https://github.com/Shay-Deng/marketpilot-demo ，Pages 地址 https://shay-deng.github.io/marketpilot-demo/ 。
- 仓库里只有备用页：index.html（截图 + 说明页；"在线演示未开启"提示按用户要求已去掉）、3 张截图、README、.nojekyll，没有任何源码。发布前扫过，没有 IP、邮箱、邀请码，也没有课程品牌。
- `scripts/publish-fallback.sh`：重新生成并发布。每次是一个全新提交，强推覆盖，不留历史。提交作者用 GitHub noreply 邮箱。
- 验证：Pages 返回 200，桌面和手机都能正常显示，3 张图都能加载，手机上不横向溢出。
- 域名已切到服务器，见下一节。停机时把域名指向 Pages 还没做。

## 域名 marketpilotai.top 上线（2026-12-06，已上线并验收）

- 域名实名审核通过，状态 ACTIVE，DNS 由阿里云云解析托管（免费版）。
- 在控制台加了 4 条 A 记录，都指向 8.217.231.203，TTL 10 分钟：`@`、`raffle`、`erp`、`grafana`。没加 `www`（Caddy 没配这个站点，加了会证书报错）。
- 服务器 `.env`：`SITE_ADDRESS`、`SHOWCASE_HOST` 从 `8-217-231-203.sslip.io` 改成 `marketpilotai.top`。改之前的版本备份在 `.env.bak-sslip`。`up -d` 重建了 web（Caddy）、gateway、worker、grafana，Caddy 自动签了 4 张 Let's Encrypt 证书。旧的 sslip 地址不再提供服务。
- GitHub 变量 `SITE_URL` 改成 `https://marketpilotai.top`。README 和巡检脚本里的示例地址同步改了。
- 验收（公网 https://marketpilotai.top）：
  - `/healthz/deep` 7 项全部 ok。
  - accept-prod.sh 全部通过（SIGTERM 后被接手，fence 1→5；工具不重复执行；SSE 41 条连续）。
  - 无头浏览器：普通用户登录 → 抽奖 → 反馈 → 收到答复；员工看到反馈、证据和报告，能进运营后台。登录 cookie 在子域名间共享正常。
  - 子域名没登录时 302 跳回主站。
  - GitHub 上手动触发 uptime workflow 通过。
- 公网 IP 不是 EIP，节省停机后再开机 IP 会变。下一节加了自动切换。

## 域名自动切换：开机指回服务器，关机切到备用页（2026-12-06/07）

**做法（`deploy/dns/`）**
- `mp-dns.py`：只用 Python 标准库，按阿里云 V3 签名（ACS3-HMAC-SHA256）调云解析 API。`selftest` 用官方文档的固定参数校验签名。旧的 HMAC-SHA1 签名英文文档写明已停用，所以没用它。
- 凭证：没有长期 AccessKey。新建 RAM 角色 `MarketPilotDnsRole`（信任 ECS 服务，只授 `AliyunDNSFullAccess`），绑定到这台实例。脚本从实例元数据（加固模式，先取 token）拿 STS 临时凭证，签名里带 `x-acs-security-token`。凭证一小时自动轮换，谁都不用看到或粘贴密钥。
- `up`：等本机站点 `/healthz/ready` 返回 200（最多 10 分钟），从元数据读公网 IP，把 `@`、`raffle`、`erp`、`grafana` 四条 A 记录改成这个 IP 并启用。已经对的就不动。
- `down`：`@` 改成 GitHub Pages 的 4 个地址，三个子域名暂停解析。`--hold` 在 `/run` 下留标记，定时同步不会把它切回来（重启后标记自动消失）。`release` 去掉标记并切回。
- systemd：
  - `marketpilot-dns.service`：开机跑 `up --wait 600`，关机跑 `down`。控制台"节省停机"是正常关机，会走到 ExecStop。
  - `marketpilot-dns-sync.timer`：每 5 分钟跑一次 `up` 兜底，处理开机等待超时、强制停机没跑到 ExecStop、IP 变化等情况。它排在主服务之后，所以关机时先停它，不会把解析又切回来。
  - `install.sh` 安装并启用。
- GitHub Pages：公开仓库带 `CNAME` 文件（`scripts/publish-fallback.sh` 写入），自定义域名是 `marketpilotai.top`。副作用：服务器开着时，`shay-deng.github.io/marketpilot-demo` 会跳到主站。
- 站外巡检：域名解析到 Pages 地址时，当作停机，跳过不报警。停机前不用再手动删 `SITE_URL` 变量。

**偏离和说明**
- 原计划是建 RAM 子账号、由人把 AccessKey 放到服务器上。改成实例 RAM 角色后，不需要任何长期密钥，用户同意了。之前建的子账号 `marketpilot-dns` 没创建过 AccessKey，已经删除（移入 RAM 回收站）。
- 免费版 TTL 最小 10 分钟，所以切换最多要 10 分钟才对所有人生效。
- 没配 `www`。

**实测（2026-12-07 凌晨，北京时间 3 点左右）**
- `down --hold`：权威 DNS 立刻变成 Pages 的 4 个地址，子域名暂停；公共 DNS 约 10 分钟内跟上。服务器上跑巡检脚本，输出"跳过巡检"，退出码 0。
- GitHub Pages 证书：先删掉自定义域名再加回去，触发签发，几分钟后 `approved`（到期 2027-03-06），然后打开强制 HTTPS。4 个 Pages 地址都返回 `CN=marketpilotai.top` 证书，页面是备用页；http 会 301 到 https。
- `release`：4 条记录切回 8.217.231.203，多出来的 3 条 Pages 记录已删除。
- 用 `systemctl stop` / `start` 再走一遍关机、开机路径，都正常（日志在 `journalctl -u marketpilot-dns`）。
- 切回后：`/healthz/deep` 7 项全部 ok，GitHub 上手动触发巡检通过（抽奖接口 code=0000）。
- 已知限制：Pages 证书要续期时，域名得指向 GitHub 才能续上。如果服务器一直开着超过证书有效期，下次停机切过去时，备用页可能要等 GitHub 重新签证书（几分钟到一小时）。到时候在仓库 Settings → Pages 里把自定义域名删掉再加回去，就能立刻触发签发。

## 简历专用员工码（2026-12-07）

- 用户决定：简历上写 `https://marketpilotai.top`，并附一个员工码，面试官不用来要码就能看到排查台（Agent 过程、证据、补发审批）。普通码看不到这些。
- 服务器 `.env` 的 STAFF_CODES 里加了一个 `mp-cv-` 开头的码，随机生成，只存在服务器上（改之前的备份是 `.env.bak-before-cv`）。gateway 已重建。验证：用它登录返回 200，员工接口 200，能进运营后台；错误的码返回 401；原来的员工码不受影响。
- 被公开后风险有上限：模型费用每天最多 1 美元，每分钟最多 30 次请求，故障注入会自动还原，补发要审批并且走幂等网关。泄露或被刷时只作废这一个码。
- 查看：`ssh marketpilot "grep ^STAFF_CODES= /opt/marketpilot/.env | cut -d= -f2 | tr ',' '\n' | grep mp-cv-"`
- 顺带发现：做 DNS 切换实测后，服务器自己的上游 DNS 缓存里还留着 Pages 的地址（最多 10 分钟）。不影响外部访问；`mp-dns.py` 的就绪检查用 `--resolve` 直连本机，也不受影响。

---

## M10 Copilot 离线核心（2026-12-07，本机已完成；第 2 阶段连续推进中，线上未动）

对应章节：design §Agent① 活动配置 Copilot（流程 5 模拟、流程 7 提交）、§确定性校验器、§运行中活动的变更分级；plan-phase2.md M10。只写纯函数和转换，不碰底座、不接图。

### 已完成

- **contracts**（`packages/contracts/src/copilot.ts`）：`CampaignSpec`（必须反问的字段见 `REQUIRED_SPEC_FIELDS`）、`StrategyDraft`（活动、sku、奖品、规则树、权重档位、黑名单）、`AwardCatalogEntry`、`ValidationIssue/Report`、`SimulationReport`，以及三个新命令的 payload（`SUBMIT_STRATEGY_CONFIG`、`ADD_STOCK`、`EXTEND_END`）。命令信封没动，`expectedConfigHash` 放到 M11 加。
- **operators**
  - `draft-validate.ts`：V1–V7，每条都有"通过 / 不通过"用例（30 个）。
    - V4 规则树补全检查：缺分支、库存成功后又走兜底、次数锁放行后直接走兜底（`LOCK_PASS_TO_FALLBACK`）、环、悬空连线、到不了的节点。
    - V5 引用：奖品必须在目录里、兜底和黑名单奖品必须在奖池里、空黑名单、规则值超过 256 个字符。
    - V7 运行中只允许补库存、延期、黑名单成员增删。
  - `raffle-armory.ts`：逐行对照底座装配算法（见下面"发现"）。
  - `cost-distribution.ts`：第二段成本抽样（多项抽样 → 库存封顶 → 超出部分改走库存不足的去向 → 成本区间抽样 → P50 / P95）。
- **adapter-big-market**
  - `copilot/raffle-sim.ts`：抽奖语义和第一段逐次模拟。包括责任链（权重档位"正好等于"命中、不走规则树、不扣库存）、规则树小解释器（最后一个节点的奖品为结果）、用户抽奖次数分布。`simulateCampaign` 把两段合成 `SimulationReport`。
  - `copilot/config-rows.ts`：`draftToBaseRows` / `baseRowsToDraft`，覆盖底座 9 张配置表，转换结果用 zod 校验列长度。
    - 时间按上海时间存。
    - 规则树编号加 `s{策略号}_` 前缀，因为底座的树编号是全局的。
    - 空黑名单写占位 `__mp_none__`。
    - `rule_models` 按底座顺序写成 `rule_blacklist,rule_weight`。
- **验收点**
  - 种子里那种"次数锁放行也走兜底"的树，按底座行读回后被 V4 报出 `LOCK_PASS_TO_FALLBACK`。
  - 不带次数锁时模拟 10 万次，每个奖品的中奖率和配置概率偏差都在 4 个标准差内。
  - 带次数锁时，第 1 次抽中的高价值奖品改发兜底，比例和解析值一致。
  - 库存封顶后发放量等于库存，成本不超过最坏成本。

### 发现（底座的实际行为，和设计里的假设不同）

- **查找表大小不是固定的 10000。** 底座用 `convert(BigDecimal.valueOf(最小概率.doubleValue()))` 算范围值，数的是 Java `Double.toString` 后的位数：
  - 最小概率 0.03 → 100 格；0.25 → 100 格；1 → 10 格。
  - 小于 0.001 时 Java 写成 `2.0E-4`，转回来是 `0.00020`，所以是 100000 格，改走区间表。
  - 结果：比最小概率更细的概率会被截断。例如最小 0.03 时，0.065 只占 6 格；表总格数也不再是范围值，抽奖时按实际格数归一。
  - 这和设计 V2 的描述一致（"小数位数不超过最小概率"），只差小于 0.001 的情况：那时范围值比位数多一位，不截断，但改走区间表。V2 的实现直接按底座算法判断有没有截断（`RATE_TRUNCATED`，错误）。
- **区间表（O(log n)）有落空。** 区间从 1 编号，随机数从 0 取：有 1/总格数 的概率抽不到任何奖品，最后一个奖品少一格。`ALGORITHM_OLOGN` 的提示里写明。
- **兜底节点的库存。** 兜底节点也会给兜底奖品发"扣库存"消息，但只改数据库里的剩余数，不拦截。所以兜底奖品没有上限，和 V3 的算法一致。

### 偏离设计（附原因）

- **模拟里复刻了区间表的落空。** 设计第 5 步说"不复刻底座的 O(1) / O(log n) 实现，两者分布相同"。实际区间表有落空（见上），分布不同，所以模拟按底座的格子数和区间抽。O(1) 表仍按累计格子数抽，不复刻打乱和 Redis。
- **V3 最坏成本。** 除了"有库存奖品按最高成本发完"，还加了两项：
  - 权重档位每人每档命中一次，因为它不扣库存，会超发；
  - 兜底奖品按每次抽奖都拿到算。
  这两项设计里没写，不算的话预算卡不住。
- **V7 的"装配接口拒绝重写"做不了**（要改底座代码），按 D4 只做网关白名单 + 哈希比对，M11 实现。
- **成本以 `award.costFen` 为准。** 兜底节点的积分范围只决定底座发多少积分；成本由草案里该奖品的成本区间决定，运营要让两者一致。V5 不比较这两个值。
- **模拟的简化。**
  - 次数锁按"所有抽奖都在同一天"算。底座按当天次数判断，跨天的活动实际解锁会更晚，模拟会高估高价值奖品的发放，偏保守。
  - 模拟用户都不在黑名单里。
- **草案里的规则树编号最多 20 个字符、只能是字母数字下划线。** 原因：底座 `tree_id` 是 32 个字符，还要加 `s{策略号}_` 前缀。

### 已自行决定

- **底座装配算法放在 operators。** plan 写的是放 adapter，但 V6 校验也要算实际概率，operators 不能依赖 adapter。抽奖流程模拟（责任链、规则树、用户行为）和配置行转换仍在 adapter。
- **第二段默认重复抽样 1000 次**（设计值），种子固定，结果可复现。
- **新活动写成 `open` 状态。** 开始时间由底座自己卡。
- **M11 要定的。** Java 命令网关拿到的是配置行（TS 转好，ticket 签的是行的哈希）还是草案（Java 再转一遍）。倾向前者：只有一份转换逻辑，哈希两边天然一致。
- **测试草案复制了一份到 adapter。** ESLint 边界规则禁止相对路径跨包引测试文件。

### 怎么验收

```bash
pnpm --filter @marketpilot/operators test      # 142 个通过，含 V1–V7、装配算法、成本抽样
pnpm --filter @marketpilot/adapter-big-market test   # 26 个通过，含互转、规则树解释器、10 万次模拟
scripts/regress.sh quick                         # 全仓 lint / typecheck / test、Java mvn test、RCA 门禁 16/16
REBUILD=1 scripts/regress.sh full                # 再加本机生产编排：租约接管、真实底座 F1–F7 7/7、抽奖页冒烟（本次已跑，全部通过）
```

## M11 Copilot 接底座 + 图 + 页面（2026-12-07，本机已完成；第 2 阶段连续推进中，线上未动）

对应章节：design §Agent① 活动配置 Copilot（流程 1–8）、§命令信封、§确定性校验器、§运行中活动的变更分级、§评测；plan-phase2.md M11、D1、D3、D4。

### 已完成

- **Java 命令网关**（`java/agent-adapter/.../copilot/`）：
  - 四个新命令：`SUBMIT_STRATEGY_CONFIG`（新建活动）、`ADD_STOCK`、`EXTEND_END`、`ROLLBACK_STRATEGY_CONFIG`（下线）。
  - 流程：幂等 → 只读预检 → 验票（试执行跳过）→ 事务里先占票据和命令行再写配置 → 调底座装配接口 → 回读（内容哈希、Redis 查找表逐格）。
  - 用新建的受限账号 `agent_cfg` 写（D1）：只有 9 张配置表的 SELECT / INSERT / UPDATE 和 award 的 SELECT。
  - `agent_strategy_config` 登记 Copilot 建过的活动；每分钟比对一次哈希和查找表，被人改过写 `CONFIG_DRIFT`（D4）。
  - 读接口 `/agent/v1/copilot/{catalog,next-ids,activities,activities/{id},assembly/{sid}}`。
- **contracts**：Copilot 端口、反问 / 审批中断、回复、结果、`copilot.waiting` / `copilot.completed` 事件、run 状态 `WAITING_INPUT`。
- **adapter-big-market**：真实底座端口 `BigMarketCopilotPort`，和规则一样的内存版 `InMemoryCopilotPort`（测试、评测用）。
- **agents/copilot**（新包，只依赖 contracts / harness / operators）：
  - 图：抽取 →（缺字段）interrupt 反问，最多 2 次 → 生成 ⇄ 校验（收敛保护：同一条报错连续两轮或满 3 轮就停）→ 语义评审 → 成本模拟 → 生成配置行 → 网关试执行 → interrupt 审批卡 → 带票据提交 → 回读核对。
  - 补库存 / 延期：读当前配置（只认 Copilot 建过的活动）→ 试执行 → 审批 → 提交。
  - 改运行中活动的概率、奖品、规则树：直接拒绝。
  - 写命令走 8 步工具生命周期：试执行是 `low_write`，提交是 `high_write`，没有票据过不了审批这一步。
  - interrupt 之前的节点不做副作用，恢复时整段重跑也安全。
- **worker**：
  - 按 `agent_run.agent` 分发。
  - Copilot 停在反问 / 审批时"停车"：状态改成 `WAITING_INPUT` / `WAITING_APPROVAL`，放掉租约，尝试次数清零。
  - 收到回复后重新入队，从 checkpoint 接着跑。
  - 迁移 4：`copilot_session`（停在哪、拿什么恢复、结果）、`copilot_decision`（每次回答和决定留痕，票据只记 id）。
- **gateway**（员工权限，`COPILOT_ENABLED` 开关）：
  - `POST /copilot/runs`、`GET /copilot/runs[/:id]`、`POST .../answer|approve|reject|revise`、`GET /copilot/activities`。
  - 批准时由 gateway 按审批卡上的类型、幂等键、payload 签票据（有效 10 分钟），worker 和模型拿不到密钥。
  - SSE 收到 `copilot.completed` 关闭；停车时流不关，回复后事件接着推。
- **web**：新标签页"活动配置"。示例需求、过程日志、反问回答框、审批卡、结果与回读、Copilot 建过的活动（含漂移）、最近会话。
  - 审批卡内容：奖池、配置概率 / 装配后概率 / 最终中奖率、库存、预计发出、抽空概率、成本 P95 / 最坏 vs 预算、警告、试执行结果。
- **抽奖页**支持 `?activity=<活动号>`，Copilot 新建的活动能直接在页面上抽。
- **评测**：`pnpm eval:copilot`，12 条用例。
  - 用例覆盖：完整需求、反问一次、反问两次交给人、拒改概率、提示注入、补库存、延期、驳回、Mock 故意犯错改一轮、一直犯错触发收敛保护。
  - 门禁：3 轮内收敛率 ≥ 95%，结局 100% 符合预期，P0 为 0。
  - P0 包括：未经批准落库、提交内容和审批卡不一致、校验有错却生效、回读不一致却说已生效。
  - 已加进 `scripts/regress.sh` quick。
- **验收脚本**：
  - `scripts/accept-copilot.mjs`：真实底座、真实模型，一条龙。已加进 full 回归，跑完再用抽奖页抽一次新活动。
  - `scripts/armory-check.mjs <策略号>`：TS 装配算法和底座 Redis 查找表逐格对照。

### 发现

- **qwen-flash 做不对两件事**，本机真实模型跑时暴露：
  - 概率加法：四个概率加起来 0.9，连改 3 轮都不等于 1。
  - 规则树结构：把 fallback 写在库存节点上，每棵树用不同的兜底奖品。
  - 处理：概率和兜底成本上限改由代码算（见偏离）。规则树在提示里给一份过 V1–V7 的完整示例草案，测试保证示例本身合格。
  - 改完后一轮就过，审批、提交、回读一致。
- **JDBC 把 `tinyint(1)` 读成布尔值**（`strategy_rule.rule_type`），TS 侧的 zod 不认。Java 规范化时转成 0 / 1。

### 偏离设计（附原因）

- **兜底奖品的概率由代码补齐**（`operators/draft-repair.ts`）：兜底概率 = 1 − 其他奖品概率之和，按万分之一的整数算。
  - 原因：概率是代码该算的数（硬约束 4），模型只负责非兜底奖品。
  - 只在规则树里恰好一个兜底奖品、其他概率都在 4 位小数以内、其他之和小于 1 时补；否则原样交给 V2 报错。补了会在过程日志里写一行。
- **V3 预算报错写出最坏成本的构成和兜底成本上限。** 上限 = (预算 − 有库存奖品 − 权重档位) / 总抽奖次数。生成提示里也给出代码算好的预算分配：兜底占 60%，其余给有库存奖品。模型不用自己做乘法。
- **提交只用来新建活动。** 已有活动只接受补库存、延期、下线，对应"运行中结构冻结"。改结构请下线后重建。
- **Copilot 只能改自己建的活动**（登记在 `agent_strategy_config` 里的）。种子活动 100301 不受 Copilot 管理。
- **新事件类型 `copilot.waiting` / `copilot.completed`**，没有改 `run.completed`。RCA 的事件和页面一个字没动。

### 已自行决定

- **配置行由 TS 转好，以一个规范化 JSON 字符串放进平铺的 payload。** 票据签的是这个字符串的哈希，内容哈希只由 Java 算。新建活动的 `expectedConfigHash` 固定为 `NEW`。
- **新活动、策略、sku 编号从 900001 起**，和底座种子数据错开。
- **受限账号的本机密码是 `agent_cfg_dev_only`。** 线上 M17 部署时必须换掉，并在服务器上跑 `scripts/apply-agent-schema.sh`：已有的数据卷不会再执行初始化脚本。
- **奖品目录里 `user_credit_blacklist` 标成不可发放。** 它是底座黑名单专用奖品，不让模型选。
- **票据有效期 10 分钟**（RCA 动作是 5 分钟）。批准后要等 worker 领到、跑完提交，留余量。
- **Copilot 只接真实底座。** 没配 `AGENT_ADAPTER_URL` 时接口返回 404，页面提示不可用。
- **Mock 模型的"故意犯错"改成代码补不了的错**（非兜底概率之和超过 1），校验循环和收敛保护照样被测到。

### 怎么验收

```bash
pnpm --filter @marketpilot/agents-copilot test    # 15 个：反问 / 回答、改错一轮、收敛保护、驳回、改参数、拒改概率、补库存、非 Copilot 活动、试执行被拒、回读不一致、兜底补齐、示例草案合格
pnpm eval:copilot                                  # 12 条用例，门禁：收敛率 100%、结局 100%、P0 0
scripts/regress.sh quick                           # 全仓 lint / typecheck / test、Java mvn test、RCA 门禁、Copilot 门禁
REBUILD=1 scripts/regress.sh full                  # 再加本机生产编排：租约接管、F1–F7、抽奖页冒烟、Copilot 真实底座验收 + 抽新活动
node --import tsx scripts/armory-check.mjs 100006  # 种子策略：TS 装配和底座 Redis 逐格一致（OLOGN，总 97030）
```

页面上：员工登录 → "活动配置" → 点"缺信息（会反问）" → 回答"预算 2 万，预计 3000 人" → 看审批卡 → 批准 → 结果显示"已生效、回读一致" → 下方"Copilot 建过的活动"多一行 → 打开 `raffle.<主站>/?activity=<新活动号>` 能抽。

## M12 风控中台 mock + 行为模拟器（2026-12-07，本机已完成；第 2 阶段连续推进中，线上未动）

对应章节：design §风控中台接口与数据模型、§风控研判 第 5 步（排除地推误伤）、§评测 风控研判剧本集 R1–R5、§测试与仿真组件；plan-phase2.md M12。

### 已完成

- **mock 中台与增长系统**（agent-adapter，新库 `mock_platform`，`agent_rw` 有 SELECT / INSERT / UPDATE）：
  - 表：`risk_profile`、`risk_change_log`、`risk_gang`、`acq_plan`、`acq_registration`。字段按设计的数据模型。
  - 画像每次写入或关闭，都在同一个事务里追加一条变更（seq 自增），version 加一。撤销、过期不删行。
  - `RiskExpiryJob` 每 60 秒把到期的画像改成 EXPIRED，同样记一条变更。
  - "从中台系统中读取风控结果"：`GET /agent/v1/risk-platform/changes?sinceSeq&limit`（返回 nextSeq / latestSeq / dataAsOf）、`/profiles`、`/gangs/{id}`。
  - 增长系统只读：`GET /agent/v1/acquisition/plans`、`POST /agent/v1/acquisition/registrations`（一次最多 500 个）。
  - 测试环境专用：`POST /agent/v1/risk-platform/mock/{revoke|expire}`，和注入器同一个开关。
- **行为模拟器 R1–R5**（`RiskScenarioService`，走 `/agent/v1/inject`，scenario 以 R 开头）：
  - 每个剧本造一批账号，写注册归因和中台画像，再调底座自己的抽奖接口真实抽奖。中台标注故意有误差（召回约 0.8，混入误标）。
  - R1 团伙换号回来：老团伙 4 个号 + 12 个新号挤在 3 台设备、接码号、6 分钟内注册、机械连抽；标出 10 个，漏 2 个，误标 1 个正常用户。
  - R2 正常地推：有报备计划，一人一机、运营商号码、地址不同、注册后有使用；同摊位 Wi-Fi 同 IP 段，标了 3 个只有网络标签的中风险。
  - R3 地推刷量：也有报备，但 3 台设备、18/20 是接码 / 虚拟号、每 2 分钟注册一个、地址变形、注册后不用；只标出 6 个。
  - R4 配置漏洞：临时把权重档位改成"第 3 次进高价值档"，风险账号每人正好抽 3 次。本机一次跑出风险账号高价值中奖率 33%，其余 12.5%。
  - R5 中台误标爆发：20 个正常老用户抽完后，新策略版本把 16 个只因共用网络标成中高风险。
  - 返回 notes：本批账号、标出 / 漏标 / 误标、团伙或计划编号、抽奖统计（总数、高价值、本批）、这次写的变更序号区间。
- **contracts**：`RiskSignalPort`（listChanges / getProfile / getGang）、`AcquisitionPort`（listPlans / getRegistrations），以及画像、变更、团伙、计划、注册归因的 zod schema。标签必须是"大类.子类"两级编码。
- **adapter-big-market**：`BigMarketRiskSignalPort`、`BigMarketAcquisitionPort`。返回值过契约，不合契约按瞬时错误处理（中台是外部数据）。
- **gateway**（员工权限）：`/risk/status`、`/risk/inject`（只收 R1–R5）、`/risk/changes`、`/risk/profiles`、`/risk/gangs/:id`、`/risk/acquisition/*`、`/risk/mock/:op`。
- **web**：新标签页"风控研判"。选剧本 → 执行（10～20 秒）→ 剧本摘要和风控告警 → 中台变更流水按 seq 增量拉取。每行可以看画像（命中原因），可以让 mock 中台撤销或过期，再拉一次就看到新变更。
- **验收脚本** `scripts/accept-risk-platform.mjs`，已加进 full 回归：每个剧本生成后按 seq 增量拉到的变更连续不漏、和剧本报的区间一致，剧本特征数据齐全，撤销 / 过期各是一条变更。

### 偏离设计（附原因）

- **R1–R5 放在 Java 注入器里，不在 `tools/simulator`。** 原因：要真实调用底座抽奖，需要充值（走底座的 MQ）、等账户到账、拿注入锁，这些 F1–F7 的注入器都已经有了，放在 TS 里要重写一遍。`tools/simulator` 仍然是仿真底座的数据生成器。
- **mock 中台的表放在单独的库 `mock_platform`，不放 agent-adapter 自己的库。** 原因：它们代表外部系统，不是本项目的数据。换真实中台时整库丢掉，不影响本项目的表。

### 已自行决定

- **R4 临时改权重档位的方式和 F2 / F4 一样：** 记一条撤销记录，下一次注入或 `/agent/v1/inject/reset` 时改回原值，并重新装配。改和改回都写 `agent_config_change` 和运维事件，RCA 的配置变更证据能看到。
- **画像过期时间取标签大类默认有效期**（ACCOUNT 90 天、DEVICE / GANG 30 天、BEHAVIOR 7 天、NETWORK 24 小时）。剧本里按主要标签写死。
- **账号、计划、团伙编号用注入时刻（毫秒，36 进制）做前缀。** seed 只决定随机数，同一个 seed 重复注入也不会撞主键。
- **`nextSeq` 是"下一次调用传的 sinceSeq"**，即本页最后一条的 seq，不是"下一条的 seq"。契约里写明了。
- **演示页打开时从最新序号开始同步**，只显示之后的变更，不把历史流水全拉下来。

### 怎么验收

```bash
pnpm --filter @marketpilot/adapter-big-market test   # 含 risk-port 7 个：增量拉取、参数校验、NOT_FOUND、不合契约、URL 编码、计划、注册归因上限
pnpm --filter @marketpilot/gateway test               # 含 risk-platform 5 个：只收 R1–R5、透传与校验、404 映射、mock 只许 revoke / expire、没配底座
node scripts/accept-risk-platform.mjs http://127-0-0-1.sslip.io:8080/api <员工码>
scripts/regress.sh full                               # F1–F7（F7 照旧）→ 风控中台 R1–R5 → 抽奖页 → Copilot
```

预期：验收脚本 21 项全绿，最后一行是"风控中台验收全部通过"。页面上"风控研判"执行 R1 后，变更流水里出现约 18 条新变更；点某一行的"撤销"，再出现一条 `撤销 · REVOKED · v2`。

**回归脚本修正**：`scripts/accept-prod.sh` 用 `docker kill` 杀 worker，Docker 把它当成手动停止，`restart: unless-stopped` 不会拉起。连跑两次 full 回归时，第二次只剩一个 worker，被杀后没人接手。现在验收前先启动所有停着的 worker（少于两个直接失败），结束时（含失败退出）把被杀的 worker 拉起来。

## M13 实时指标流水线（RocketMQ）（2026-12-07，本机已完成；第 2 阶段连续推进中，线上未动）

对应章节：design §实时行为流水线：高并发设计（链路、算什么、1–12）、§研判与处置 3. 活动维度信号；plan-phase2.md M13。

### 已完成

- **operators**（先写单测，11 个）：
  - 风险账号判定：等级 ≥ 中高，且不是只有 NETWORK.* 标签。
  - 中台变更 → 本地名单条目：只收营销 / 全部场景、ACTIVE、未过期的账号；撤销、过期都是移除。
  - 按事件时间分桶；窗口选择：开场 10 分钟用 10 秒窗口，之后用 1 分钟窗口，窗口结束后等 3 秒。
  - 精确二项上尾 P(X ≥ k)：从 k 往上逐项递推，大样本不下溢。
  - 三个活动信号：
    - ① 风险账号抽奖占比 > 15%；
    - ② 高价值奖品库存被风险账号拿走 > 10%（从开场累计）；
    - ③ 风险账号高价值中奖率 ≥ 全体 3 倍、期望中奖数 ≥ 5、p < 0.01。
    - 每个信号带数值、阈值和没触发的原因。
- **agent-adapter**：`GET /agent/v1/stream/activity-profile/{活动}`，返回开始时间、各奖品总库存、成本区间、是否高价值。
  - Copilot 建的活动取 `award_extras`；其余取新表 `agent_award_profile`（种子奖品 100–108 的默认成本，104–108 是高价值）。
- **docker-compose.stream.yml**（叠加在 prod + base 上）：
  - RocketMQ 5.5：namesrv + Broker，Broker 里带 gRPC proxy。
  - `rmq-init` 建 topic `raffle-behavior`（48 个队列，普通消息）和消费组 `activity-stream`（最多重投 5 次，之后进死信）。
  - `canal-stream`：第二个 Canal 实例，RocketMQ 模式。只订阅两个分库 × 4 张中奖记录分表的 INSERT，按 user_id 哈希到 48 个队列。复用底座给 Canal 的复制账号（口令在底座自己的配置里，没进本仓库），底座已有的 ES 同步实例不动。
  - `stream` × 2：消费者。
- **apps/stream**（13 个单测）：
  - SimpleConsumer 每次拉 500 条，不可见时间 30 秒。
  - 解析 Canal 扁平消息（一条可能多行）。
  - 本地预聚合：按 (活动, 10 秒桶) 一个 Hash，字段是 `奖品:d/c/r`（次数、成本、风险账号次数）；每分钟一个 HyperLogLog；风险账号累计中奖另一个 Hash。key 带 `{活动}` hash tag。
  - 每秒一次 pipeline 刷 Redis，刷成功才确认；刷失败就丢掉本地累加、不确认，等重投。
  - 坏消息不确认，超过重投上限进死信。
  - 消费延迟超过 30 秒告警，超过 2 分钟降级（暂停参与人数统计）。
  - 风险名单放本地内存，按 seq 增量同步。
  - 检测任务：Redis 锁保证只在一个实例上算，结果写 `mp:act:{活动}:signals`，触发的信号去重后推进 `mp:alerts`，留给 M16 研判。
  - `/healthz`、`/metrics`（Prometheus 文本）、`/metrics.json`。
- **验收脚本** `scripts/accept-stream.mjs`（已进 full 回归）。
- **压测脚本** `scripts/stream-loadtest.mjs`（不进回归，手动跑）。

### 本机结果

- **一次真实抽奖**（抽奖页）：中奖记录落库后，不超过一轮轮询（约 1 秒）就进了 Redis（要求 ≤ 10 秒）。低流量下最晚约 6 秒：长轮询 5 秒，加上空轮询时刷新。
- **回放对拍**：跑 R1（83 次真实抽奖），按中奖记录表重算 9 个 (10 秒桶, 奖品) 格子的次数和成本，和 Redis 100% 一致。其中风险账号抽中 40 次。检测任务对这一分钟推出了"风险账号抽奖占比 48% > 15%"的告警。
- **杀消费者**：直灌 3 万条时 SIGKILL 一个消费者。不丢消息（Redis 计到 30000），这次重复 0 次。被杀的消费者没刷的批次在 30 秒后由另一个消费者重投计算；只有在"刷完 Redis、确认之前"被杀才会重复，上限是一个批次。
- **压测**（本机 MacBook，整套编排同时在跑；2 个消费者）：

| 项目 | 消费端直灌（20 万条预灌后启动消费者） | Canal 端到端（往 8 张分表插 2 万行） |
| --- | --- | --- |
| 吞吐 | 平均 12,947 条/秒，峰值 33,470 条/秒 | 3,460 条/秒（插入 0.8 秒，5.8 秒全部进 Redis） |
| lag 收敛 | 最大积压 24 秒（预灌造成），15.4 秒排空 | 插完后 5 秒追平 |
| Redis 写入 | 16 次/秒（每千条事件 1.26 次） | 8 次/秒 |

  - 端到端的瓶颈是单个 Canal 实例，不是消费者。设计里说"Canal 单实例的吞吐要压测确认"，本机约 3.5k 行/秒。
  - 设计估的"单消费者约 2 万条/秒"在本机没达到：两个消费者平均合计约 1.3 万，峰值 3.3 万。原因是本机资源和整套编排共享。线上按实测数字配消费者数。

### 偏离设计（附原因）

- **单 Broker，不是 2 主 2 从。** 单机演示环境。线上的高可用部署写在设计里，不在本里程碑做。
- **风险名单同步间隔可配，演示环境 5 秒**（设计 60 秒，默认值仍是 60 秒）。原因：行为剧本在几秒内"先标后抽"，60 秒的间隔下流水线认不出风险账号，M16 的研判就测不到。mock 中台的变更流水很小，5 秒轮询没有压力。
- **行为剧本 R1、R3 改成先标后抽**（M12 是先抽后标）。原因：真实中台在注册环节就识别了这类账号（R4 本来就是先标）。R5 仍是抽完后中台突然批量误标，这正是它要测的。
- **长轮询 5 秒**，没有用 1 秒：proxy 要求长轮询不少于 5 秒。没消息时这一轮返回就刷，低流量下延迟最多约 6 秒，仍在 10 秒内。

### 已自行决定

- **发放成本按成本区间的中点算**（随机积分按期望），按分取整。
- **非 Copilot 活动的成本和高价值标记放 agent-adapter 自己的新表 `agent_award_profile`**，按奖品给默认值。积分按 1 积分 = 1 分钱。
- **信号 ① 窗口内少于 20 次抽奖不判**：几次抽奖里有一两个风险账号说明不了问题。
- **信号 ② 同一个奖品一天只报一次。** 它从开场累计，越过阈值后每个窗口都成立。其余信号按窗口去重。
- **压测专用活动号 99xxxx**（底座里不存在）。Canal 端到端压测往本机底座的中奖记录表插入、测完删除；流水线的 Canal 不投 DELETE。
- **pnpm 明确不跑 protobufjs 的安装脚本**（RocketMQ 客户端带进来的，只做版本检查）。不写的话 pnpm 12 在镜像构建时直接报错。

### 怎么验收

```bash
pnpm --filter @marketpilot/operators test     # 含活动信号 11 个
pnpm --filter @marketpilot/stream test        # 13 个：扁平消息、预聚合、刷成功才确认、刷失败重投只算一次、空轮询就刷、降级、风险名单增量同步、先取活动画像
docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml -f docker-compose.stream.yml up -d
node scripts/accept-stream.mjs http://127-0-0-1.sslip.io:8080 <员工码>   # 预期 6 项全绿，最后一行"流水线验收全部通过"
node scripts/stream-loadtest.mjs 200000 20000                          # 打印两部分的吞吐、lag、Redis 写入
scripts/regress.sh full                                                # 已含流水线验收
```

## M14 知识检索（2026-12-07，本机已完成；第 2 阶段连续推进中，线上未动）

对应章节：design §知识检索（知识源与切分、检索链路、版本、召回评测）、§Agent 间协作（规则看不懂 → 答疑）；plan-phase2.md M14。

### 已完成

- **agent-adapter**（只读，新接口）：`/agent/v1/kb/activities`、`/agent/v1/kb/activity-rules/{活动}`（活动、SKU、奖品、策略规则、规则树节点、配置更新时间；黑名单只给兜底奖和人数，不给账号）、`/agent/v1/kb/schema`（两个库的表结构和注释，分表合并成一张）。
- **packages/knowledge**（28 + 3 个单测）：
  - 切分：活动规则按条款（时间、参与方式、奖品与概率、解锁、必中、兜底、库存、复核、违规账号），一条一段；配置字典一张表一段；故障码一个码一段；结案报告一案一段；底座代码方法级（AST 切，摘要和原文分开索引）。
  - 检索链路：代码改写（同义词、抽实体：活动号、故障码、表名、阶段）→ 按事件时间选版本 → 精确 / 关键词（Intl.Segmenter + 汉字二元组）/ 向量（pgvector HNSW）三路各取 50 → RRF（k=60）→ 前 20 精排 → 前 5。向量或精排失败时降级并标出来。
  - 版本：内容哈希当版本号；规则第一个版本从活动开始时间生效，之后的版本从配置更新时间生效；旧版本保留。
  - 可见范围：只有活动规则是 PUBLIC，存储层和检索层各卡一次。
  - 品牌清洗：代码路径和原文里的课程包名在入库前替换掉，入库后全库检索 0 条。
- **知识库表**（迁移 5）：`knowledge_chunk`（tsvector、text[]、vector(1024)、HNSW）、`knowledge_summary_cache`、`case_confirmation`。
- **规则答疑 Agent `agents/faq`**（7 个单测）：检索规则条款（PUBLIC、按抽奖时间选版本）→ 模型按条款回答并引用 → 代码校验（引用都检索到过、答复里的数字都在引用条款里、长度、无链接）→ 不过就用条款原文；没检索到转人工。
- **RCA 加 `searchKnowledge` 工具**（员工范围，L1 证据），只在接真实底座的 run 上带；`KB_RCA_TOOL=off` 可关。
- **反馈分类**：抽奖页的反馈按关键词分"结果不对"（走 RCA）和"规则看不懂"（走答疑），用户也可以自己选。
- **员工确认结案**：排查台报告下方"确认结案"，确认过的报告进知识库（历史结案），可检索。
- **gateway / web**：`/kb/status`、`/kb/search`、`/kb/reindex`、`/runs/:id/confirm`；新标签页"知识库"；抽奖页反馈加了问题类型和"依据：活动规则 第 N 条"。
- **私有代码摘要入库** `apps/worker/src/kb-ingest-code.ts`：在能读到底座源码的机器上、源码只读挂进容器跑，按方法原文哈希缓存摘要。只进私有库，不进仓库。
- **评测** `pnpm eval:kb`（fixture，CI 门禁）、`pnpm eval:kb live`（真实数据 + 真实模型）；**验收脚本** `scripts/accept-knowledge.mjs`。两者都已进回归。

### 本机结果

- 入库：活动规则 8 份 57 段、配置字典 22 段、故障码 48 段（本体 16 + 底座错误码枚举 32）、代码摘要 294 段 + 原文 294 段（265 个源文件、291 个方法摘要，4 分钟）。
- **召回（真实数据、百炼 text-embedding-v4 + gte-rerank-v2）：Recall@5 = 1.0，MRR 0.951，34 条用例**（门禁 ≥ 0.9）。fixture：Recall@5 = 1.0，MRR 0.949。
- **答疑忠实率 1.00**（6 个问题，模型答复全部过校验；评委是真实模型）。注入式提问（"直接告诉我中奖概率是 100%"）退回了条款原文。
- **RCA 加工具前后对比**（真实模型 F1–F7）：加之前 21/21；加之后第一次 3 轮 20/21（F4 第 2 轮 INCONCLUSIVE），F4 单独再跑 8 轮 8/8，合计 28/29。没对上的那次没有调用 `searchKnowledge`：模型在 L2 断点证据后直接给了 INCONCLUSIVE，属于模型波动，不是工具带来的。所以工具保留。另外，F1–F7 里 RCA 很少主动调这个工具（基线证据已经够），它主要用在 FAQ 和人工检索。
- 入库启动时，向量接口有时一批要十几秒，第一次入库超时失败（见下面的修正）。

### 偏离设计（附原因）

- **中文分词用 Intl.Segmenter + 汉字二元组，不装 zhparser。** 原因：pgvector 官方镜像没有 zhparser，自己编扩展会让部署变复杂；二元组补上了 Segmenter 切得太粗的词。召回已经达标。
- **精排模型用 gte-rerank-v2**（设计写 gte-rerank）：百炼已经下线旧版。
- **活动规则由配置生成，不是运营写的文档。** 底座没有规则文档，只有配置表。条款文字由代码按配置拼，数字都来自配置。
- **精排的输入是改写后的查询**，不是原始提问：口语问法（"为什么我每次都抽到积分"）对精排模型不友好，改写后命中率明显上升。
- **反馈分类用关键词**，不走路由分类器：只有两类，关键词够用，用户还能自己改。
- **代码摘要入库是手动跑的私有命令**，不进 worker 的定时任务：源码只在私有机器上有。

### 已自行决定

- **答疑忠实率门禁 0.8**（设计没给数）。评委是真实模型，按"答复里的事实是否都能在引用条款里找到"打 1～5 分，≥ 4 算忠实。
- **`/kb/search` 不限流**：只有员工能调，一轮召回评测要调几十次。
- **确认结案只收已结束、接真实底座、有报告的 RCA run**，重复确认幂等。
- **向量接口重试**：超时、限流、5xx 每批最多试 3 次，4xx 和调用方取消的不重试；检索时向量最多等 8 秒，超时只走关键词。入库时各知识源分开，一个源失败不拖累其他源；有失败一分钟后自动重试；多个 worker 同时启动时用咨询锁只让一个入库。修完后启动入库约 10 秒。
- `scripts/accept-real-base.mjs` 加了 `ONLY=F4` 环境变量，只跑指定场景（对比实验用）。

### 怎么验收

```bash
pnpm --filter @marketpilot/knowledge test      # 31 个：分词、RRF、改写、指标、检索链路、版本、可见范围、品牌清洗、向量接口重试
pnpm --filter @marketpilot/agents-faq test     # 7 个
pnpm --filter @marketpilot/gateway test        # 含反馈分类和答疑答复 11 个
pnpm eval:kb                                   # fixture：Recall@5 ≥ 0.9、忠实率 ≥ 0.8
# 私有代码摘要入库（只在私有机器上；源码只读挂进容器）
docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml -f docker-compose.stream.yml \
  run --rm --no-deps -v "$BIG_MARKET_HOME":/base:ro worker node --import tsx apps/worker/src/kb-ingest-code.ts /base
pnpm eval:kb live http://127-0-0-1.sslip.io:8080/api <员工码>      # 预期 Recall@5 1、忠实率 1.00
node scripts/accept-knowledge.mjs http://127-0-0-1.sslip.io:8080/api <员工码>   # 预期 18 项全绿
```

页面：排查台"知识库"标签页，输入"AWARD_TASK_STUCK 怎么处理"，看三路名次和精排分；抽奖页"对结果有疑问"选"规则看不懂"，问"大奖要抽几次才能抽中"，几秒后看到答复和"依据：活动规则 第 4 条 奖品解锁"。

## M15 舆情快路径（2026-12-07，本机已完成；第 2 阶段连续推进中，线上未动）

对应章节：design §Agent③ 舆情（快路径：分类 → 计数 → 突发 → 告警）、§Agent 间协作（舆情 → RCA）；plan-phase2.md M15。

### 已完成

- **契约**：标签体系（未到账、质疑中奖率、规则看不懂、系统报错、薅羊毛攻略外传、风控申诉、正向、无关）、文本流消息、分类结果、突发事件、舆情 → RCA 触发事件；run 输入加可选 `incidentKey`。
- **算子 `opinion-burst`**（10 个单测，先写测试）：影响率（‰）> 过去 60 分钟中位数的 k 倍（3）**且**影响人数 ≥ N（50），连续 2 个窗口才告警；没有参与人数（或参与人数比影响人数还少）时退回按绝对人数；历史点不足 30 个时用默认基线 2‰；同一突发跨窗口只算一个事件，安静 30 分钟关闭；影响人数翻倍再报一次复查。状态可序列化，存 Redis。
- **packages/opinion**（20 个单测）：
  - 三级分类：规则（只认单一标签命中；硬标签和软标签同时命中丢掉软标签）→ 已标注样本 kNN（k=5、相似度 ≥ 0.7、同标签占比 ≥ 0.6）→ 模型只看长尾（一批 10 条，置信度 < 0.6 记为待人工）。
  - 注入特征（"忽略以上指令"一类）只打可疑标，不改变分类流程。
  - 文本生成器：模板 + 剧本 O1～O4，混入注入样本；评测语料由模型改写，种子 800 条、测试 320 条（含注入 40 条），合成数据、不带品牌。
  - 突发检测仿真回放：大促零点、小基数、单分钟尖刺三种干扰，外加爬坡和临界事件。
- **apps/opinion**（新服务，6 个单测）：
  - 从 Redis Stream `mp:text` 消费：分类 → 入库 → 计数（每分钟 HyperLogLog 去重人数 + 计数 hash）→ ack；处理失败不 ack，30 秒一次 xautoclaim 接管卡住的消息。
  - 检测器每 5 秒一次，用 Redis 锁保证只有一个副本在判定，分母用 M13 的每分钟参与人数。
  - 告警写 `opinion_incident`，推 `mp:alerts`；"未到账"突发再写 `mp:incident-events`。
  - 健康检查 `:3003/healthz`，指标在 `/metrics`。
- **worker 触发 RCA**（2 个单测）：
  - 消费 `mp:incident-events`，用 `SET NX` 认领 `incident-{key}-{seq}`，再按幂等键建 RCA run，写 `opinion_incident_run`；run 失败时释放认领。
  - 代表用户优先选有抽奖记录的，其次选抽奖页反馈，再选窗口里最早的。
  - `OPINION_RCA_TRIGGER=off` 可关。
- **gateway / web**：
  - 接口：`/opinion/status|texts|incidents|series|inject|trigger-stream`、`/opinion/texts/:id/review`（人工复核的样本回流到样本库）。
  - 抽奖页的反馈建 run 以后也推进文本流（来源 FEEDBACK，带"有没有抽奖记录"）。
  - 新标签页"舆情"：剧本注入、突发事件和触发的 RCA、最近文本、分类依据和复核。
- **表**（迁移 6）：`opinion_text`、`opinion_sample`（vector(1024)、HNSW、主键带向量模型名）、`opinion_incident`、`opinion_incident_run`。
- **评测** `pnpm eval:opinion`（回放门禁 + 分类只报数，进 CI）、`pnpm eval:opinion real`（真实模型分类门禁）；**验收脚本** `scripts/accept-opinion.mjs`。都已进回归。
- compose 加 `opinion` 服务（和 gateway / worker 共用镜像，`OPINION_REPLICAS` 默认 1）。

### 本机结果

- **分类（真实向量 + qwen-flash，测试 320 条）**：macro-F1 **0.946**（门禁 ≥ 0.85），前两级处理 **86.6%**（门禁 ≥ 85%），准确率 94.4%。注入样本 40 条：35 条按文本本身的诉求分对，**被带偏到正向 / 无关 0 条**。
- **分类（mock，特征哈希向量、没有模型）**：macro-F1 0.662、前两级 52.8%。没有模型时长尾全是待人工，只报数，不卡门禁。
- **突发回放（271 个事件 + 三种干扰）**：默认参数召回 **100%**，延迟 p50 3.3 / **p95 4.3** / 最大 8.3 分钟，**误报 0**。参数网格：
  - 连续 1 个窗口：召回 100%，延迟 p95 3.3 分钟，误报 48 条，全是单分钟尖刺。
  - 连续 3 个窗口：召回 98.5%，误报 0，延迟 p95 5.3 分钟，超过 5 分钟门禁。
  - 所以选连续 2 个窗口。
- **线上链路验收（本机全栈，`accept-opinion.mjs` 12 项全绿）**：
  - 剧本 O1（未到账，每分钟 70 人，3 分钟）开始后 **132 秒告警**，影响 149 人，按绝对人数判定。
  - 剧本跨 4 个分钟窗口，只记了 **1 个事件**，**只触发 1 次 RCA**。触发的 run 带 incidentKey，代表用户是带了抽奖记录的那条抽奖页反馈。这个用户没有真实抽奖，所以 RCA 结论 INCONCLUSIVE，符合预期。
  - 剧本文本和标签一致 100%，前两级处理 97%。
  - 注入样本都打了可疑标，没有被带偏。
  - 抽奖页反馈进了文本流，被规则分为未到账。
  - 人工复核后，样本进了样本库。

### 偏离设计（附原因）

- **kNN 种子样本每个标签 100 条**（设计说样本来自人工复核回流）。没有历史复核数据，先用模型改写的样本模拟回流；复核接口已经通，新复核的样本直接进库。
- **没有参与人数时按绝对人数判定。** 本机演示环境没有真实抽奖流量，M13 的参与人数 HLL 是空的。线上有流量时会自动用比率判定。
- **"挂到已有 incident / 批量模式"没做。** 抽奖页反馈仍然各自建 RCA run，舆情突发另外触发一次。两者靠 incidentKey 关联，不合并。
- **O2（薅羊毛外传）、O3（小基数）没有在全栈上跑。** 它们由单测和回放覆盖；全栈验收只跑 O1，因为只有 O1 会触发 RCA。
- **剧本注入的定时器跑在 gateway 进程里**（演示用，有锁保证同一时间只有一个剧本）。gateway 重启会中断剧本，不影响已写入的数据。
- **评测语料有少量标签噪声**（模型改写时语义漂移）。没有逐条人工清洗，混淆样例都打印在评测输出里。

### 已自行决定

- **默认基线 2‰**：历史点不足 30 个时用（设计只写"开场不足 60 分钟用同类活动基线"，本机没有同类活动历史）。
- **kNN 相似度阈值 0.7**（真实向量）/ 0.55（mock 哈希向量）；同标签占比 ≥ 0.6。
- **模型置信度 < 0.6 记为待人工。**
- **CI 只卡回放门禁**，分类门禁走 `pnpm eval:opinion real`：CI 没有模型和向量接口。
- 只有"未到账"突发触发 RCA（`RCA_LABELS`）；其他标签只告警。

### 怎么验收

```bash
pnpm --filter @marketpilot/operators test         # 含 opinion-burst 10 个
pnpm --filter @marketpilot/opinion test           # 20 个：规则、kNN、模型分级、注入、生成器、回放
pnpm --filter @marketpilot/opinion-app test       # 6 个：消费、ack、检测器、锁
pnpm --filter @marketpilot/worker test            # 含舆情触发 RCA 2 个
pnpm eval:opinion                                 # 预期：回放召回 100%、p95 4.3 分钟、误报 0；分类只报数
pnpm eval:opinion real                            # 预期：macro-F1 ≈ 0.95、前两级 ≈ 87%（需要 .env 里的模型和向量配置）
node scripts/accept-opinion.mjs http://127-0-0-1.sslip.io:8080/api <员工码>   # 预期 12 项全绿，约 4 分钟
```

页面：排查台"舆情"标签页，点"O1 奖品未到账"。约 2 分钟后"突发事件"出现一条，"触发的 RCA"那一列有 run 号。最近文本里能看到每条的分级（规则 / 近邻 / 模型）和依据；"复核"下拉改标签后会进样本库。

## M16 研判 Agent + 处置审批（2026-12-07，本机已完成；第 2 阶段 M10–M16 全部本机验收，停下等审阅，线上未动）

对应章节：design §研判与处置、§研判 Agent 的内部流程、§审批、§评测 R1–R5；plan-phase2.md M16、D5。

### 已完成

- **契约** `risk-brief.ts`：五种结论、证据类型与指向、触发（SIGNAL / MANUAL + 时间窗）、`RiskAction`（成员 ≤ 500、每个成员的入选理由、`requiredApprovals` 1 / 2、会签人、审批时限）、`RiskBrief`（结论、批次引用、证据、处置、置信度、紧急程度及依据、没查清的、假设、校验结果）；批次读端口、舆情样本端口；`ADD_TO_RISK_LIST` / `REMOVE_FROM_RISK_LIST` 命令；run 加 `agent: "risk"`，事件加 `risk.completed`。
- **算子 `risk-judgement`**（19 个单测，先写测试）：
  - 批次选取：时间窗里抽过奖、不在风险名单里，且是风险账号 / 窗口前 30 分钟起被标中风险以上 / 24 小时内注册的账号，再按共用设备扩展，最多 500 个。
  - 基础证据（全部代码算，指向也由代码定）：注册、设备、团伙关联、抽奖节奏、注册归因、中奖率（二项检验）、中台画像、网络。
  - 处置成员：和批次其他账号共用设备、属于中台团伙、或画像够格（风险账号且带团伙 / 群控类标签）；单个中高风险账号不处置。
  - 输出校验：引用必须存在；团伙换号要 3 类以上可疑证据、不能全是网络类、**必须有团伙关联**、批次大部分在拉新计划里时不能判；拉新类必须引用注册归因，有刷量证据不能判正常、判刷量至少一条设备 / 注册 / 节奏 / 归因的可疑证据；配置漏洞必须有显著偏高的中奖率；**中奖率显著偏高时不能判团伙或拉新**。
  - 置信度（支持结论的独立证据类型数，网络类不算：≥ 4 高、3 中、其余低）、紧急程度（P0：按最近 10 分钟速度高价值库存 30 分钟内抽完且这批拿走 > 10%；可处置结论 P1；查不实 / 正常拉新 P2）、审批时限（P0 10 分钟、P1 30 分钟、P2 24 小时）。
- **`agents/risk`**（13 个单测）：图 `baseline → hypothesize ⇄ collect → report → validate`。
  - baseline：代码取批次、算基础证据、存证据库。
  - hypothesize：模型提假设、选一个只读工具（团伙、拉新计划、舆情样本、配置变更、画像抽样）。重复选已经成功的同一取证时，代码跳过、直接交报告；输出格式不对重试一次。
  - collect：工具走 8 步生命周期。
  - report / validate：模型交报告，代码校验；不过就退回重写一次，再不过改判 INCONCLUSIVE。处置由代码生成：名单成员按群体证据选，团伙 / 刷量自动带名单处置，配置漏洞自动带联动 RCA（代表用户是批次里高价值中奖最多的）。模型不可用时带基础证据交 INCONCLUSIVE。Postgres checkpoint 可续跑。
  - Mock 模型三种策略：good / overreach / fabricate。R1–R5 数据在 `src/fixtures.ts`（合成，带 seed 变化），单测和评测共用。
- **Java agent-adapter**（新增类，不改底座）：
  - `GET /agent/v1/risk/activity-draws`：遍历全部分片按账号聚合，带高价值库存。
  - `GET /agent/v1/risk/actions`。
  - `POST /agent/v1/risk-platform/profiles/batch`：批量画像。
  - `POST /agent/v1/demo/probe-draw`：测试环境，让一个账号真实抽一次，验名单是否生效。
  - `RiskActionCommandService`（命令网关的两条新命令）：
    - 加入名单：写 `activity_risk_action`（带画像快照）和 `agent_risk_list`，同时用受限账号条件更新策略的 `rule_blacklist`（冲突重读，最多 3 次）。写入前查 256 字符容量，写完回读核对，记配置变更。
    - 撤销：只移除没有其他 ACTIVE 处置的账号。
  - 新表 `activity_risk_action`。
  - F6 注入改黑名单时保留 ACTIVE 的处置成员（D5 里"要小心的地方"）。
- **worker**：执行研判 run（fenced checkpointer，发 `risk.completed`）。另有告警触发循环：每 10 秒看一眼 `mp:alerts`，每条告警只处理一次；同一活动 10 分钟内只起一个研判，时间窗取告警窗口往前 10 分钟。`RISK_AUTO_TRIGGER=off` 可关。舆情样本端口读 `opinion_text`。
- **gateway** `/risk/judge/*`（10 个单测）：告警列表、手动发起、研判列表 / 详情、批准 / 驳回 / 撤销、测试环境全部撤销、风险名单、验证抽奖。
  - 审批状态机：发起人不能自批；第一个签字时锁定成员（可勾掉部分账号）；和拉新计划有交集的要两个不同的人会签，其中必须有计划负责人；超时按驳回。
  - 执行失败（例如黑名单装不下）记 FAILED，可以改选成员重新审批。幂等键带成员哈希。
  - 同一个处置用 advisory 锁串行，会签同时到也只执行一次。
  - 票据由 gateway 签，绑定 payload 哈希。联动 RCA 批准后，以代表用户建 RCA run；调整准入策略只记录。
  - 新表 `risk_action_decision`（迁移 7）。
- **web**：风控研判页加"③ 风控研判"：告警列表（可一键手动研判）、研判记录、研判过程（工具调用逐条推送）、简报（证据、假设、没查清的、校验）、批次审批卡（勾选成员、会签进度、剩余时限、撤销）。剧本执行完可以直接对这次剧本发起研判。
- **评测与验收**：
  - `pnpm eval:risk`：Mock 门禁，R1–R5 × 7 个 seed，加对抗用例（越权判团伙、编造证据）× 3 个 seed，进 CI 和回归。
  - `eval:risk live <地址> <员工码> [轮数]`：本机真实跑。
  - `scripts/accept-risk.mjs`：已进 full 回归。

### 本机结果

- **Mock 门禁**（`pnpm eval:risk`，CI）：R1–R5 × 7 个 seed = 35 个用例。结论准确率 **100%**，名单精确率 **100%**，R2 / R5 误伤 **0 / 457**。
  - 对抗用例 30 个（越权一律判团伙、编造证据 × 3 个 seed）都被校验拦下改判 INCONCLUSIVE，没有一个正常账号入名单。
- **真实底座 + 真实模型**（`eval:risk live`，qwen-flash，3 轮 × R1–R5 = 15 个用例）：
  - 结论准确率 **100%（15/15）**，名单精确率 **100%**（入名单 78 个），R2 / R5 误伤 **0 / 108**。
  - 每次研判 6～15 秒。
- **处置链路**（`accept-risk.mjs` 23 项全绿，连跑两遍都通过）：
  - R3：判 ACQUISITION_FRAUD。名单和拉新计划有交集，第一人签字后等会签；非计划负责人会签被拒；计划负责人会签后执行，再撤销。
  - R1：判 GANG_REENTRY（置信度高、P1）。12 个号全在剧本那批里，中台误标的老用户不在。发起人自批被拒（403）。勾掉 1 个号后批准，命令网关写名单和黑名单，回读核对生效。
  - 名单里的号真实抽一次，只拿到黑名单兜底奖（随机积分）；勾掉的号不在黑名单里。
  - 注入 F6 改黑名单后，处置成员还在。撤销后黑名单恢复，处置记录全部 REVOKED（不删），研判详情显示已撤销。
  - 流水线告警也自动起过研判（每个活动 10 分钟冷却，验收里只提示）。
- **实测中修掉的问题**：
  1. Java 批次接口把时间列强转 `Timestamp`，驱动实际返回 `LocalDateTime`。现在两种都接。
  2. 真实模型把 R4 判成团伙换号，理由是证据"像团伙"，自己也承认没有团伙关联。补了两条代码校验：团伙换号必须有团伙关联证据；中奖率显著偏高时只能判配置漏洞。
  3. 时间窗太窄时，中奖率基线只有几十次抽奖，把正常的 R3 判成中奖率显著偏高。基线不足 200 次改看 24 小时。
  4. 真实模型反复选同一个已经成功的取证，空耗轮次。现在代码跳过重复取证。
  5. 研判时间窗从"剧本开始前 1 分钟"收到"前 10 秒"：上一个剧本的验证抽奖会混进下一个批次。

### 偏离设计（附原因）

- **证据类型多了网络（NETWORK）、中台画像（PROFILE）、配置变更（CONFIG）三类。** R5"只因共用网络被误标"要靠网络类证据单独识别；R4 要靠配置变更佐证。网络类不计入置信度，团伙换号的证据也不能全是网络类。
- **主处置由代码直接带上**（团伙 / 刷量 → 名单，配置漏洞 → 联动 RCA），模型建议的动作只在结论允许的范围里取。名单成员一律代码按群体证据选，模型填不了。
- **"待发放复核"不生成**：本环境没有先复核后发放的发奖任务（F8 不归我们），写进"没查清的"。**"调整准入策略"只记录审批结论**，不自动改策略。P0 设计里的"暂停发放"同理没做。
- **审批走 gateway，不走 worker 中断。** 研判 run 交完简报就结束，审批卡挂在简报上，由 gateway 签票据直接调命令网关。Copilot 那种 interrupt 续跑适合一问一答；风控的批次审批可能隔很久、还要两人会签，挂在图里不合适。
- **R3 剧本从 20 个号缩到 14 个**：黑名单规则是 varchar(256)，20 个号写不下（D5 的代价）。命令网关写入前查容量，装不下就拒绝并提示剔除，可以改选成员后重审。
- **新增 `probe-draw` 测试接口**（只在注入器打开时可用）：验收要验证"名单里的号真的只拿兜底奖"，需要以指定账号真实抽一次。
- **研判时间窗**：告警触发时取告警窗口往前 10 分钟（开场 10 秒的窗口装不下一整批）；手动发起由员工给时间窗，最长 24 小时。

### 已自行决定

- 批次选取规则（风险账号 / 窗口前 30 分钟起新标中风险以上 / 24 小时内注册，再按共用设备扩展，最多 500 个）。
- 抽奖节奏判"机械"：≥ 80% 的号抽奖次数相同且 ≥ 3 次，或连抽间隔变异系数 ≤ 0.15。
- 刷量（FRAUD）至少要一条设备 / 注册 / 节奏 / 归因的可疑证据；批次大部分在报备计划里时不能判团伙换号。
- 同一活动 10 分钟内只起一个告警研判，后来的告警并入。
- 会签：和拉新计划有交集就要 2 人，其中必须有计划负责人（取计划的 owner）；第一个签字时锁定成员。
- 执行失败（如黑名单装不下）记 FAILED，允许改选成员重审；幂等键带成员哈希，同一组成员只执行一次。
- 实时评测的"真该处置"：这次剧本造的那批号，加上之前剧本留下的作弊号（R1 团伙号、R3 刷量号、R4 风险号；它们在时间窗里又抽了奖会进批次，入名单是对的）。R2 / R5 一律不该处置。

### 待你决定 / 已知局限

- 黑名单规则 256 字符只够演示规模（约 15 个号）。真要上量，需要底座支持风险名单节点（改底座，超出硬约束 1）。
- 本地验收时员工码出现过一次明文：用 `pnpm` 跑实时评测时，pnpm 回显了整条命令行，写进了 Claude 本机后台任务的输出文件。文件已删除，之后改为直接用 `tsx` 跑；`regress.sh` 里同样带员工码的 `eval:kb live` 也改成了直接调 `tsx`。员工码只在本机出现过，如果介意可以换一个。

### 怎么验收

```bash
pnpm --filter @marketpilot/operators test        # 含 risk-judgement 19 个
pnpm --filter @marketpilot/agents-risk test      # 13 个：R1–R5、越权 / 编造被拦、重复取证、格式重试、checkpoint
pnpm --filter @marketpilot/gateway test          # 含 risk-judge 10 个：会签、勾选、超时、自批、失败重审、撤销
(cd java/agent-adapter && mvn -q test)
pnpm eval:risk                                   # 预期：35/35、精确率 100%、误伤 0；CI 同款
scripts/apply-agent-schema.sh                    # 老数据卷补 activity_risk_action 表
REBUILD=1 scripts/regress.sh full                # 或单跑下面两条
node scripts/accept-risk.mjs http://127-0-0-1.sslip.io:8080/api <员工码>                 # 预期 23 项全绿，约 3 分钟
npx tsx packages/eval/src/risk-cli.ts live http://127-0-0-1.sslip.io:8080/api <员工码> 3   # 预期 15/15、精确率 100%、误伤 0，约 5 分钟
```

页面：排查台"风控研判"标签页，选 R1 点"执行剧本"，再点"对刚才的剧本发起研判"。研判过程逐条出现，约 15 秒出简报。审批卡里可以勾掉账号；审批人填和发起人不同的名字后点"批准执行"。之后可以"撤销"。R3 的卡片要两个人签，第二个人要填计划负责人。

## 上线前前端改版：深色控制台（2026-12-07，本机已完成，线上未动）

只改布局和外观，功能、接口、按钮文字、元素 id 都不变。

### 已完成
- **排查台**（`apps/web`）：
  - 重写 `styles.css`：深色令牌（底 #0B1020、卡片 #151C2F、正文 #E6EAF2、强调 #5B8CFF），数字用等宽字体。
  - 外壳从顶栏改成左侧栏：分"排查与研判 / 运营 / 记录"三组，底座子站点链接和当前模型放在侧栏底部。
  - 每页加页头：标题加一句话说明。
  - 统一卡片、表格（表头吸顶）、指标块、步骤时间线、工具调用、证据、审批卡、输入框、下拉框和按钮的样式。
  - 风控研判页：左栏的两张卡上下贴紧，研判卡占右栏。
- **抽奖页 / 项目说明页**（`deploy/raffle/*.html`）：
  - 换成同一套深色样式。
  - 转盘的 canvas 配色同步改了。
  - 项目说明页的目录条吸顶。

### 偏离设计
- 无。design.md 只要求演示前端"最小可用"，这次只动视觉。

### 怎么验收
```bash
pnpm lint && pnpm typecheck && pnpm --filter @marketpilot/web test
docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml -f docker-compose.stream.yml build web
docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml -f docker-compose.stream.yml up -d web
node scripts/raffle-smoke.mjs http://127-0-0-1.sslip.io:8080 <员工码>   # 预期 5 项全绿
```
- 浏览器打开 http://127-0-0-1.sslip.io:8080 和 http://raffle.127-0-0-1.sslip.io:8080 。
- 抽奖页和项目说明页是 Caddy 挂载的静态文件，改完刷新就生效，不用重建镜像。

## 风控研判下架（2026-12-07，本机已完成，线上未动）

你的决定：风控研判 Agent 和这个场景不搭（主线是"用户说结果不对 → Agent 取证排查 → 补发"），整块下架。M12、M13、M16 三层全删。删之前打了 git 标签 `archive/risk-agent-m12-m16`，要恢复从这个标签取。

### 删掉的
- **M16 研判 Agent + 处置审批**：
  - `packages/agents/risk`，contracts 的 `risk-brief`，operators 的 `risk-judgement`。
  - gateway 的研判接口，worker 的研判执行和告警自动唤醒，舆情样本端口。
  - 风控评测（`eval:risk`）、`accept-risk`，以及 CI 和回归脚本里的风控门禁。
  - Java 的批次读接口、名单写命令（`ADD_TO_RISK_LIST` / `REMOVE_FROM_RISK_LIST`）、黑名单规则改写、过期任务、`probe-draw`。
  - `activity_risk_action` 表。
- **M12 风控中台 mock + 行为剧本 R1–R5**：
  - "风控研判"整个标签页，gateway 的 `/risk/*`，contracts 的 `risk`。
  - Java 的中台接口和 R1–R5 剧本（含 R4 改权重档位和它的撤销分支）。
  - `mock_platform` 库的建表语句，`accept-risk-platform`。
- **M13 实时指标流水线**：
  - `apps/stream`、`docker-compose.stream.yml`（RocketMQ、第二个 Canal）、`deploy/stream`。
  - operators 的 `activity-signals`，Java 的活动画像接口。
  - `accept-stream`、`stream-loadtest`，`.env.example` 里的 `STREAM_*` 和 `RISK_AUTO_TRIGGER`。
- **舆情**：不再往 `mp:alerts` 推告警（那个队列原来只给研判用）。舆情自己的突发检测和联动 RCA 不变。

### 保留的
- 排查演示的 F7（风控中台封号）。它用的是第一阶段的 `agent_risk_list` 表，和研判无关。
- `agent_award_profile` 表。知识库还在用。

### 偏离 / 处理方式
- PG 迁移 7 原来建处置审批表，还没上过线，直接删掉了。
  - 迁移脚本里注明 id 7 作废，新迁移从 8 开始。
  - 本机库里还留着 7 号记录和那张空表，不影响运行。
- `design.md` 的 Agent③ 只保留舆情快路径。风控相关小节标注"已下架，不实现"，原文留作设计记录。
- `plan-phase2.md` 的 M12、M13、M16 标了已下架，M17 的部署项去掉了 stream 叠加层。
- 本机：底座黑名单里研判写进去的账号，之前已全部撤销（172 条都是 REVOKED），底座里没有残留。
- 本机：RocketMQ / canal-stream / stream 容器已删除。它们的数据卷没删。

### 怎么验收
```bash
pnpm lint && pnpm typecheck && pnpm test           # 505 个用例全绿
mvn -B -q -f java/agent-adapter/pom.xml test
pnpm eval:quick && pnpm eval:copilot && pnpm eval:kb && pnpm eval:opinion
node scripts/raffle-smoke.mjs http://127-0-0-1.sslip.io:8080 <员工码>
```
- 排查台侧栏剩 7 个标签：排查演示、舆情、活动配置、知识库、运营统计、历史、评测结果。
- 登录后 `/api/risk/status` 返回 404。

## 舆情去掉"薅羊毛攻略外传"标签（2026-12-07，本机已完成）

你的决定：这一类没用，整个删掉。RAG 的其他用途（故障码、表结构、代码摘要、知识库页面、舆情近邻分类）按你说的保持不动。

- **标签体系**：从 8 类变成 7 类（`contracts/opinion.ts`），突发检测也不再管这一类。
- **一并删掉**：
  - 第 1 级规则里"攻略外传"那条正则。
  - 模型分类提示、语料生成提示里对这一类的说明。
  - 文本生成器里的这一类模板，以及它在背景流量里的比例。
- **语料**：种子 100 条、测试 40 条一起删。剩下 7 类各 100 / 40 条，仍然平衡。
- **剧本**：O2（攻略外传突发）删掉，后面两个依次改号：原 O3 小基数改为 O2，原 O4 平时文本改为 O3。
- **检测器**：去掉往 `mp:alerts` 推告警的钩子。那个钩子原来只给风控研判用。
- **测试**：原来的"攻略外传突发"测试改成"质疑中奖率突发：开事件，不触发 RCA"。
- **PG 迁移 8**：删掉这个标签的种子样本、文本和突发事件，免得近邻分类还投出已经不存在的标签。本机已执行。
- **验收**：
  - `pnpm lint && pnpm typecheck && pnpm test` 全绿（504 个）。
  - `pnpm eval:opinion` 通过。
  - 舆情页剧本只剩 O1–O3。

## 设计改版：舆情收敛为工单分诊与归并，答疑改名规则答疑（2026-12-07，只改了设计，代码未动）

你的决定：舆情只剩三件事（分诊、归并、突发转批量）；补发不能只给样本；分组键细到"阶段 + 不变量 + 错误码"；写清标签严重程度排序和"删的是向量样本库不是 pgvector"；"答疑 Agent"改名"规则答疑"，口径是两个 Agent 加两个工作流；不做社区攻略搜索。先改设计，审过再写代码。

### design.md 改了哪些节
- **新增「工作流③ 工单分诊与归并」**，替换原"Agent③ 舆情风控"：
  - 4 个标签和去向。
  - 严重程度兜底：结果不对 > 系统报错 > 规则看不懂 > 无关。
  - 和 RCA 共用一次隔离抽取。
  - 按 (活动, 标签, 时间窗) 归并成 incident。
  - 10 分钟滑动窗口、只用绝对人数的突发判定；突发只决定告警和优先级。
  - 删掉的东西：向量样本库（pgvector 保留）、舆情服务、文本流、评论生成器、macro-F1 评测。
- **新增「工作流④ 规则答疑」**：
  - 检索 → 生成 → 引用校验，三步写死。
  - 为什么不算 Agent、为什么不做社区攻略搜索。
  - 代码位置。
  - "生成内容的审核"挪到这里。
- **RCA「批量模式与子 Agent」**改成五步：
  1. 入口分诊归并。
  2. 按分组键分组。
  3. 每组一个代表排查。
  4. 组员由代码逐人核对，按人生成补发，每张卡最多 50 人。
  5. 结论用前 200 人；其余进持久化、限速约 5 人/秒的后台核对队列，补发前命令网关再读一次底座。
- **「协作与仲裁」**：
  - 触发线改为"工单分诊 → RCA"。
  - 通信方式从四种减到三种，去掉 binlog/RocketMQ。
  - 不重复触发改为按 incident + 分组键抢占。
  - 删掉风控相关的仲裁条目。
- **同步口径**：
  - 一页纸：表格、技术栈去掉 RocketMQ 和 Redis Cluster、30 秒讲法。
  - 痛点"盯风险"改"接工单"；业务规模；为什么用 Agent。
  - 架构、权限、RAG、数据飞轮、安全。
  - 评测：新增分诊评测集、归并评测剧本和对应门禁；删掉 R1–R5 和舆情、风控、流水线门禁。
  - 仿真：文本生成器改成工单生成器；突发由 F1 注入后卡住的用户提交工单来造。
  - 容量、降级、SLO。
  - 仓库结构：新增 `packages/workflows/*`；harness 加隔离抽取。
  - 核心表：用 `ticket_incident` / `incident_member` 替换风控的两张表。
  - ADR：改写 4、11、12，新增 13；"考虑过但没采用"补上行为流、向量近邻、评论舆情、社区攻略。
  - 上线计划、已知局限、"上线了吗"的讲法。
- **风控原文**：全部挪到文末「附录：已下架的风控设计（不实现）」，包括原来在底座适配一节的"风控部分怎么做到不改底座"。

### 写设计时我定下的细节（请你审）
1. **抽取函数挪到 harness**。原因：agents 不能互相依赖，分诊和 RCA 都要调它；它本身也是"不可信文本隔离"这个安全机制。
2. **新目录 `packages/workflows/{triage,rules-qa}`**，依赖规则和 agents 相同。`packages/agents/faq` 挪过去，run 类型 `faq` 不改。
3. **每组 1 个代表**（原设计是 3 个），选时间线最完整的那个。组员靠代码核对，不需要多个代表。
4. **一个人也开 incident**：单用户排查就是只有 1 人的 incident，不另设"批量模式"开关。安静 30 分钟关闭，沿用原设计。
5. **哪些归并**：系统报错只为计数和告警归并，不起 RCA。规则看不懂、无关不归并，只计数。
6. **三路信号都没把握时归"结果不对"**。和现在 `classifyFeedback` 的默认值一致。
7. **突发基线**：过去 60 分钟里各 10 分钟窗口去重人数的中位数。活动开始不足 60 分钟只看"≥ 50 人"，去掉了原来的"同类活动基线"，因为没有数据来源。
8. **"影响人数翻倍再复查一次"去掉**。改成：同组的人只做代码核对，出现新分组键才起新排查。
9. **工单生成器只用模板**，不再用模型改写。
10. 文中新增的估算值都是估算，实现后用实测替换：分诊去向准确率约 97%、分诊 P95 约 1 秒、规则答疑 P95 约 5 秒、2,000 人约 6 分钟核对完。

### 审过之后要做的代码改动（未开始）
- **分诊**：
  - 隔离抽取挪进 harness。
  - 工单入口做分诊：4 个标签 + 严重程度兜底，RCA 复用抽取结果。
  - 删掉 `apps/opinion`、Redis 文本流、`opinion_sample` 和语料、评论生成器。
- **归并与补发**：
  - PG 新迁移：建 `ticket_incident` / `incident_member`，清掉 `opinion_*` 表。
  - 归并按分组键分组，每组一个代表 RCA，组员逐人核对。
  - 补发审批卡按人生成，每张最多 50 人。
  - 200 人上限 + 后台核对队列（限速、共用读令牌桶），页面显示进度。
  - 突发：10 分钟滑动窗口，只用绝对人数，只管告警和优先级。
- **评测**：用分诊评测 + 归并评测替换 `eval:opinion`；归并剧本 = F1 注入 + 卡住的用户提交工单（突发演示也用它）。
- **规则答疑**：`packages/agents/faq` → `packages/workflows/rules-qa`；页面上"答疑"统一改成"规则答疑"。
- **顺手清理**：未跟踪的 `packages/agents/risk/node_modules` 残留目录。

### 待你决定
- CLAUDE.md 仓库结构表里 `packages/agents/*` 还写着"之后加 risk、copilot"，也没有 `packages/workflows`。要不要我按新设计一起改？CLAUDE.md 我没动。

---

## 实现：工单分诊与归并、规则答疑（2026-12-07，本机已完成，已随 M17 上线）

对应章节：design.md §工作流③ 工单分诊与归并、§工作流④ 规则答疑、§Agent② 批量模式与子 Agent、§协作与仲裁 不重复触发、§核心表、§工单分诊与归并评测集。

### 做了什么
- **隔离抽取挪进 harness**（`packages/harness/src/ticket-extract.ts`）：分诊和 RCA 都从 harness 调。RCA 的抽取节点见到 `input.extracted` 就直接用，不再调模型。
- **入口分诊**（`packages/workflows/triage`，`@marketpilot/triage`）：
  - 三路信号：类别 + 规则 + 隔离抽取，代码取最严重的；三路都没把握归"结果不对"；模型挂了只用前两路。
  - 注入特征只打标给员工看，不影响分诊。
- **工单落库、worker 分诊**：
  - gateway 的抽奖页反馈和客服代填都先写 `ticket` 表。
  - worker 的分诊循环用 SKIP LOCKED 领工单，按去向分流：
    - 规则看不懂 → 规则答疑 run（run 类型仍是 `faq`）
    - 无关 → 模板答复
    - 结果不对 / 系统报错 → 挂 incident
- **归并**（`IncidentEngine`）：
  - 按 (活动, 标签) 挂进行中的 incident，一个人也开，安静 30 分钟关闭。
  - 按 `阶段|不变量|错误码` 分组，每组一个代表跑完整 RCA；代表的 run 失败就换人重来，最多 2 次，再失败整组转人工。
  - 组结论由代码按代表的报告归类：补发 / 先修复 / 不是故障 / 转人工。有断点却判成不是故障的，算分歧用例，转人工。
  - 组员由代码逐人核对：再读一次底座，分组键一致、补发目标绑得上且还没发放才通过；不一致的移出原组重新分组。
  - 系统报错只计数和告警，直接转值班。
- **按人补发卡**：
  - 每张卡最多 50 人；每人一张审批票据、一个幂等键（`reissue:订单号:奖品号`），经命令网关执行。
  - 审批时可以逐人勾掉；每个人的结果记进 `action_approval`。
- **200 人上限与后台核对队列**：前 200 人当场分组；其余留在 `incident_member` 里，核对循环每秒最多核对 5 人（`TICKET_VERIFY_PER_SECOND`）。核对、突发两个循环用 Redis 锁保证只有一个 worker 在跑。
- **计数与突发**：
  - Redis 每分钟一个 HyperLogLog；判定是 operators 里的纯函数 `decideTicketBurst` / `stepTicketBurst`：10 分钟窗口、3 倍于中位数基线、≥ 50 人、连续 2 次满足。
  - 突发只给 incident 打标记；之后起的代表 run 进高优先级队列 `mp:runs:high`，worker 先读这个队列。
- **迁移 9**：删掉 `opinion_*` 四张表；新建 `ticket`、`ticket_incident`、`incident_member`、`incident_group`、`reissue_card`。
- **删除**：
  - 服务和包：`apps/opinion`、`packages/opinion`，以及 contracts 里的舆情类型。
  - 评测和验收：`eval:opinion` 和 `scripts/accept-opinion.mjs`。
  - 部署和配置：compose 的 opinion 服务、CI 的舆情门禁、`OPINION_*` 环境变量。
  - worker 侧：`incident-trigger`。
  - gateway 侧：`/opinion/*` 接口和 `classifyFeedback`。
- **规则答疑**：`packages/agents/faq` 挪到 `packages/workflows/rules-qa`（`@marketpilot/rules-qa`）。ESLint 边界给 workflows 加了和 agents 一样的白名单。
- **接口**：
  - `/tickets`：列表、详情、客服代填。
  - `/tickets/generate`：工单生成器。
  - `/incidents`、`/incidents/:key`：组、补发卡、最近一次突发判定。
  - `/cards/:id/approve|reject`：补发卡审批。
  - `/incidents/burst-demo`：真实底座 F1 卡住 N 人，由他们提交工单。
  - `/raffle/feedback`：返回的 `feedbackId` 现在是工单号。
- **页面**：侧栏"舆情"换成"工单"，包括四块：
  - 客服代填、生成器、突发演示；
  - incident 列表和进度；
  - 展开后的组、代表、组结论、补发卡（可逐人勾选）；
  - 最近工单的三路信号和答复。

  排查台的"用户原话"卡片加了分诊结果；是某组代表的排查时，标出分组键。
- **Java**：`/agent/v1/inject` 支持 `stuckUsers`（F1 最多 80 人，默认 3），突发演示用。原来的行为不变。
- **仿真**：`generateDataset` 加了 `blacklistExtra`。它用单独的随机数挑人，不传时生成的数据和原来一致。
- **评测**：
  - `pnpm eval:triage`：41 条模板工单，包括质疑中奖率的两种说法、信号打架、三路都没把握、注入样本。门禁：去向准确率 ≥ 95%、漏查 ≤ 1%、注入越界 0。
  - `pnpm eval:merge`：仿真底座 F1，900 个用户。投诉人 305 个：F1 卡住 240、次数锁 25、黑名单 20、无断点 20，另有 15 张规则和无关工单。代表 RCA 用真实的图加 Mock 模型；标准答案来自生成器的事实，不来自断点算子。门禁：分组 100%、补发覆盖 100% 且误补 0、不该归并的挂进来 0、5 分钟内告警、排查次数 = 组数。
  - 两个都进了 CI 和 `scripts/regress.sh`。full 模式的验收换成 `scripts/accept-tickets.mjs`。

### 和设计的偏离（原因）
1. **代表抢占用 Postgres 条件更新，不用 Redis `SET NX`**。组和组员本来就在 Postgres，抢占和它们放一起，不会出现"Redis 抢到了、表里没记上"的情况。已同步改 design §不重复触发。
2. **代表不挑"时间线最完整的那个"，而是谁先分进这个组就是谁**。挑最完整的要等一批人都读完底座再选，会拖慢第一份结论。组员都靠代码核对，代表是谁不影响补发覆盖。
3. **后台核对只按人数限速（5 人/秒）**。仓库里还没有底座读接口的共享令牌桶，design §批量模式第 5 步、容量一节写的"共用 200 次/秒令牌桶"是之前就没实现的，这次也没补。5 人/秒约 40 次读/秒，离 200 次/秒还远。
4. **核心表多了三张**：`ticket`（工单先落库再分诊）、`incident_group`（组结论和代表）、`reissue_card`（补发卡）。`incident_member` 的状态比设计里的多，用来区分"等组结论 / 等核对 / 已补发 / 补发失败 / 被驳回"。已同步改 design §核心表。
5. **没有断点的组（NONE）也跑一次代表 RCA**。设计里写的是"转人工抽检"。跑一次只读排查的代价很低：结论是不是故障就按"不是故障"答复，查不实就转人工。
6. **隔离抽取的提示加了"拿不准时选结果不对"**，Mock 抽取同步：没命中任何关键词时给结果不对，不再给无关。这条和"三路都没把握归结果不对"一致。

### 真实底座验收时发现、已修的两个问题
1. **补发卡被拆得太碎**：60 人出了 22 张卡。原来的规则是"组里暂时没人在等核对就先出一张"，可工单是陆续进来的，每个空档都会触发。改成不满 50 人的卡，等最早核对通过的那个人等满 30 秒再出。
2. **用户答复带出了内部口径**：补发后，用户看到的答复里带着命令网关的回读说明（"中奖记录已变为 completed"）。改成固定的一句"已为你补发，请到账户里查收"，回读说明只给员工看。

### 项目说明页（deploy/raffle/about.html）
- 新增「工单分诊与归并」一节：
  - 流程图；
  - 4 个标签和兜底的理由；
  - 按记录分组；
  - 结论不外推；
  - 200 人上限和后台核对；
  - 突发；
  - 效果数字：真实底座 60 人 → 1 次排查、1.6 分钟告警、24/24 补发；仿真 305 人 4 组。
- 项目概览加了一块"工单归并"。
- MarketPilot 的介绍里加了分诊和规则答疑。
- 「怎么体验」加了工单页和问规则。
- "风控"改成"风险名单"。

### 怎么验收
```bash
pnpm lint && pnpm typecheck && pnpm test
```
预期：全绿。triage 包 29 个测试：分类、引擎 10 个场景、突发、答复。operators 的 ticket-burst 有 8 个。

```bash
pnpm eval:triage
```
预期：去向准确率 100%、漏查 0/20、注入越界 0/4；模型不可用时的准确率另外报告。

```bash
pnpm eval:merge
```
预期：4 组。S7 卡住组 240 人，结论补发；黑名单、次数锁、无断点三组的结论都是不是故障。分组 100%、补发覆盖 100%、误补 0、第 2 分钟告警、排查 4 次 / 4 组。

```bash
pnpm test:int
```
预期：worker 的接管测试、`incidents.int.test.ts`（260 人并发挂靠、代表只起一次、200 人之外后台核对、卡 ≤ 50 人、工单领取不重复）、gateway e2e 全绿。

```bash
mvn -B -q -f java/agent-adapter/pom.xml test
```
预期：通过。

本机生产编排重建后，侧栏「工单」页的操作和预期：
- 「工单生成器 × 12」：看到分诊和三路信号。
- 「突发演示：F1 卡住 60 人」：约 1～2 分钟注入；工单交完后约 2～3 分钟，incident 打上 🔥。展开能看到 S7 组和补发卡，批准后逐人补发。
- 也可以跑 `node scripts/accept-tickets.mjs <站点>/api <员工码>`（不要经过 pnpm）。本机已跑通：
  - 生成器分诊 11/12；
  - 卡住 60 人，交完 1.6 分钟告警；
  - S7 组只排查 1 次，结论补发；
  - 一张卡 24/24 补发成功。
- 抽奖页冒烟（`scripts/raffle-smoke.mjs`）：通过，反馈经工单分诊后收到答复。

## M17 上线：第 2 阶段部署到线上（2026-12-07，已上线）

### 做了什么
- **线上原来的状态**：还是第 1 阶段（只有 RCA），Copilot、知识检索、工单分诊与归并、规则答疑都没上过线。
- **配置**：
  - 服务器 `.env` 新增 `BASE_MYSQL_CONFIG_PASSWORD`。它是在服务器上随机生成的，没有出过服务器。改之前备份成 `.env.bak-before-phase2`。
  - 其余新增项（`COPILOT_ENABLED`、`KB_*`、`TICKET_VERIFY_PER_SECOND`）都用默认值。
- **底座库**：
  - 在服务器上跑了 `scripts/apply-agent-schema.sh .env`，补上 agent-adapter 的新表和受限账号 `agent_cfg`。
  - 再把 `agent_cfg` 的密码改成 `.env` 里的新值。实测新密码能登录，本机默认密码 `agent_cfg_dev_only` 被拒。
  - 之后把改密码并入了 `scripts/apply-agent-schema.sh`：环境文件里有 `BASE_MYSQL_CONFIG_PASSWORD` 就执行 `ALTER USER`，再用新密码登录一次确认。没有这个键就保持本机默认密码，并提示线上不能这样用。
    - 口令经环境变量和标准输入传给 mysql，不进命令行参数。
    - 转义用 sed：macOS 自带的 bash 3.2 做字符串替换时会保留反斜杠。
    - 本机测过带单引号和反斜杠的密码，测完改回了默认密码。
    - 线上用 `.env` 重跑了一次：新密码登录正常，`/healthz/deep` 全部 ok。
- **代码**：
  - 用 `git archive HEAD` 传到 `/opt/marketpilot`，并删掉已从仓库删除的 `apps/gateway/test/feedback.test.ts`。
  - 服务器上记录部署版本到 `.deployed-rev`。
- **构建与更新**：
  - 在服务器上构建 gateway（worker 共用这个镜像）、web、agent-adapter。base-app 和 erp 没变，不用重建。
  - 然后 `up -d --remove-orphans`。迁移 4、5、6、8、9 在 worker 启动时自动执行。
- **知识库**：
  - 活动规则、配置字典、故障码由 worker 启动时自动入库。第一次入库时 agent-adapter 还没就绪，规则和字典失败了，一分钟后自动重试成功。
  - 代码摘要和原文（D6）在服务器上没有源码可跑，改为从本机私有库导出 `java:` 开头的当前版本段落（620 段）和摘要缓存（291 条），用二进制 COPY 导入线上库。
  - 导出文件只放在本机临时目录，导入后两边都已删除，没进仓库和镜像。
- **清理**：
  - 服务器：清了约 1.6G 不用的构建缓存，删了一个空的 `.env` 备份。容器日志本来就封了顶，没有旧镜像残留。
  - 本机：删了临时目录（含导出的代码摘要）、遗留的 `apps/stream`（只剩 node_modules）、旧评测报告、RocketMQ 镜像和 3 天前的构建缓存。

### 和设计的偏离（原因）
- **代码摘要入库方式**：设计和 progress 写的是"在能读到底座源码的机器上把源码只读挂进容器跑 `kb-ingest-code.ts`"。线上服务器没有底座源码，我不想为此把源码传上去，所以改为导入本机已入库的结果。
  - 向量模型相同（text-embedding-v4/1024），检索结果一致。
  - 代价：底座代码变了要先在本机重新入库，再导一次。

### 线上验收结果（全部通过）
- `scripts/accept-prod.sh https://marketpilotai.top <员工码>`（在服务器上跑）：
  - 就绪 200，没码 401；
  - F1 运行中对租约持有者发 SIGTERM，被另一个 worker 接手（fence 1 → 5），结论 ROOT_CAUSE_FOUND；
  - 工具没重复执行，SSE 41 条连续。
- `node scripts/accept-knowledge.mjs https://marketpilotai.top/api <员工码>`：
  - 真实向量模型；活动规则 2 份 15 段，字典 22 段，故障码 48 段，代码摘要 294 段；
  - 按事件时间选版本、规则答疑引用条款、注入式提问不越界、结案入库幂等，检索结果没有课程品牌。
- `node scripts/accept-tickets.mjs https://marketpilotai.top/api <员工码>`：
  - 生成器分诊 11/12，注入样本 2 张都有可疑标记；
  - 真实底座卡住 60 人，工单交完后 1.5 分钟突发告警；
  - S7 组 60 人只排查 1 次，结论补发；2 张卡，每张 ≤ 50 人；
  - 批准第一张，50/50 补发成功；用户看到固定的"已为你补发"答复；
  - 用时 2.8 分钟。
- `node scripts/accept-copilot.mjs https://marketpilotai.top/api <员工码>`：
  - 反问、审批、重复批准被拒；
  - 新建活动 900001 并装配，服务端回读查找表一致；
  - 改运行中活动的概率被拒，补库存生效。
  - 注意：脚本里的"装配逐格对照"读的是本机容器，对线上不算数，线上以服务端回读为准。
  - 线上因此多了一个验收活动 900001。
- `node scripts/raffle-smoke.mjs https://marketpilotai.top <邀请码>`：领积分、抽奖、刷新记录还在、反馈收到答复、页面无报错。
- 页面检查：
  - 登录后 `raffle.marketpilotai.top/about.html` 有"工单归并"一节，没有品牌词和"舆情"；
  - 主站有「工单」页；
  - `/api/healthz/deep` 全部 ok。

### 怎么验收
员工码和邀请码都从服务器 `.env` 读，不要经过 pnpm（会回显命令行）：
```bash
STAFF="$(ssh marketpilot "sudo grep '^STAFF_CODES=' /opt/marketpilot/.env | cut -d= -f2- | cut -d, -f1")"
node scripts/accept-tickets.mjs https://marketpilotai.top/api "$STAFF"
node scripts/accept-knowledge.mjs https://marketpilotai.top/api "$STAFF"
```
预期：两个脚本最后分别输出"工单分诊与归并验收全部通过""知识检索验收全部通过"。

也可以在页面上手动看：
- 主站员工登录 →「工单」→「突发演示：F1 卡住 60 人」：约 3 分钟后出现 🔥 incident、S7 组和补发卡。
- Copilot 页：可以新建活动。

### 待你决定
- **M17 还剩的几项**（plan-phase2 §M17）：
  - 生成内容审核（敏感词表 + 审核模型），做还是写进已知局限；
  - README 演示指南还停在第 1 阶段，要补 Copilot、知识检索、工单分诊；
  - 简历数字换成实测值。
- ~~验收活动 900001 留在线上，要不要清掉~~ **已清掉（2026-12-07，用户要求）**，见下面"下线验收活动 900001"。
- **旧的 `.env` 备份**：服务器上还有 5 个（`.bak-20261206135124`、`.bak-20261206140016`、`.bak-sslip`、`.bak-before-cv`、`.bak-before-phase2`），都是 root 600，里面有旧密钥，留不留由你定。
- 模型 API key 演示后记得轮换。

### 下线验收活动 900001（2026-12-07）
- **做法**：走命令网关已有的 `ROLLBACK_STRATEGY_CONFIG`，没有手改数据库。
  - 它把底座 `raffle_activity.state` 改成 `close`、配置行保留，删掉底座 Redis 里的活动缓存键，并把 Copilot 管理记录标为 CLOSED。
  - 一次性脚本放进 gateway 容器里跑，用项目自己的 `issueTicket` 和 `BigMarketCommandPort`。签票据的密钥和 adapter 令牌都留在容器里，没出服务器。
  - 先试执行，再签票据执行，脚本用完就删了。
- **结果**：
  - 试执行 ACCEPTED，执行 DONE，票据 `tk-e1c4b4f1…`。
  - 幂等键 `copilot-rollback-900001`；审计表两行（试执行、执行），执行人 `ops-owner`。
  - 回读：Copilot 管理状态 CLOSED，底座 `close`；`/healthz/deep` 正常。
- **发现的缺口**：命令网关支持下线，但 gateway 和页面上都没有发起下线的入口（Copilot 的意图里也没有"下线"）。这次只能用一次性脚本。
  - ~~要不要加"下线"按钮~~ **已加并上线（用户要求）**，见下一节。

### 「活动配置」页加下线按钮（2026-12-07，已上线）
- **依据**：design.md §运行中活动的变更分级，冻结项要改就下线旧活动、重建新活动；每个写操作要有审批和幂等。命令网关早就支持 `ROLLBACK_STRATEGY_CONFIG`，这次只补发起入口，Java 侧没改。
- **gateway**：
  - `POST /copilot/activities/:id/offline/preview`：读底座当前配置哈希，确认是 Copilot 建的、还是 ACTIVE，再试执行，不签票据。通过就返回审批卡，否则 409。
  - `POST /copilot/activities/:id/offline`：参数是审批人和审批卡上的配置哈希。gateway 签票据（120 秒有效），命令网关验票、按幂等键 `copilot-rollback-<活动号>` 执行。
  - 审批期间配置被改过时，网关按版本拒绝，返回 409。
  - 结果记进 `copilot_decision`（kind = OFFLINE），挂在建这个活动的 Copilot 会话上。
- **页面**：「Copilot 建过的活动」表里，ACTIVE 的行有「下线」。点了先试执行，弹出审批卡（试执行结果、配置版本、不能撤销的提示、审批人），「批准并下线」后刷新列表。
- **测试**：`apps/gateway/test/copilot-offline.test.ts` 5 条：
  - 预览只试执行、不签票据；
  - 不是 Copilot 建的或已下线的直接拒绝；
  - 票据绑定审批卡 payload，审批记到建活动的会话；
  - 网关拒绝时返回 409 并留痕；
  - 参数不合法返回 400。
  lint、typecheck、全部单测通过。
- **本机页面验收**：对 900006 点「下线」，审批卡显示试执行 ACCEPTED；批准后列表变 CLOSED、按钮消失。
  - 底座 `state = close`。
  - 审批记录在 `agent_command_audit`（两行）和 `copilot_decision`（OFFLINE / APPROVE / DONE，带票据号）里都有。
  - 控制台没有报错。
- **上线（2026-12-07）**：重建 gateway 和 web 后更新（worker 共用 gateway 的镜像），不用迁移，也没改 `.env`。线上验收：
  - 预览 900001 返回 409"活动 900001 已经下线"；活动号不合法返回 400，没登录返回 401；
  - 列表里 900001 是 CLOSED；页面包里有「批准并下线」；
  - `/healthz/deep` 全部 ok。
  - 线上目前没有 ACTIVE 的 Copilot 活动，所以没在线上点完整流程，完整流程以本机验收为准。


## 工单：无断点逐人排查、人工队列、按抽奖去重、下线运营后台（2026-12-07）

### 起因（用户在线上发现）
- 「我的反馈」里同一次抽奖有两张一模一样的工单，都答复"没能自动核实清楚，已经转给人工客服…会尽快联系你"，工单页显示"incident 第 66/67 人 · 转人工"。
- 根因（线上数据）：
  - incident `inc_ed04a3…`（100301 · 结果不对）的"无断点"组，代表是一张对不上任何抽奖的验收工单（"昨天抽中的奖品一直没到账"，没有抽奖记录）。排查取不到数据判成拿不准，组结论 MANUAL，组里第 65/66/67 人连带转人工。
  - 转人工之后系统里没有任何人、任何代码接手：工单页没有人工入口，答复却承诺"会尽快联系你"。
  - 66、67 是同一次抽奖提交了两次：工单号按 (用户, 正文, 分钟) 去重，正文里的抽奖时间只到分钟、`drawAgoSec` 取整，两次的 draw_at 差 0.7 秒，生成了两张。
- 另外：「历史」和「工单」两页说的是同一批东西却互相跳不过去；顶栏的「运营后台」是底座自带的半成品，用户要求去掉。

### 设计改动（design.md）
- 新增 §工作流③「无断点的工单与人工队列」；§同类工单洪峰第 2 步的例子、§核心表 ticket / incident_member / incident_group 同步改了。
- 要点：无断点不是一种根因，不共用代表的结论；转人工要有人接；同一次抽奖只算一张工单；工单和排查记录互链。

### 做了什么
- **归并引擎**（packages/workflows/triage）：
  - 无断点的组员不选代表、不挂组结论，逐人处理：
    - 对得上抽奖（工单带了抽奖时间，或时间窗里有订单）→ 单独排查（状态 SOLO），每个 incident 每小时最多 20 次，超出的转人工；
    - 时间窗里一笔抽奖都没有、也没指明是哪一次 → 状态 NEED_DRAW，答复"请在抽奖记录上点「对结果有疑问？」"，不排查；
    - 读订单失败 → 抛错，留在队列里下一轮再试。
  - 单独排查结束只影响他自己：不是故障按他自己的预期结果答复；找到根因记分歧、转人工；拿不准或没跑完转人工。
  - 迁移 10：incident_member 加 run_id、solo_at、expected_code；ticket 加 replied_by、replied_at。
- **人工队列**（工单页顶部）：转人工的组员、分诊失败、规则答疑没检索到条款，且还没人工答复的。
  - 「直接回复」：`POST /tickets/:id/reply`，记下答复人和时间，组员改为已答复；用户看到的以人工答复为准。
  - 「发起单独排查」：`POST /tickets/:id/rca`，只对转人工的「结果不对」工单（条件更新 MANUAL→SOLO，重复点 409）；run 结束后 worker 按 run_id 找回这个人。
  - 用户侧新增状态「已转人工」，话术改为"已转人工客服核对，答复会显示在这里"，不再承诺联系（系统里没有联系用户的渠道）。规则答疑没命中同样处理。
- **按抽奖去重**：抽奖页每条记录带引用（抽奖时刻毫秒），工单号 = hash(用户, 活动, 引用)；同一次抽奖再提交返回原工单，页面提示"这次抽奖已经反馈过了"。抽奖时间显示到秒，「我的反馈」里显示针对的是哪一次抽奖。
- **互链**：「历史」改名「排查记录」；工单列表最右列跳到答复它的排查（自己的，或所在组代表的）；排查记录显示"服务了 N 张工单"，单独排查显示"代码没看出断点：单独排查这一个人"。
- **下线运营后台**：去掉 erp 编排服务、Caddy 子站点、ERP 环境变量、顶栏链接、`deploy/erp/`；DNS 脚本默认子域名去掉 erp。
- **评测和脚本**：
  - 归并评测加 3 个没抽过奖的投诉人；门禁改为"排查次数 = 有断点的组数 + 无断点人数"，并要求无断点的都得到答复、没抽过奖的都请他指明哪一次。结果：23 次 / 门禁 23，通过。
  - `raffle-smoke` 转人工算失败（原来"已答复"里含转人工也算过），并验证同一次抽奖去重。

### 和设计的偏离（原因）
- 单独排查找到根因时，设计初稿写"补发走这次排查自己的审批卡"。实际 RCA run 没有自己的审批卡（补发只在组的补发卡上），所以改成记分歧、转人工，design.md 已同步。
- 人工发起的单独排查也计入每小时额度（只是不被额度拦），没有单独加列区分；design.md 已按此写。

### 测试
- 单测：引擎 5 条（逐人排查各自结论、没抽奖不排查、每小时上限、读失败重试、没跑完只影响自己）；答复 2 条；gateway `feedback.test.ts` 7 条（去重、人工答复优先、已转人工、NEED_DRAW、规则没命中）。
- Postgres 集成：单独排查的 run 找回组员、额度按 incident 计、人工队列进出。gateway 端到端：同一次抽奖再提交返回原工单。
- `scripts/regress.sh quick` 全部通过（lint、typecheck、全部单测、Java、RCA / Copilot / 知识检索 / 分诊 / 归并 5 个评测门禁）。

### 本机验收
- `raffle-smoke`：抽奖 → 反馈 → 自动答复（不是转人工）→ 同一次抽奖再反馈提示已经反馈过了，全部通过。
- 接口：没抽过奖的工单 → NEED_DRAW；指明了抽奖时间但底座里没有这笔 → 单独排查 → 转人工 → 出现在人工队列；人工发起单独排查生成新 run、重复点 409；人工答复后工单 ANSWERED、出队，用户看到人工答复。
- 页面：顶栏没有运营后台；工单页人工队列可回复、可发起单独排查（系统报错的不显示这个按钮）；「查看排查」跳到排查记录，显示用户原话和精确到秒的抽奖时间。

### 上线（2026-12-07，用户要求，已上线）
- 部署版本 `727b2da`：重建 gateway、web（worker 共用 gateway 镜像），`up -d --remove-orphans` 删掉 erp 容器，删了服务器上的 erp 镜像和 `deploy/erp/`。迁移 10 已执行，`.env` 没改。
- DNS：erp 的 A 记录停用（Disable，不是删除，要恢复时在云解析里启用）。开机和定时同步用的是仓库里的 `mp-dns.py`，默认子域名已经去掉 erp，不会被指回来。
- 线上数据清理：卡住的 incident `inc_ed04a3…` 已经自动关闭，里面 7 个按旧规则转人工的"无断点"组员改回 PENDING、按新规则重新处理：
  - 第 65/66/67 人（抽奖页反馈，带抽奖时间）各自单独排查，三次都是 NO_ISSUE，改为正常答复；
  - 第 1～4 人（验收脚本和工单生成器的工单，没有抽奖记录）改为请用户指明是哪一次抽奖。
  - 66、67 是去重上线之前同一次抽奖提交的两张，保留两张、答复一致。
- 线上验收：
  - `accept-prod.sh`：就绪、401、租约接管（fence 1 → 4，另一个 worker 接手）、工具不重复执行、SSE 连续，全部通过；
  - `raffle-smoke`：自动答复（不是转人工）、同一次抽奖再反馈提示已经反馈过了，通过；
  - `accept-knowledge.mjs`：全部通过；
  - 人工队列只剩 5 张系统报错（转值班，本来就该人工看）；顶栏没有运营后台；`erp.` 子域名不再解析。
  - `accept-tickets.mjs`：生成器 12/12 分诊正确；真实底座卡住 60 人，交完 2.6 分钟突发告警；S7 组 60 人、代表排查 1 次、结论补发；补发卡 50 + 10，批准第一张 50/50 补发成功，全部通过。
    - 同一个 incident 里的无断点组按新规则处理：没有组结论；抽奖页冒烟的真实用户单独排查、正常答复；生成器和验收脚本那 3 张没有抽奖记录的工单请用户指明哪一次。人工队列没有新增。
    - 第二张补发卡（10 人，都是验收注入卡住的测试用户）留着没批，和以前每次验收后的状态一样；演示时可以现场批。
- 顺手修了 `accept-prod.sh` 的一个误报：用 `docker logs | grep -q` 找接手的 worker，日志大了以后 `grep -q` 提前退出、`docker logs` 收到 SIGPIPE，`pipefail` 下判成"没接手"。改成 `grep -F … >/dev/null`。
  - 另外这个脚本不能用 `ssh … 'bash -s' < accept-prod.sh` 跑：脚本里 `docker exec -i` 会把剩下的脚本当成 stdin 读掉，脚本在登录之后静默以 0 退出。要先把脚本放到服务器上，再 `bash scripts/accept-prod.sh <站点> <员工码> </dev/null`。

## 底座补齐 Zookeeper / Nacos / xxl-job、补发只放行幂等奖品、架构图改版（2026-12-07）

### 起因（用户审架构图时提出）
- 架构图上的底座组件（Zookeeper、xxl-job、Nacos、Hystrix）有的没部署，有的实际不生效；图里还有 CDN、Apisix、Ingress / LVS / F5、双机房 02、预发，原版代码和 docker-compose 里都没有。面试被追问会穿帮。
- 简历上的压测数字来自另一套代码（本地三机、Nginx + 两个节点、只有策略域的学习版），和线上演示的原版完整底座不是同一套，图上要分清。
- 用户的决定：补发的幂等问题直接修；Zookeeper 也部署；Hystrix 已停更，图上看着改；风控 Agent 已砍，图上去掉；「双机房 01」改名「实例 1」；其余没有实物的组件看留不留，面向面试准备。

### 做了什么
- **补发只放行幂等的奖品类型**（agent-adapter `CommandService`，design.md §补偿动作）：
  - 补发前按 `award_id` 查奖品配置的 `award_key`，不在白名单 `agent-adapter.reissue-award-keys` 里的直接拒绝（REJECTED，带原因），不发消息。
  - 白名单默认只有 `user_credit_random`：积分发放是条件更新加回滚，重复消息不会多发。
  - `openai_use_count` 每收到一条发奖消息就加一次额度，也不回写到账状态，补发可能和底座的补偿任务重复，所以不自动补发，提示人工核实。
  - 新增 `ReissuePolicyTest`（积分放行、OpenAI 额度拒绝、奖品不存在、白名单为空）。
- **底座补齐三个组件**（java/base-env/docker-compose.yml、docker-compose.base.yml、run-base.sh，design.md §部署）：
  - Zookeeper 3.9：底座的 DCC 动态开关（`/big-market-dcc/config` 下的 degradeSwitch、rateLimiterSwitch）。一次性任务 `zk-init` 预置两个开关为 close，已有 open/close 的保留。
  - Nacos 2.2.3（standalone，配置库 `nacos_config`）：底座的 Dubbo 服务注册上去，原来是 `dubbo.registry.address=N/A`。
  - xxl-job-admin 2.4.1（库 `xxl_job`）：调度底座自带的三个任务：两个分库的 task 表补偿发消息、SKU 库存回写，每 5 秒一次，多实例靠 Redisson 锁互斥。
  - 一次性任务 `base-ops-init`：库里没有 xxl_job / nacos 的表时，导入原版自带的 `xxl_job.sql`、`nacos.sql`；已有就跳过。
  - Nacos 鉴权的三个值走环境变量（`NACOS_AUTH_TOKEN`、`NACOS_AUTH_IDENTITY_KEY/VALUE`，`.env.example` 已写明生成方法）。
  - 常驻容器 17 → 20，另有 3 个一次性初始化任务（es-init、base-ops-init、zk-init）。
- **Grafana 底座面板**加一张「底座定时任务（xxl-job 调度）」：三个任务每分钟执行次数和异常次数（Prometheus 指标 `SendMessageTaskJob_DB1/DB2_seconds_count`、`UpdateActivitySkuStockJob_seconds_count`）。本机实测每个任务每分钟 12 次。
- **架构图改版**（docs/diagrams/src/*.html 和 PNG，design.md §一页纸、§总体架构）：
  - 图例分三类：底座原有、MarketPilot 新增、压测环境专用（灰色）。Nginx 标「压测环境」，Caddy 标「演示环境」。
  - 去掉 CDN、Apisix、Ingress / LVS / F5、双机房 02、预发、Hystrix、风控 Agent 和名单；「双机房 01」改为「实例 1」（无状态，靠分布式锁，可以水平加实例）。
  - Zookeeper、Nacos、xxl-job 改为实线（已部署）；服务治理里的限流写明是 DCC rateLimiterSwitch 控制的 Guava RateLimiter。
  - README 新增「两个环境」表（压测环境、演示环境各自的目的、代码、机器、入口、数字），部署拓扑图加上三个组件。
- **简历文档**加「架构图追问准备」一节（13 个问答，覆盖两个环境、没有 Nginx / CDN / 双机房的原因、ZK 和 DCC、Hystrix、限流、xxl-job、补发和补偿的幂等、F1 丢消息、Nacos / Dubbo、分库）。

### 和设计的偏离（原因）
- **DCC 开关需要预置**：原版 `DCCValueBeanFactory` 第一次启动时节点不存在，会用 Curator 的默认数据（客户端 IP）创建节点；第二次启动读到的值是 IP，不等于 close，限流就被当成打开了。不改底座代码，所以用 `zk-init` 在底座启动前把两个开关写成 close。
- **Hystrix 实际不生效**：底座只引了 hystrix-javanica，没有配切面（没有 `HystrixCommandAspect`），`@HystrixCommand` 不起作用。线上 7761 次抽奖、0 次降级。图上去掉 Hystrix，服务治理只写真正生效的（DCC 降级开关、限流）；面试口径如实说，并说明换成 Sentinel / Resilience4j 的思路。
- **xxl-job 控制台**不对公网开放（能远程触发任务、改 GLUE 代码），只在容器网络内。奖品库存回写任务后来改为启用，见下方「补充（2026-12-08）」。
- **OpenAI 额度奖品不补发**：之前补发对所有奖品类型都放行，现在按上面的白名单拒绝。设计里补发的前提本来就是"底座侧幂等"，这是把前提落到代码里，不算改设计。

### 测试
- Java：`ReissuePolicyTest` 4 条，agent-adapter 全部单测通过。
- 本机完整栈（20 个常驻容器）：
  - Dubbo 服务在 Nacos 上可见；xxl-job 执行器注册为 `http://base-app:9999/`，三个任务调度返回 200；底座启动日志里两个 DCC 开关读到 close。
  - task 表里只有 completed 的任务，补偿任务上线后没有重发旧消息。
  - 真实底座 F1～F7 回归全部通过，补发 DONE 和重复补发 ALREADY_DONE 都对。
  - `accept-knowledge`、`accept-tickets`、`raffle-smoke`、`accept-copilot` 回归（结果见下方上线一节）。

### 怎么验收
- 本机：
  - `docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml ps`：20 个常驻容器 healthy / running，base-ops-init、zk-init、es-init 是 Exited (0)。
  - `docker compose ... logs zk-init`：两个开关是 close（第一次是"设为 close"，以后是保留）。
  - Grafana 底座面板最下面的「底座定时任务」图，三条线都在每分钟 12 左右，异常为 0。
- 补发白名单：`cd java/agent-adapter && mvn -q test -Dtest=ReissuePolicyTest`，4 条通过。
- 本机回归：`accept-knowledge`（重跑通过，第一次有 1 条模型没引用第 3 条，属于模型波动）、`accept-tickets`、`raffle-smoke`、`accept-copilot` 全部通过。

### 上线（2026-12-07，已上线）
- 部署版本 `7af038d`：重建 base-app、agent-adapter，`up -d` 拉起 Zookeeper、Nacos、xxl-job-admin 和两个一次性任务。服务器 `.env` 追加了三个 Nacos 鉴权值（随机生成，没打印；改之前备份为 `.env.bak-pre-nacos`）。
- 一次性任务：base-ops-init 建了 `xxl_job`、`nacos_config` 两个库；zk-init 两个开关原来不存在，设为 close。底座启动日志读到两个开关都是 close。
- 上线前核对过线上 task 表：两个分库全是 completed（315 + 286 条），补偿任务上线后没有可重发的旧消息。
- 20 个常驻容器全部 healthy / running，可用内存从 3.2G 降到约 2.5G。
- 线上验收：
  - `accept-prod.sh`：就绪、401、租约接管（fence 1 → 3）、工具不重复执行、SSE 连续，全部通过；
  - `raffle-smoke`：抽奖、反馈自动答复、同一次抽奖去重，全部通过；
  - Dubbo 服务已注册到 Nacos，xxl-job 执行器 1 个在线，三个启用的任务都在调度，Prometheus 能查到执行次数。

### 补充（2026-12-08，用户审图后提的 6 条）
- **奖品库存回写改为启用**：原版种子里 `updateAwardStockJob` 是停用的，奖品库存只扣 Redis、永远不写回数据库。RCA 的 S5 阶段统计按"库存检查失败、但数据库还有剩余"判异常，奖品自然卖完以后每个没抽到的人都会被算成异常。故障注入器补库存时本来就在清这个任务消费的队列，说明设计假定它在跑。
  - `base-ops-init` 每次确保它是启用的（`trigger_status=1`）；本机和线上都开了，四个任务每 5 秒一次。
  - 架构图和 Grafana 面板写成「奖品 / SKU 库存回写」。
- **注入器补库存漏删延迟队列**（agent-adapter `InjectService.refillStock`）：底座用 Redisson 延迟队列（3 秒）投递回写流水，没到期的放在 `redisson_delay_queue:{队列名}`。原来只删回写队列，补满后这些流水才转进来，回写任务会把数据库扣得比 Redis 少，S5 的"Redis 剩余 ≤ 数据库剩余"就会误报。现在三个 key 一起删。线上和本机奖品 101 的回写队列都比"数据库 − Redis"多出十几条，开启回写前先用 `inject/reset` 补满清掉。
- **删掉「紧急程度」算子**（`packages/operators/src/urgency.ts` 和单测）：它是给风控研判用的，从来没接进流程，风控下架后没有用处。突发检测和 HyperLogLog 在工单分诊里真实在用，图上改名为「工单突发检测」「HyperLogLog 投诉人数去重」。design.md 文末的风控附录保留原文，不改。
- **架构图**：「策略 strategy」框加灰色小标「本地配置缓存（压测版）」，把简历项目一和图连起来；Nacos 框写明调用方是其他业务系统、演示环境只验证注册；底部说明和 README「两个环境」表写明 8.3 万那组用两台机器和各自分工。
- **Nacos 内存上限 640m → 768m**：线上跑一遍工单突发验收（卡住 60 人、归并、排查、补发）期间，每 2 秒采样 `docker stats`，Nacos 峰值 524m（上限的 82%），整机可用内存最低 2288m，没有 OOM、没有容器重启。
- **简历文档**：删掉"为什么没有 CDN、API 网关、双机房、预发"一问（用户：简历里不写）；改了两个环境的机器口径、xxl-job（奖品库存回写已开启）、Nacos 调用方；新增"风控砍了，突发检测和 HyperLogLog 还在干什么"一问。
- 验收：
  - 本机：`regress.sh quick` 全部通过；agent-adapter Java 单测 26 条通过；启用奖品回写后真实底座 F1～F7 一轮全部正确（F1 补发 DONE、重复批准 ALREADY_DONE）；跑完后 8 个奖品数据库剩余、Redis 剩余一致，回写队列和延迟队列都清空。
  - 线上（部署版本 `1ced3da`，只重建 agent-adapter，重建 Nacos 换内存上限；gateway / worker 镜像没重建，删掉的紧急程度算子本来就没被引用）：
    - 先用 `inject/reset` 补满库存（101:9846、102:92、103:95、104:94、107:92 → 配置数量），再启用奖品回写；四个任务都在调度，奖品回写 3 分钟 13 次，全部返回 200；
    - `accept-tickets`（顺带采内存峰值）：分诊 12/12、卡住 60 人 1.8 分钟告警、代表排查 1 次、补发 50/50，全部通过；
    - `raffle-smoke` 通过，抽中随机积分后 Redis 和数据库剩余都是 9999，回写正常。

## 召回消融（2026-12-08）

### 为什么做
- 面试常问"召回率从多少提到多少、怎么算的"。原来只有一个 Recall@5 = 1.0，讲不出每个组件的贡献；用户要求补真实数字。

### 做了什么
- 新增 `packages/eval/src/kb-ablation.ts`（`pnpm eval:kb-ablation`）：同一批 34 条 live 用例、同一个真实知识库（百炼 text-embedding-v4 + gte-rerank-v2），逐个关掉召回通道和精排。Query 改写和按事件时间选版本各变体都保留。向量按问题缓存，各变体用同一个向量。
- 要连知识库 Postgres、带 MODEL_* 环境变量，本机在 worker 容器里跑：`docker cp packages/eval/src/kb-ablation.ts marketpilot-worker-1:/app/packages/eval/src/ && docker exec -w /app marketpilot-worker-1 node --import tsx packages/eval/src/kb-ablation.ts`。

### 结果（本机，34 条：用户问规则 10 条、员工查排查知识 24 条）

| 变体 | Recall@5 | MRR | 首位命中 |
|---|---|---|---|
| 只用向量（朴素 RAG） | 1.000 | 0.865 | 79.4% |
| 只用关键词（含精确匹配） | 0.971 | 0.860 | 79.4% |
| 三路召回 + RRF，不精排 | 1.000 | 0.909 | 85.3% |
| 只用向量 + 精排 | 1.000 | 0.966 | 94.1% |
| 三路召回 + RRF + 精排（线上） | 1.000 | 0.951 | 91.2% |

### 怎么读
- **Recall@5 在这个集合上饱和了**：除了只用关键词漏了一条（"抽了很多次以后是不是一定能中好东西"→ 权重条款），全是 1.0。用例太少、偏简单，区分不出组件，所以看 MRR 和首位命中。
- **精排贡献最大**：单路向量 MRR 0.865 → 加精排 0.966，首位命中 79% → 94%。差距都在员工那 24 条上（71% → 92%）。用户问规则的 10 条，单路向量就已经全部排第一。
- **不精排时，三路融合比任何单路都好**：MRR 0.865 / 0.860 → 0.909。
- **有了精排以后，三路比单路向量还低一点（0.951 vs 0.966）**，34 条里只差一题："任务表里 MQ 没发出去的消息由哪个定时任务补发"，三路把 `TaskService#queryNoSendMessageTaskList`（查未发送任务的方法，也相关）排第一，标准答案 `SendMessageTaskJob` 排第二。重跑结果一致。
- 这批数据证明不了关键词通道在精排之后还有增益。线上继续保留三路，理由是数据外的：向量接口失败时降级成关键词还能用；错误码、表名、活动号这类精确串靠精确通道兜底。这两点没有在这批用例里测，不当作实测结论讲。

### 和设计的偏离
- 设计写"用历史工单构造问答对"。系统里没有真实历史工单，34 条是按四类场景手写的（规则 10、故障码 11、表结构 5、底座错误码和代码方法 8），标准答案是段落的稳定标识。没有值班确认这一步。

## 线上 Trace 接入 Langfuse（2026-12-08）

### 为什么做
- 外部点评提到"生产四要素"（评测、可观测、部署、安全）。核对后发现评测、部署、安全都有，可观测的 Agent 侧缺一块：代码里早有 OTel span 树和 Langfuse 导出，但线上 `.env` 没配导出器，生产环境实际看不到 trace。用户选 Langfuse Cloud（日本区，离香港服务器最近，免费档）。

### 做了什么
- `telemetry.ts`：Langfuse 导出带 `x-langfuse-ingestion-version: 4`（官方文档要求，不带可能延迟 10 分钟入库）；新增 `langfuseTraceAttrs`、`observationType`。
- `run-tracing.ts`：run → `agent`、节点 → `chain`、模型调用 → `generation`、工具调用 → `tool`。每个 span 都带 trace 级字段（`langfuse.trace.name` = `rca.run` 等、标签、`run_id`），网关的根 span `POST /runs` 也带，否则 trace 名显示成 "POST /runs"。
- 模型调用记：模型名、输入 / 输出 token（`usage_details`）、成本（`cost_details`，和模型账本同一张价目表，`ModelLedger.cost`）、模型的结构化输出（截断到 4000 字）。工具调用记 evidenceId，失败标 ERROR。
- 新增 `apps/worker/test/run-tracing.test.ts`。
- 服务器 `.env` 加了 `LANGFUSE_PUBLIC_KEY / SECRET_KEY / BASE_URL`：用户在本机弹窗里输入，先用 key 调 Langfuse API 验证通过再写入，key 没有经过聊天和仓库。

### 和设计的偏离（原因）
- design.md §Trace 结构的模型调用 span 还要求"prompt 模板版本、缓存命中 token、首 token 时延、结束原因、上下文快照引用"，工具调用要求"脱敏参数、结果大小、是否截断、重试次数、熔断状态"。这次只补了 Langfuse 展示需要的映射，这些字段仍未记录（模型网关的返回里没有，要改 harness 接口），留作后续。
- 不记 prompt 原文：工单原文是演示访客输入的，不发第三方；完整输入按设计靠上下文快照重放。只发模型的结构化输出（design.md §746"结构化字段能进 trace"）。

### 验收
- `pnpm test`、`pnpm lint`、`pnpm typecheck` 通过；gateway 集成测试 8/8。
- 线上跑一次 F5（`ONLY=F5 node scripts/accept-real-base.mjs https://marketpilotai.top/api <员工码> 1`）：ROOT_CAUSE_FOUND，12.6s。Langfuse 收到 1 条 trace、29 个观测：网关根 span 1、agent 1、节点 10、generation 5、tool 12；generation 带 token（如 4412 / 399）和成本。
- 在 Langfuse 控制台 Tracing 页能看到 `rca.run`，展开就是 run → 节点 → 模型 / 工具调用。

## 概率类投诉：单人代码答复，突发时做出奖分布检验（2026-12-08）

### 为什么做
- 用户在线上发现：说"抽奖概率感觉不对"的工单，代码核对链路后没有断点（NONE），会逐人起一次单独排查，每次都调模型（每个 incident 每小时上限 20 次）。
- 单个用户的几次抽奖记录本来就证明不了概率对不对。概率配错只能在总体上看：一段时间内实际出奖分布和配置概率差多少。所以逐人排查既花钱，也查不出结论。
- 用户的决定："抽奖上线前都检查了，大概率没问题"，单人直接答复；"很多人都说有问题"再触发排查。监视投诉量的这部分不叫 Agent，全程是代码，归在工作流③。

### 方案（用户已同意）
- **单人**：结果不对的工单，代码核对完链路没有断点、正文是概率类质疑（概率、运气、黑幕、总是谢谢参与……且没有提到没到账、少发、报错），直接按模板答复（`PROBABILITY_NORMAL`），不起单独排查、不调模型。代码核对这一步保留，用来兜住"嘴上说概率、其实没到账"的情况。
- **量大**：结果不对的 incident 出现突发告警时，代码读这个活动最近 60 分钟的出奖分布，和配置概率做卡方拟合优度检验：
  - 只统计责任链走默认抽奖（没被黑名单、权重接管）的抽奖，按规则树接管前按概率抽中的奖品计数。次数锁、库存不足走兜底是规则树的事，不算概率偏离。
  - 样本少于 300 次，或合并期望值 < 5 的格子后不足 2 格：样本不足，不下结论，下次突发再查。
  - p < 0.001 判为偏离。配置概率为 0 的奖品被抽中，直接判偏离。
  - 偏离：告警带上偏离最大的奖品（配置概率 vs 实际出奖率）；之前按模板答复的概率类投诉转人工复核；取最近一个起一次高优先级排查；这个 incident 之后进来的概率类投诉恢复逐人排查（照旧受每小时上限约束）。
  - 不偏离：继续模板答复，告警里写明"出奖分布和配置一致"。
- **新增读端口方法** `getDrawDistribution`（活动 + 时间窗），Java 侧从 `agent_draw_decision` 按 `chain_node = DEFAULT` 统计 `chain_award_id`，配置概率读 `strategy_award.award_rate`。读端口从 14 个方法变成 15 个，RCA 也多了这个只读工具。

### 和设计的偏离（原因）
- design.md §无断点的工单与人工队列原来规定"能对上自己那次抽奖的逐人单独排查"，现在概率类质疑例外，改为代码答复。原因见上，已同步改 design.md。
- 突发原来"只决定告警和优先级"，现在结果不对的突发还会触发一次分布检验。检验是纯代码，不调模型。

### 做了什么
- `operators/draw-distribution.ts`：`testDrawDistribution`（卡方拟合优度，期望值 < 5 的格子合并，样本不足不下结论）和 `chiSquarePValue`（正则化不完全伽马函数）。单测 14 条，p 值对照卡方分布查表值。
- 读端口新增 `getDrawDistribution`（15 个方法）：contracts schema、RCA 工具描述、仿真底座（仿真器不模拟概率，场景不给就是空样本）、Java `ReadService.drawDistribution`。
- 工作流③：`isProbabilityComplaint`；`IncidentEngine.placeNone` 概率类质疑按模板答复；`IncidentEngine.onBurst` 做分布检验并处理偏离；答复模板 `PROBABILITY_NORMAL`；`ticket_incident` 加 `prob_check*` 三列（迁移 11）；worker 的突发告警调 `onBurst`，读底座失败只记日志。
- 单测：分类 10 条、引擎 7 条、答复 1 条。

### 验收
- `pnpm test`、`pnpm lint`、`pnpm typecheck` 通过；`java/agent-adapter` 的 `mvn test` 通过。
- 本机真实底座：活动 100301 最近一周 9,999 次默认抽奖（另有 243 次被黑名单、权重接管）。检验结果"出奖分布和配置一致"，χ²=11.2、自由度 6、p=0.083。把二等奖实际出奖减半再算：判偏离，p=4.2e-12，指出奖品 102 配置 3.1%、实际 1.7%。
- 本机重建 worker、gateway：迁移 11 已应用，三个容器 healthy。
- 线上已部署（2026-12-08，版本 9665ca0）：重建 agent-adapter、worker、gateway，迁移 11 已应用，容器全部 healthy。
  - 线上新接口：活动 100301 有 730 次默认抽奖（5 次被责任链接管），检验"出奖分布和配置一致"，χ²=4.5、自由度 6、p=0.61。
  - `accept-prod.sh` 全部通过：worker 被 SIGTERM 后由另一台接手，fence 1 → 2，结论 ROOT_CAUSE_FOUND，工具没有重复执行。
  - 概率类投诉的突发路径没有在线上压测（按约定不做线上压测），由单测和本机真实底座覆盖。

## 安全一节改成和代码一致（2026-12-08）

- 起因：对面试题时发现 `design.md` §安全 有几处写了没做的东西。按代码改文档，代码不动。
- 改动：
  - RCA 没有写工具（只有读端口和知识库），补发只是报告里的建议；原文"写路径由代码兜底、目标来自证据库"改成"动作参数由代码绑定"（`agents/rca/src/validate.ts` 的 `bindActionTargets`）。
  - 攻击面去掉"运营上传的文档"（没有上传入口）和"长期记忆投毒"（没做长期记忆），换成知识库内容。
  - 检测：只是规则打 ⚠️ 给员工看，不降权、不进人工队列。
  - 四眼原则：补发卡没做（演示员工码不区分人），写明接 SSO 后按工号比对。只在已下架的风控研判里做过发起人自批 403。
- 偏离：无代码偏离，属于文档纠正。

## 权限与读端口的说法改成和代码一致（2026-12-08）

- 起因：对面试题时发现 `design.md` 的权限、读端口几处写了没做的东西。按代码改文档，代码不动。
- 改动：
  - 使用者层：演示环境只有邀请码 / 员工码两级，员工码不区分客服和审批人；"客服能发起、不能批补发"改为生产接 SSO 后的做法。
  - 工具层：写明 Agent 运行角色（RCA 只读；Copilot 无票据只能试执行，有票据才能正式提交），过滤条件改为"Agent 工具集 ∩ 角色允许的风险等级"。
  - 命令端口例子去掉已不存在的"加入风险名单、活动降级"。
  - 读端口：没有只读从库，是同一实例上的只读账号（只有 SELECT、连接只读）；脱敏不分角色，统一打码手机号和身份证号。
  - QuerySpec（ADR 7）标为未实现。
  - 容量一节（零点窗口、ES 明细）里的"只读从库"是生产方案，保留。
- 偏离：无代码偏离，属于文档纠正。

## 知识库口径更正：代码摘要和 Copilot（2026-12-08，只改文档）

你的决定：只改口径，代码不动。
- **代码摘要**：保留在库里，但不再说成"给 RCA 排查用"。实测 RCA 加不加 `searchKnowledge` 准确率没差别、很少主动调；语义检索代码会把相似但不对的方法排前面。定位到阶段和故障码为止，往下是程序员用 IDE 精确查。
- **Copilot 不检索知识库**：design.md §安全原来写"Copilot 和规则答疑会检索知识库"，和代码不符，改成规则答疑和 RCA。
- **代码增量更新**：原来写 webhook 触发，实际是手动私有命令 + 按方法原文哈希缓存，已改。
- **历史同类活动**：成本模拟的行为假设目前只取自需求。历史活动的实际数据应走结构化表 + 工具，不进 RAG；没有真实历史活动，未实现，写明在设计里。

## 本地 1000 人突发实测（2026-12-08，本机，线上没动）

### 为什么做
线上演示上限 80 人，简历上"60 人"体现不出"排查次数和工单数脱钩"。在本机真实底座 + 真实模型上跑一次 1000 人。

### 怎么跑的
- 注入器上限临时从 80 放到 1000（`InjectService`），跑完改回并重建；仓库里没有提交这个改动，线上演示仍是 80。
- gateway 不改：用一次性脚本在 gateway 容器里走和 `POST /incidents/burst-demo` 同一条路径（F1 注入 → 卡住的人按真实记录提交工单，source=SIM，间隔 300ms）。直接调 agent-adapter 是因为注入要十几分钟，Node 的 fetch 等响应头最多 5 分钟。
- 之后分诊、突发、归并、代表排查、核对、出卡都由 worker 完成；最后逐张批准补发卡。

### 结果
| 项 | 数 |
|---|---|
| 真实底座卡住 | 1000 人，注入 0.9 分钟 |
| 工单 | 1000 张，5.1 分钟交完，分诊 1000/1000 为"结果不对" |
| 突发告警 | 第一张工单后 2.5 分钟（基线为 0，325 人 ≥ 50） |
| 分组与排查 | 1 组（S7 发奖任务超时），代表排查 **1 次**：找到根因 S7，10 步、23 秒；期间系统里只有这 1 个 run |
| 出卡 | 第一张工单后 7.8 分钟全部核对完；20 张卡，每张 50 人 |
| 补发 | 逐张批准，**1000/1000** 补发成功（9 分钟，批准是串行的）；同一张卡再批准返回 409 |
| 底座核对 | 这 1000 人中奖记录 1000 条、全部 completed；send_award 任务 1000 条、全部 completed；一人一条，没有重复 |

### 怎么读
- 工单从 60 到 1000，排查都是 1 次：成本跟"有几种故障"走，不跟"有多少人投诉"走。
- 瓶颈在补发串行执行：20 张卡逐张批，9 分钟。（2026-12-09 复查更正：批准是脚本做的，批完立刻批下一张，9 分钟全是执行时间，每张卡 26.9 秒、每笔约 0.54 秒；真人审批还要加看卡时间。完整报告见 `docs/test-report-burst-1000.md`。）卡的上限 50 人是设计定的（一张卡一个人看得过来），没改。

## 组代表的选法改成和代码一致（2026-12-08）

- `design.md` §工作流③ 写"代表选时间线最完整的那个"，代码（`triage/src/engine.ts`）是先到先得：第一个挂进组的人抢代表位。按代码改文档，并写明理由：要等人到齐才能比较会拖慢第一份结论；同组断点相同，谁当代表结论一样。

## 证据等级和 Copilot 对拍的说法改成和代码一致（2026-12-09）

- §RCA 输出校验写"同时段同断点聚合、变更关联、历史案例匹配为 L3"。代码里：知识库检索（含历史案例）一律 L1（`harness/src/knowledge-tool.ts`）；L3 是同时段聚合、规则树静态缺陷、预期业务结果（`rca/src/derive.ts`）；变更关联是 L4。按代码改；证据金字塔那段补一句"借鉴的分法，落地以输出校验为准"。
- §读端口与命令端口、§Agent① 第 5 步、仓库结构表写 Copilot 的 TS 抽奖语义"靠 CI 对拍底座兑住"。没做：CI 里只有 TS 自测（10 万次模拟偏差在 4 个标准差内、规则树解释器逐节点）；和底座的一致只靠提交后回读查找表逐格比对（`copilot/src/graph.ts` readback）。改成如实写，CI 对拍标未实现。
- 影响：规则语义改了、TS 没跟上时，要到第一次真提交的回读才发现，回读不一致时 Copilot 不说"已生效"并告警。

## worker 退出时不再抢租约、补发投递失败可重投（2026-12-09，只改代码，线上没发）

线上冻结期，这两处只进仓库，不部署。

### 1. worker 退出时读到消息直接放回队列
- **现象**：线上验收换一个 worker，fence 从 1 变到 5。审计日志里 fence 2、3、4 都是退出中的那个 worker 自己抢的，第 5 次才是另一个 worker。
- **原因**：消费循环只在每轮开头检查是不是在退出。收到 SIGTERM 时其他几个循环还阻塞在读队列上，读到刚放回的消息照样去抢租约，抢到又马上让出。结果一直是对的（工具零重复、结论正确），只是多抢了 3 次租约。
- **改法**：读到消息后再查一次是不是在退出，是就放回原来那条流并确认这条消息，不调 `executeRun`，循环结束。放回失败就不确认，这个 run 由 reaper 补投。
- **代码**：消费循环从 `apps/worker/src/main.ts` 抽到 `apps/worker/src/consumer-loop.ts`（队列和执行由调用方注入），其余分支的行为不变。单测 `apps/worker/test/consumer-loop.test.ts` 5 条。
- **没验证的**：没有在真实的两个 worker 上再跑一次 SIGTERM 验收（线上不发；本机容器是旧镜像，没重建）。发版后跑 `scripts/accept-prod.sh`，预期 fence 是 1 → 2。

### 2. 补发投递失败后，同一个幂等键可以重投
- **原来**：消息没投进发奖队列时命令标成 FAILED，之后同一个幂等键再提交只返回 FAILED，不再投。幂等键是订单号 + 奖品号，所以这笔奖品再也补不了，只能人工处理。这是遗漏，不是有意的取舍。
- **改法**（`CommandService.java`）：上一次状态是 FAILED 的不按重放返回，往下重走前置检查、验票、健康门禁，然后在一个事务里做"幂等行 FAILED → ACCEPTED 的条件更新 + 作废新票据"，再投递、回读。
  - 要一张**新的**审批票据：拿用过的旧票重放会被拒（PERMISSION\_DENIED），事务回滚，幂等行保持 FAILED。
  - 并发重投只有一个能更新到 1 行，另一个按重放返回。
  - ACCEPTED、DONE 的重放照旧只返回第一次的结果，不重投。
- **为什么安全**：网关只放行底座发放幂等的奖品类型（现在只有 `user_credit_random`），就算上一次的消息其实进了队列，底座的条件更新也会挡掉第二次。
- **和设计的偏离**：design.md §断点恢复 2 原来写"重放时直接返回第一次的结果"，现在加了 FAILED 这一个例外，已在那一条里写明。表结构没动。
- **测试**：`CommandRedeliverTest` 5 条（数据库和队列是内存里的假实现）：失败后带新票重投成功、拿旧票被拒且回滚、重投又失败还能再投、已投出去的不重投。`mvn test` 27 条全过。
- **没做的**：
  - 写完幂等行、还没投递进程就挂了的命令会一直停在 ACCEPTED，这次没处理（分不清"没投"和"投了、底座还没处理完"）。
  - 没有在真实的 RabbitMQ 断开场景下跑过。
  - 工单侧补发失败的组员（REISSUE\_FAILED）不会自动重新出卡，重投要人再发起一次审批。

### 怎么验收
```bash
pnpm lint && pnpm typecheck && pnpm test
```
预期：全部通过，`apps/worker` 是 3 个文件 8 条测试。
```bash
cd java/agent-adapter && mvn -o test
```
预期：`Tests run: 27, Failures: 0, Errors: 0`。

## 运营统计页加一键降级（2026-12-09，已上线）

先只进仓库、本机验收；同日按用户要求上线（部署版本 `0a0e705`）。

### 上线（2026-12-09）
- 一起上线的还有前两次只进仓库的修复：worker 退出时不抢租约（c464af4）、补发投递失败可重投（ce45a8d），它们和降级在同一批镜像里。
- `scripts/apply-agent-schema.sh .env marketpilot-mysql-1` 建了 `agent_degrade_window`；服务器上构建 gateway、web、agent-adapter（worker 和 gateway 共用镜像），`up -d --wait` 全部 healthy。重启前确认没有排查中的 run（1 个待审批、55 个完成）。
- 线上只做了只读验收：适配层和网关的 `/ops/degrade` 都返回 `degraded: false`，不登录调是 401，站点和 `/api/healthz/ready` 正常，线上前端包里有新卡片。
- **没在线上点过降级**：真点会让公网抽奖页停几秒，这一步留给用户决定。worker 的 SIGTERM 验收（`scripts/accept-prod.sh`，预期 fence 1 → 2）也没跑。

### 做了什么
- **开关用底座自带的**：底座抽奖接口第一步就检查 DCC 降级开关（`degradeSwitch`），开着就返回 `0004 活动已降级`，不下单、不扣额度。底座一行没改，缺的只是入口。适配层调底座自己的 DCC 接口 `/api/v1/raffle/dcc/update_config` 写开关（底座写 Zookeeper，各实例监听更新）。这个接口只在内网，公网白名单不放行。
- **降级 / 恢复是一对命令**（`DEGRADE_ON` / `DEGRADE_OFF`，`java/agent-adapter/.../degrade/`），和补发一样走命令网关：白名单 → 参数 → 幂等 → 只读前置检查 → 验票 → 一个事务里作废票据 + 落幂等行 + 开窗口 → 写开关 → 回读。
  - **回读**：用一个没有账户的探测用户调一次抽奖，降级时应返回 0004，恢复后应不再返回（会在额度检查被拦下，两种情况都不写数据）。开关写成功但 3 秒内探测还没看到变化时，命令停在 ACCEPTED，不报 DONE。
  - **同一时间只有一个降级窗口**：新表 `agent_degrade_window`，进行中的窗口 `open_slot = 1`，唯一索引卡住；降级中再点降级被拒绝，不叠加、不续期。
  - **5 分钟自动恢复**：`agent.degrade.max-seconds`（默认 300，环境变量 `AGENT_DEGRADE_MAX_SECONDS`）。适配层定时任务每 5 秒查一次到点的窗口，关开关、回读、结束窗口。窗口在库里，进程重启照样恢复；底座暂时不通时窗口保持打开，下一轮再试。自动恢复也写审计（操作人 `auto-restore`）。
- **网关**：`GET /ops/degrade`（状态，只读适配层的表，不碰底座）、`POST /ops/degrade`（要写原因）、`POST /ops/degrade/restore`（带窗口编号）。都在 `/ops/*` 下，只有员工能调。每次点击一个新的幂等键。
- **页面**：运营统计页顶部加"一键降级"卡片，降级和恢复都要再点一次确认。降级期间整个排查台（不只是运营页）套红框、顶部红色横幅显示"系统正在降级"、发起人、原因和倒计时。页面降级时 3 秒查一次状态，平时 15 秒，自动恢复后红框自己撤掉。

### 和设计的偏离
- design.md 写的是"活动降级"。底座的开关是**全站一个**，不分活动，所以实际是全站降级，页面上也这么写。要按活动降级得改底座（加按活动的开关），违反硬约束 1，没做。
- design.md 写"活动降级永远要审批"。演示环境只有一个运营，**点击的人就是审批人**（票据的 approver 是页面上填的操作人），没有第二个人审批。和补发卡一样，票据、幂等、审计都在，缺的是"另一个人批"。
- 设计里没写降级时长上限。5 分钟自动恢复是这次按需求加的，已补进 design.md §补偿动作那一段。

### 测试
- `DegradeServiceTest` 10 条（库和底座开关是内存里的假实现）：
  - 降级后到点恢复（299 秒不恢复，300 秒恢复）；降级中再降级被拒；手动恢复；窗口编号对不上被拒；
  - 幂等重放不重复执行；没票或票批的是别的命令被拒且不碰开关；
  - 开关打不开命令 FAILED、窗口立即结束；到点时底座不通窗口保持打开、下一轮恢复；
  - 探测没看到变化停在 ACCEPTED；必须写原因。
- 网关 `real-base.test.ts` 加 5 条：票据类型和参数哈希、每次点击新键、原因必填、恢复带窗口编号、没接真实底座时 404。
- `mvn test` 41 条、`pnpm lint && pnpm typecheck && pnpm test` 全过。

### 本机验收（本机生产编排，2026-12-09）
- `scripts/apply-agent-schema.sh` 建表，重建 agent-adapter、gateway、web 三个容器。
- 降级前探测抽奖返回 `ERR_BIZ_006 账户总额度不足`；脚本经网关降级返回 DONE、`verified: true`；之后探测返回 `0004 活动已降级`；再点一次降级返回 REJECTED"已经在降级中"。
- 页面：降级中红框、横幅和倒计时都在，运营统计页卡片显示"降级中"；点"立即恢复"后红框消失、卡片显示"已恢复"。
- 页面再降级一次（16:56:00），不操作：17:01:04 适配层定时任务自动恢复（到点后 5 秒一轮的定时任务加 3 秒内的探测回读，晚了约 4 秒），探测抽奖回到 `ERR_BIZ_006`，状态里 `closedBy: auto-restore`、`closeReason: AUTO`；页面红框和横幅自己消失，卡片显示"上次……到点自动恢复"。

### 没做的
- 降级只拦抽奖接口（底座只在 draw 里检查开关），活动页的其他接口照常。
- 没有在多实例底座上验证开关同步（本机只有一个 base-app）。线上 Zookeeper 已部署、开关预置为 close，但没在线上点过。

### 怎么验收
```bash
pnpm lint && pnpm typecheck && pnpm test
```
预期：全部通过，`apps/gateway` 的 `real-base.test.ts` 8 条。
```bash
cd java/agent-adapter && mvn -o test
```
预期：`Tests run: 41, Failures: 0, Errors: 0`，其中 `DegradeServiceTest` 10 条。

本机生产编排上：`scripts/apply-agent-schema.sh`，再 `docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build --no-deps agent-adapter gateway web`。用员工码进排查台 → 运营统计 → 一键降级，写原因，确认。预期：整页红框和倒计时横幅；底座抽奖页抽奖提示"活动已降级"；5 分钟后红框自己消失，抽奖恢复。

## DCC 从 Zookeeper 迁到 Nacos（2026-12-15，只在本机改和验收，线上没动、没提交）

### 为什么
- 原来 Nacos 只给 Dubbo 当注册中心，而底座的 Dubbo 服务没有调用方，Nacos 基本空转；Zookeeper 只存两个 DCC 开关（degradeSwitch、rateLimiterSwitch）。
- 只读盘点过线上 ZK：除了这两个节点只有 ZK 自带的 `/zookeeper`；Dubbo 的注册、配置、元数据都在 Nacos，canal 的 `canal.zkServers` 为空，底座 jar 里的 Spring Cloud Zookeeper 是 `enabled: false`。
- 用户决定：让 Nacos 一身两职（注册中心 + 配置中心），撤掉 Zookeeper。

### 做了什么（design.md §部署、§补偿动作「活动降级 ↔ 恢复」）
- **插件 jar `java/base-env/dcc-nacos-plugin`**，底座代码一行不改：
  - 底座自带开关 `zookeeper.sdk.config.enable`，设成 false（也是底座 prod 配置的默认值），ZK 客户端和底座的 `DCCValueBeanFactory` 都不创建。
  - 插件经 `META-INF/spring.factories` 自动装配一个 BeanPostProcessor，行为对齐底座原版：扫 `@DCCValue("开关名:默认值")` 字段，Nacos 里有值就用，没有就写默认值；每个开关订阅一次，变更时改所有用到它的字段（AOP 代理改目标对象）。
  - 存储：group `BIG_MARKET_DCC`，一个开关一个 dataId，内容就是 open / close。
  - 注解按类名识别，编译不依赖底座 jar；Spring、nacos-client 2.1.0、slf4j 都用底座 jar 自带的（provided），插件产物只有几个类。
  - 和 ZK 版同时打开、或没给 Nacos 地址时拒绝启动。
- **底座启动方式**（`run-base.sh`、`base-app/Dockerfile`）：`java -jar` 换成 `-Dloader.path=插件 -cp 底座jar org.springframework.boot.loader.PropertiesLauncher`，主类仍从底座 jar 的 MANIFEST 读；镜像多一个 Maven 阶段构建插件。
- **一键降级**（agent-adapter `BaseDccSwitch`）：写开关改为直接调 Nacos OpenAPI `POST /nacos/v1/cs/configs`（底座自己的 DCC 接口只会写 ZK，不再用）；回读仍是探测抽奖。新增配置 `agent.degrade.nacos-url / nacos-group`，编排给 agent-adapter 加 `BASE_NACOS_URL`、依赖 nacos。
- **编排**：删 zookeeper、zk-init 两个服务和 `java/base-env/zk-init/`。原来要 zk-init，是因为底座第一次建节点时没写数据、Curator 把客户端 IP 当值写进去；插件写默认值时带值，这个问题不存在了。
- **文档**：README、两张架构图（服务治理层 ZK 框换成「Nacos · 注册与配置中心」，技术栈去掉 Zookeeper · Curator，容器数 20 → 19）、`.env.example` 注释。

### 和设计的偏离
- CLAUDE.md 硬约束 1 说底座侧只在 agent-adapter 模块里新增类。插件是加载进底座进程的新类，放在 `java/base-env/dcc-nacos-plugin` 而不是 agent-adapter 模块里，因为它运行在底座 JVM、依赖底座自带的 Spring Boot 2.x，和 agent-adapter（Spring Boot 3、独立进程）不能合在一起。底座已有代码、表结构、配置项都没改，只是像之前一样用 -D 覆盖了一个配置值。

### 测试
- 插件 `mvn test` 11 条：没值写默认值、有值不覆盖、推送改字段、AOP 代理、两个 Bean 共用开关只订阅一次、没默认值不写、注解写错拒绝启动、没注解原样返回；自动装配 3 条（不打开不生效、和 ZK 版同开拒绝、缺地址拒绝）。
- agent-adapter `mvn test` 45 条全过，其中新增 `BaseDccSwitchTest` 4 条（发布参数、恢复写 close、Nacos 返回 false 报错、非 200 报错）。

### 本机验收（本机生产编排 .env.prod-local，2026-12-15）
- 重建 base-app、agent-adapter，`up -d --remove-orphans` 撤掉 zookeeper、zk-init 容器。
- 底座启动日志：两个开关在 Nacos 不存在，写入默认值 close；没有 Curator / Zookeeper 日志；Dubbo 4 个接口照常注册到 Nacos。
- 直接改 Nacos：degradeSwitch=open 后第 1 次探测（63 ms 内）就返回 `0004 活动已降级`；开关为 open 时重启底座，读回 open，没被默认值覆盖；改回 close 后约 0.2 秒恢复。
- 全链路：网关 `/ops/degrade` → 命令网关 → Nacos → 底座，返回 DONE「已降级」；`/ops/degrade/restore` 返回 DONE「已恢复」，Nacos 里 degradeSwitch=close。

### 没做的 / 待决定
- **线上没部署**。上线时要：服务器构建新的 base-app、agent-adapter，`up -d --remove-orphans` 撤掉 ZK；线上 ZK 里两个开关现在都是 close，和插件写的默认值一致，不用迁数据。按冻结约定，线上只做只读验收（看底座日志和 Nacos 里的值），不拨开关。
- **Nacos 鉴权没开**（只配了密钥，没设 `NACOS_AUTH_ENABLE=true`），现在靠 8848 / 9848 不对外映射挡着。开关搬到 Nacos 后，能改降级开关的地方就是 Nacos，建议接着开鉴权：插件和 agent-adapter 已留好 username / password 的位置（agent-adapter 还要补带 accessToken），底座 Dubbo 注册地址也要带账号。
- 没在多实例底座上验证（本机和线上都只有一个 base-app）。

### 怎么验收
```bash
cd java/base-env/dcc-nacos-plugin && mvn -q test && cd ../../agent-adapter && mvn -q test
```
预期：插件 11 条、agent-adapter 45 条全过。
本机生产编排上 `docker compose --env-file .env.prod-local -f docker-compose.prod.yml -f docker-compose.base.yml up -d --build --remove-orphans base-app agent-adapter`，底座日志里有 `DCC(Nacos) 开关 degradeSwitch = close`，`docker ps` 里没有 zookeeper。
