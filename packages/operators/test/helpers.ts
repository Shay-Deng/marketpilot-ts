import { readFileSync } from "node:fs";
import { loadOntology } from "../src/index.js";

// 测试里从磁盘读默认本体；生产环境由 adapter 提供 YAML 文本
export const DEFAULT_YAML = readFileSync(new URL("../src/ontology/chain.yaml", import.meta.url), "utf8");
export const ontology = loadOntology(DEFAULT_YAML);
