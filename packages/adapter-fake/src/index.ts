// @marketpilot/adapter-fake：仿真底座，实现 MarketingReadPort
import { readFileSync } from "node:fs";

export * from "./fake-read-port.js";

// 本 adapter 提供的链路本体 YAML 实例（plan.md §3 #16），worker 启动时注入
export function loadOntologyYaml(): string {
  return readFileSync(new URL("./chain.yaml", import.meta.url), "utf8");
}
