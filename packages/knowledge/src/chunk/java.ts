import { type CstElement, type CstNode, type IToken, parse } from "java-parser";
import type { ChunkDraft } from "../types.js";

// 底座 Java 代码（design.md §知识源与切分：按方法用 AST 切，生成方法级摘要；摘要和原文分别索引）
// plan-phase2.md D6：代码摘要只存私有服务器的数据库，只有员工能查到，不进仓库。
// 这里只有切分逻辑；源码在入库时从 BIG_MARKET_HOME 读，不落地到仓库

export interface JavaMethod {
  // 相对 BIG_MARKET_HOME 的路径
  file: string;
  pkg: string;
  className: string;
  methodName: string;
  // 方法签名（到方法体的左花括号为止，去掉多余空白）
  signature: string;
  startLine: number;
  endLine: number;
  source: string;
}

// 公开口径（见 docs/progress.md）：页面上不出现课程品牌。底座的包名、作者署名在入库前去掉，文件路径只留模块和包内相对路径
const BRAND = [/cn[./\\]bugstack[./\\]?/gi, /bugstack(\.cn)?/gi, /小傅哥/g, /fuzhengwei/gi];

export function scrub(text: string): string {
  let out = text;
  for (const re of BRAND) out = out.replace(re, "");
  return out;
}

// big-market-domain/src/main/java/<包路径>/x/Y.java → big-market-domain/x/Y.java
export function shortPath(file: string): string {
  return scrub(file.replace(/\/src\/main\/java\//, "/"));
}

// 方法体至少这么多行才收：getter / setter 这类不值得摘要
export const MIN_METHOD_LINES = 4;
// 原文段落最长这么多字，超出截断（摘要另有一段）
export const MAX_SOURCE_CHARS = 4000;

const TYPE_DECLS = new Set(["normalClassDeclaration", "enumDeclaration", "normalInterfaceDeclaration", "recordDeclaration"]);
const METHOD_DECLS = new Set(["methodDeclaration", "constructorDeclaration"]);

function isNode(e: CstElement): boolean {
  return (e as CstNode).children !== undefined;
}

function firstIdentifier(n: CstNode): string | null {
  for (const list of Object.values(n.children)) {
    for (const e of list) {
      if (!isNode(e) && (e as IToken).tokenType?.name === "Identifier") return (e as IToken).image;
      if (isNode(e)) {
        const id = firstIdentifier(e as CstNode);
        if (id) return id;
      }
    }
  }
  return null;
}

function child(n: CstNode, name: string): CstNode | undefined {
  const c = n.children[name]?.[0];
  return c && isNode(c) ? (c as CstNode) : undefined;
}

export function javaMethods(file: string, text: string): JavaMethod[] {
  let cst: CstNode;
  try {
    cst = parse(text);
  } catch {
    // 解析失败的文件跳过（底座代码都能编译，正常不会走到这里）
    return [];
  }
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1] ?? "";
  const out: JavaMethod[] = [];
  const lineOf = (offset: number) => text.slice(0, offset).split("\n").length;

  const walk = (n: CstNode, classes: string[]) => {
    let stack = classes;
    if (TYPE_DECLS.has(n.name)) {
      const id = child(n, "typeIdentifier");
      const name = id ? firstIdentifier(id) : null;
      if (name) stack = [...classes, name];
    }
    if (METHOD_DECLS.has(n.name) && stack.length) {
      const header = child(n, "methodHeader") ?? child(n, "constructorDeclarator");
      const declarator = header ? (child(header, "methodDeclarator") ?? header) : undefined;
      const name = declarator ? firstIdentifier(declarator) : null;
      const body = child(n, "methodBody") ?? child(n, "constructorBody");
      const block = body && (child(body, "block") ?? (body.name === "constructorBody" ? body : undefined));
      if (name && block) {
        const start = n.location.startOffset;
        const end = n.location.endOffset + 1;
        const startLine = lineOf(start);
        const endLine = lineOf(end);
        if (endLine - startLine + 1 >= MIN_METHOD_LINES) {
          out.push({
            file: shortPath(file),
            pkg: scrub(pkg),
            className: stack.join("."),
            methodName: name,
            signature: scrub(text.slice(start, block.location.startOffset).replace(/\s+/g, " ").trim()),
            startLine,
            endLine,
            source: scrub(text.slice(start, end)),
          });
        }
      }
      // 方法里的匿名类 / 内部类方法不单独收
      return;
    }
    for (const list of Object.values(n.children)) for (const e of list) if (isNode(e)) walk(e as CstNode, stack);
  };
  walk(cst, []);
  return out;
}

// 方法属于链路哪个阶段：按包名和类名里的关键词粗分，分不出来给 null
const STAGE_HINTS: [RegExp, string][] = [
  [/rule\.?tree|tree|RuleLock|RuleStock|RuleLuckAward|DecisionTree/i, "S4"],
  [/chain|Blacklist|RuleWeight|DefaultLogicChain/i, "S3"],
  [/armory|StrategyDispatch|stock|Stock/i, "S5"],
  [/award\.?record|UserAwardRecord|AwardService|distribute/i, "S6"],
  [/task|SendMessage|SendAward|job/i, "S7"],
  [/credit|CreditAdjust|rebate/i, "S8"],
  [/RaffleOrder|partake|PartakeRaffle/i, "S2"],
  [/quota|ActivityAccount|account|RaffleActivityAccountQuota|activity/i, "S1"],
];

export function stageOfJava(m: Pick<JavaMethod, "pkg" | "className" | "methodName">): string | null {
  const key = `${m.pkg}.${m.className}.${m.methodName}`;
  for (const [re, st] of STAGE_HINTS) if (re.test(key)) return st;
  return null;
}

// 不带行号：别处改了代码、行号挪动时 anchor 不变；同名重载由调用方加序号
export function methodAnchor(m: JavaMethod, overload = 0): string {
  return `method:${m.className}#${m.methodName}${overload ? `~${overload + 1}` : ""}`;
}

export function codeSourceChunk(m: JavaMethod, codeVersion: string, overload = 0): ChunkDraft {
  const stage = stageOfJava(m);
  const src = m.source.length > MAX_SOURCE_CHARS ? `${m.source.slice(0, MAX_SOURCE_CHARS)}\n// ……（截断）` : m.source;
  return {
    source: "CODE_SOURCE",
    anchor: `src:${methodAnchor(m, overload)}`,
    title: `源码 ${m.className}#${m.methodName}`,
    content: `${m.file}:${m.startLine}-${m.endLine}\n${src}`,
    visibility: "STAFF",
    exactKeys: [m.className.split(".").pop()!, m.methodName],
    meta: { file: m.file, className: m.className, methodName: m.methodName, startLine: m.startLine, endLine: m.endLine, codeVersion, ...(stage ? { stage } : {}) },
  };
}

export function codeSummaryChunk(m: JavaMethod, summary: string, codeVersion: string, overload = 0): ChunkDraft {
  const stage = stageOfJava(m);
  return {
    source: "CODE_SUMMARY",
    anchor: methodAnchor(m, overload),
    title: `方法摘要 ${m.className}#${m.methodName}${stage ? `（${stage}）` : ""}`,
    content: `${m.className}#${m.methodName}（${m.file}:${m.startLine}）：${summary}`,
    visibility: "STAFF",
    exactKeys: [m.className.split(".").pop()!, m.methodName, ...(stage ? [stage] : [])],
    meta: { file: m.file, className: m.className, methodName: m.methodName, signature: m.signature, codeVersion, ...(stage ? { stage } : {}) },
  };
}

// 底座的错误码枚举：CODE("0001", "说明") 这种常量，一个码一段
export function enumCodeChunks(file: string, text: string, codeVersion: string): ChunkDraft[] {
  const enumName = /\benum\s+(\w+)/.exec(text)?.[1];
  if (!enumName) return [];
  const out: ChunkDraft[] = [];
  for (const m of text.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*\(\s*"([^"]+)"\s*,\s*"([^"]*)"\s*\)/gm)) {
    const [, name, code, info] = m as unknown as [string, string, string, string];
    out.push({
      source: "ERROR_CODE",
      anchor: `errcode:${enumName}.${name}`,
      title: `底座错误码 ${code}（${enumName}.${name}）`,
      content: `底座错误码 ${code}，枚举 ${enumName}.${name}，含义：${scrub(info)}。定义在 ${shortPath(file)}。`,
      visibility: "STAFF",
      exactKeys: [code, name],
      meta: { file: shortPath(file), enum: enumName, name, codeVersion },
    });
  }
  return out;
}
