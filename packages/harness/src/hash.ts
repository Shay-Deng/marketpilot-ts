import { createHash } from "node:crypto";

// 稳定序列化：对象的 key 递归排序，保证参数顺序不同的同一调用得到同一个字符串
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// 参数哈希：循环检测和步骤去重都用它
export function hashArgs(args: unknown): string {
  return sha256Hex(stableStringify(args)).slice(0, 16);
}
