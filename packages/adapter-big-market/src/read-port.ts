import { type MarketingReadPort, PortError, READ_PORT_METHODS, READ_PORT_SCHEMAS, type ReadPortMethod } from "@marketpilot/contracts";
import type { AgentAdapterClient } from "./client.js";

// 真实底座的读端口：每个方法都转成 POST /agent/v1/read/{method}，返回值过一遍 contracts 里的 zod schema。
// 映射规则（哪张表对应哪个阶段、哪些是推断的）写在 Java 侧 ReadService 的注释和 docs/progress.md 里
type Impl = { [M in ReadPortMethod]: MarketingReadPort[M] };

export function createBigMarketReadPort(client: AgentAdapterClient): MarketingReadPort {
  const impl = {} as Record<ReadPortMethod, (q: unknown) => Promise<unknown>>;
  for (const m of READ_PORT_METHODS) {
    impl[m] = async (q: unknown) => {
      const raw = await client.request("POST", `/agent/v1/read/${m}`, q);
      const parsed = READ_PORT_SCHEMAS[m].output.safeParse(raw);
      // 底座返回的形状和契约对不上，是适配层的缺陷，不能让模型看到半截数据
      if (!parsed.success) throw new PortError("TRANSIENT", `agent-adapter 的 ${m} 返回值不符合契约：${parsed.error.issues[0]?.message ?? ""}`);
      return parsed.data;
    };
  }
  return impl as unknown as Impl;
}
