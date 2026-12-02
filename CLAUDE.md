# MarketPilot · Claude Code 工作约定

## 这是什么

MarketPilot 是接在"大营销"抽奖平台上的 TypeScript Agent 服务。
- 大营销（底座）：Java / DDD，私有学习项目，在另一个仓库。
- MarketPilot：自研，要真实部署上线，给面试官演示。

**设计依据只有一份：`docs/design.md`**（从设计文档导出）。
- 实现时不做新的架构决策。
- 文档没写、写得矛盾，或者和库的实际能力冲突时：写进 `docs/progress.md` 的"待决定"，附上你推荐的方案，然后停下来问我。不要静默修改设计。

## 硬约束（任何时候都不能违反）

1. **不改底座已有代码。** 底座侧只能在新增的 `agent-adapter` 模块里新增类、接口和表。不改已有类，不改已有表结构，不改已有配置项。
2. **依赖方向固定。**
   - `packages/agents/*` 只能依赖 `contracts`、`harness`、`operators`。
   - 禁止 import `adapter-*`。用 ESLint 边界规则在 CI 里卡住。
3. **Agent 不直接写底座。**
   - 所有写操作都走 Java 侧命令网关（验票 + 幂等表）。
   - 第一阶段只做只读。
4. **计数、阈值、置信度、紧急程度全部由代码算，模型不参与。**
5. **结论必须引用证据。**
   - 模型的结论必须引用证据库里的 `evidence_id`。
   - 引用校验不通过，不允许输出 `ROOT_CAUSE_FOUND`。
6. **工具调用固定走 8 步生命周期：**
   - 顺序：参数校验 → 权限 → 顺序检查 → 预算与循环检测 → 审批 → 执行 → 结果处理 → 记录。
   - 错误作为结果返回，不抛出图外。
7. **密钥只放环境变量。**
   - 仓库里只放 `.env.example`。
   - 不提交任何真实用户数据。

## 技术栈（已定，不要替换）

- Node 22 LTS，TypeScript strict，pnpm workspace monorepo
- 编排：LangGraph.js，checkpoint 用 Postgres checkpointer
- 存储：
  - Postgres 16 + pgvector：checkpoint、run、事件、证据、审计、知识库
  - Redis：Agent 侧的去重、限流、计数
- 服务与校验：
  - gateway 用 Fastify，事件推送用 SSE
  - 所有边界的输入输出都用 zod 校验
- 测试：vitest
- 部署：Docker Compose
- 模型：OpenAI 兼容接口
  - 主模型和备用模型都用环境变量配置：`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`，备用的加 `FALLBACK_` 前缀
  - 测试和 CI 默认用 Mock 模型
- 演示前端：`apps/web`，Vite + React，做到最小可用即可

用任何库的 API 之前，先查它当前的官方文档，不要凭记忆写函数签名。LangGraph.js 变化很快。

## 仓库结构

| 包 | 职责 |
|---|---|
| `apps/gateway` | Fastify：鉴权、提交 run、SSE 事件流、审批接口 |
| `apps/worker` | 从队列拉 run，执行 LangGraph 图，维护租约与 fence |
| `apps/web` | 演示页面 |
| `packages/contracts` | 读端口 / 命令端口接口、命令信封、事件类型、zod schema |
| `packages/harness` | 工具注册表、权限、审批、预算、循环检测、截断、重试熔断、证据库、上下文管理 |
| `packages/operators` | 纯函数算子：时间线拼接、不变量断点、置信度、窗口计数、紧急程度等 |
| `packages/agents/*` | `rca`（第一阶段）；之后加 `risk`、`copilot` |
| `packages/adapter-fake` | 仿真底座：实现读端口，数据由故障注入器生成 |
| `packages/adapter-big-market` | 真实底座的端口实现（REST 客户端）、链路本体 YAML |
| `packages/eval` | 评测 runner、P0 规则、模型评委、回归门禁 |
| `tools/simulator`、`tools/loadtest` | 仿真组件与故障注入器、k6 压测脚本 |

## 工作方式

- 按 `docs/plan.md` 的里程碑推进，**一次只做一个里程碑**。
- 先写接口和测试，再写实现。`operators` 必须先写单测。
- 代码注释用中文，写在代码的上一行，不写在行尾。
- 提交要小而完整。commit message 写明对应设计文档的哪一节。
- 每个里程碑结束时依次做：
  1. 测试全绿，lint 和 typecheck 通过
  2. 更新 `docs/progress.md`：做了什么、和设计的偏离及原因、待我决定的问题
  3. 写出我该怎么验收：命令和预期输出
  4. **停下来，等我审阅后再继续**
