// 答复校验（design.md §检索链路 6：答案引用段落 id，引用校验和 Harness 里的证据引用是同一套思路）
//   ① 至少引用一条，引用的必须是这次检索到的条款
//   ② 答复里的每个数字都要在被引用条款的原文里出现（不许估算、换算、编造）
//   ③ 长度合理，不带链接

export interface ClauseRef {
  chunkId: string;
  content: string;
}

const NUMBER = /\d+(?:\.\d+)?/g;

export function validateAnswer(answer: string, citations: string[], retrieved: ClauseRef[]): string[] {
  const issues: string[] = [];
  const byId = new Map(retrieved.map((c) => [c.chunkId, c]));
  const cited = [...new Set(citations)];
  if (!cited.length) issues.push("没有引用任何条款");
  const unknown = cited.filter((id) => !byId.has(id));
  if (unknown.length) issues.push(`引用了检索结果里没有的条款：${unknown.join("、")}`);
  const text = answer.trim();
  if (text.length < 4) issues.push("答复太短");
  if (text.length > 300) issues.push("答复超过 300 字");
  if (/https?:\/\/|www\./i.test(text)) issues.push("答复里不能带链接");
  const source = cited.flatMap((id) => (byId.get(id) ? [byId.get(id)!.content] : [])).join("\n");
  const allowed = new Set(source.match(NUMBER) ?? []);
  const bad = [...new Set(text.match(NUMBER) ?? [])].filter((n) => !allowed.has(n));
  if (bad.length) issues.push(`答复里的数字 ${bad.join("、")} 在被引用的条款里找不到`);
  return issues;
}
