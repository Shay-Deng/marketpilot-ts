# MarketPilot · 给 Claude Code 的 Prompt

## 开工前准备（你自己做，5 分钟）

1. 新建空仓库 `marketpilot`，把 `CLAUDE.md` 放在根目录。
2. 打开设计文档，把"设计文档"这个标签页导出为 Markdown，存成 `docs/design.md`。
3. 准备模型的 API Key，填进本地 `.env`。这个文件不提交。
4. 云服务器先不用买，到 M8 再准备。

范围：先做设计文档上线计划的**第 1 阶段：RCA 只读 + 部署上线**，这样最早拿到能演示的网址。风控、Copilot 和高风险写，等第 1 阶段上线之后再做。

---

## Prompt 0：读文档，出计划（第一次对话粘这段）

```
读完 CLAUDE.md 和 docs/design.md 的全文。这一轮先不要写任何代码。

输出 docs/plan.md，包含四部分：
1. 你对系统的理解，一页以内：三个 Agent 各做什么、第 1 阶段只做什么、数据和控制怎么流动。
2. 按下面的里程碑 M0–M9 拆任务。每个里程碑写清楚：对应设计文档的哪些章节、要建的文件或模块、验收命令和预期结果。
3. 设计文档里实现时会有歧义、矛盾或者库做不到的地方。每条附上你推荐的方案。
4. 需要我提供的东西，比如 API Key、云服务器、底座仓库的路径和启动方式。

里程碑：
- M0 仓库骨架与 CI
- M1 contracts
- M2 operators（先写单测）
- M3 harness
- M4 仿真底座与故障注入器（F1–F8）
- M5 RCA 图、checkpoint、租约与 fence
- M6 评测与门禁
- M7 gateway / worker / 演示页
- M8 部署上线（先接仿真底座）
- M9 接真实大营销底座

写完 plan.md 就停下，等我确认。
```

---

## 每个里程碑的 Prompt

每次新开一个对话，粘对应的一段。开头那句不用改。

```
读 CLAUDE.md、docs/plan.md、docs/progress.md，然后开始 M__。只做这一个里程碑，做完按 CLAUDE.md 的收尾要求停下。
```

在这句后面，接上对应里程碑的要点。

**M0 仓库骨架与 CI**
```
- pnpm workspace，各包都建好空壳；tsconfig 开 strict；ESLint 加边界规则。
- 测试用 vitest。GitHub Actions 跑 lint、typecheck、test 三项。
- docker-compose.dev.yml 起 Postgres 16 + pgvector 和 Redis；再写一份 .env.example。
- 验收：pnpm i && pnpm -r test 全绿；故意在 packages/agents/rca 里 import adapter-fake，lint 必须失败。
```

**M1 contracts**
```
- 读端口接口：RCA 第 1 阶段用到的只读查询，以设计文档为准。
- 命令信封：第 1 阶段只定义类型，不实现。
- 证据类型：等级 L1–L4。
- RCA 报告 schema：结论只能是 ROOT_CAUSE_FOUND、NO_ISSUE、INCONCLUSIVE 之一，带证据链、置信度、建议动作。
- SSE 业务事件类型。
- 全部用 zod 定义，导出 TS 类型。
```

**M2 operators（必须先写单测）**
```
- 8 阶段链路本体：放在 YAML 里，写加载器。
- 时间线拼接。
- 不变量断点：找第一个被打破的不变量。
- 置信度：按引用证据的最高等级映射成高、中、低；没有 L3 及以上证据不允许下根因（ROOT_CAUSE_FOUND）；unknowns 非空再降一档。
- 窗口计数、紧急程度：为后面的风控预留。
- 单测覆盖 F1–F8 每一类的标准场景，以及边界情况。
```

**M3 harness**
```
- 工具注册表：工具名带版本号。
- 8 步生命周期。
- 三层权限，路径围栏（resolve、对父目录做 realpath、要求以 ROOT + sep 开头）。
- 预算。
- LoopDetector：参数按 key 排序后再哈希；第一次超限给提示，第二次终止。
- 5 种错误码，错误作为结果返回。
- 证据库，引用校验。
- 大结果落库，只回传 resultRef。
- 上下文分层，压缩后校验证据 ID 和数字都还在。
- 每一项都有单测。
```

**M4 仿真底座与故障注入器**
```
- adapter-fake 实现读端口。数据不写死，由故障注入器按剧本生成。
- 剧本覆盖 F1–F8，每个用例附带标准答案（期望结论和期望阶段）。
- 行为模拟器：按画像生成普通用户，作为背景流量。
- 写一个命令行，能一键生成"某个场景的一组用户数据"。
```

**M5 RCA 图**
```
- 用 LangGraph.js 搭这条流程：代码并发拿基础证据 → 断点定位 → 假设与验证循环（最多 8 步，每步带 expect）→ 生成报告。
- 证据不够时输出 INCONCLUSIVE，并列出还缺什么。
- checkpoint 用 Postgres checkpointer。
- agent_run 表带 lease_owner、lease_until、fence：租约 30 秒，每 10 秒续一次；在 checkpoint 事务里比对 fence。
- run 状态机：RUNNING / WAITING_APPROVAL / BLOCKED / DONE / FAILED / CANCELLED。
- 验收：用 Mock 模型跑通 F1；在执行中途 kill 掉 worker，另一个 worker 能接手并完成，而且：已写入 checkpoint 的节点不重跑；被中断节点里已执行过的工具调用按 (runId, stepId) 去重，不重复执行；旧 worker 迟到的 checkpoint 写入被 fence 拒绝。
```

**M6 评测与门禁**
```
- eval runner：F1–F8 每个用例跑 N 次。
- P0 规则由代码判，语义项用模型评委。
- 输出指标：根因准确率、误报率、断言级幻觉率。
- 门禁不达标时，进程退出码非 0。
- CI 里用 Mock 模型跑快速版；另写一个命令，用真实模型跑完整版并输出报告。
```

**M7 gateway / worker / 演示页**
```
- POST /runs 提交后立即返回 runId。
- GET /runs/:id/events 是 SSE：事件先写入 run_event 再推送；支持 Last-Event-ID 续传；15 秒一次心跳；message.delta 每 1 秒合并一次。
- worker 从队列取 run 执行。
- 演示页 apps/web 的流程：选一个故障场景 → 注入 → 输入"用户 X 说抽中了没到账" → 实时看到步骤、工具调用、证据 → 最终报告，证据链可以点开。
- 另做一个页面展示最近一次评测结果。
- traceparent 贯穿 gateway、worker 和工具调用。
```

**M8 部署上线（先接仿真底座）**
```
- 每个 app 一个多阶段 Dockerfile；写 docker-compose.prod.yml。
- 用 Caddy 自动申请 HTTPS。
- readiness 健康检查；收到下线信号时：停止领取新 run → 写完 checkpoint → 释放租约。
- 演示防护：
  - 邀请码登录。
  - 按 IP 限流。
  - 每日模型花费上限，用环境变量配置，超了就返回友好提示。
  - 只读演示。
- README 写清楚：架构图、本地启动、部署步骤、3 分钟演示脚本（面试时照着点）。
- 写出我需要买的服务器规格，以及一步步的部署命令。
```

**M9 接真实大营销底座**（在底座仓库里另开一个 Claude Code 会话，先把 CLAUDE.md 的"硬约束 1"贴给它）
```
- 在大营销仓库里新增 agent-adapter 模块，不改任何已有类。内容包括：
  - 只读查询接口；
  - 命令网关骨架：验票 + agent_command 幂等表，第 1 阶段只建好不开放。
- 回到 marketpilot：实现 adapter-big-market 的读端口。
- 在底座的测试环境里注入 F1–F8，复跑评测，把结果和仿真底座的结果做对比，写进 progress.md。
- 更新 docker-compose.prod.yml，让底座和 Agent 一起部署。
```

---

## 你每个里程碑要审什么（5 分钟清单）

- [ ] 跑一遍 progress.md 里给的验收命令，结果和写的一致。
- [ ] "偏离设计"那一栏：每条理由都站得住；站不住的让它改回去。
- [ ] 抽查一个核心函数，能用自己的话讲清楚它在做什么（面试会问）。
- [ ] `git diff` 里没有密钥，没有改到底座已有文件。
- [ ] "待决定"里的问题都回复了，再开始下一个里程碑。
