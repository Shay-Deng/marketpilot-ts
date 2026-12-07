import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";

// run 状态机（design.md §执行状态机；plan.md §3 #13 增加 QUEUED）
export const RUN_STATUSES = [
  "QUEUED",
  "RUNNING",
  "WAITING_APPROVAL",
  // Copilot 反问运营、等回答（plan-phase2.md M11）
  "WAITING_INPUT",
  "BLOCKED",
  "DONE",
  "FAILED",
  "CANCELLED",
] as const;
export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["DONE", "FAILED", "CANCELLED"];

export const AgentName = z.enum(["rca", "copilot", "faq"]);
export type AgentName = z.infer<typeof AgentName>;

// 提交 run：提交和订阅分开，POST /runs 立即返回 runId
export const SubmitRunRequest = z.object({
  agent: AgentName,
  // 幂等键：刷新重复提交只返回同一个 run
  idempotencyKey: z.string().min(8).max(128),
  input: z.object({
    // 工单原文，先经过没有工具的抽取节点
    ticketText: z.string().min(1).max(2000),
    // 演示页可以直接带上；没带时由抽取节点从工单里抽
    userId: Id.optional(),
    activityId: Id.optional(),
    // 工单提交时间，排查时间窗按它往前推 24 小时；不传用当前时间（仿真数据集用它的 dataAsOf）
    reportedAt: IsoDateTime.optional(),
    // 用户反馈针对的那一次抽奖的时间（抽奖页从抽奖记录点进来时带上）：
    // 给了就只查这次抽奖前后几分钟，结论只针对这一次；不给就按 reportedAt 往前 24 小时排查
    drawAt: IsoDateTime.optional(),
    // 用户在页面上看到的这次抽奖的奖品：连抽时用来从相邻几笔里挑准是哪一笔
    drawAwardId: Id.optional(),
    // 工单归并触发的排查（design §不重复触发）：这一组的代表，run 结束后由代码把结论挂到组上
    incidentKey: z.string().min(8).max(80).optional(),
    groupKey: z.string().min(1).max(200).optional(),
    // 对应的工单（抽奖页反馈、规则答疑）
    ticketId: Id.optional(),
    // 分诊在入口已经做过的隔离抽取：RCA 直接用，不再抽第二遍
    extracted: z
      .object({
        userId: Id,
        activityId: Id,
        claim: z.string().min(1).max(200),
      })
      .optional(),
  }),
  // 仿真底座的数据集 id（plan.md §3 #18），只在接仿真底座时使用
  datasetId: Id.optional(),
});
export type SubmitRunRequest = z.infer<typeof SubmitRunRequest>;

export const SubmitRunResponse = z.object({
  runId: Id,
  status: RunStatus,
  // true 表示幂等键命中，返回的是已存在的 run
  deduplicated: z.boolean(),
});
export type SubmitRunResponse = z.infer<typeof SubmitRunResponse>;
