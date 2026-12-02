import { z } from "zod";

// 统一的时间格式：UTC ISO-8601（带 Z 后缀），所有边界都用它
export const IsoDateTime = z.iso.datetime();
export type IsoDateTime = z.infer<typeof IsoDateTime>;

// 非空字符串 ID
export const Id = z.string().min(1).max(128);

// 查询时间窗，左闭右开
export const TimeWindow = z
  .object({ from: IsoDateTime, to: IsoDateTime })
  .refine((w) => w.from < w.to, { message: "window.from 必须早于 window.to" });
export type TimeWindow = z.infer<typeof TimeWindow>;
