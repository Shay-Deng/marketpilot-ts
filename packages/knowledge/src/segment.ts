// 中文分词（plan-phase2.md M14 偏差：不装 zhparser，用 Node 自带的 Intl.Segmenter 在入库时分词，
// 存进 Postgres 的 tsvector，查询时同样分词后拼 tsquery）。
// Segmenter 的词典对业务词切得不稳（"解锁"有时切成"解|锁"），所以汉字串再补一组二元组兜底

const SEG = new Intl.Segmenter("zh", { granularity: "word" });
const HAN = /\p{Script=Han}/u;
const HAN_RUN = /\p{Script=Han}+/gu;

// 常见虚词、口语词：单独出现没有区分度
const STOP = new Set([
  "的", "了", "是", "在", "我", "你", "他", "她", "它", "们", "吗", "呢", "啊", "吧", "呀", "和", "与", "或", "也", "都", "就", "还", "又",
  "为啥", "为什么", "怎么", "什么", "这个", "那个", "一个", "没有", "可以", "我的", "你们", "请问", "一下",
]);

export function tokenize(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const s of SEG.segment(lower)) {
    if (!s.isWordLike) continue;
    const w = s.segment;
    if (HAN.test(w)) {
      // 单个汉字没有区分度，交给二元组
      if (w.length >= 2 && !STOP.has(w)) out.push(w);
    } else {
      out.push(w);
    }
  }
  for (const run of lower.match(HAN_RUN) ?? []) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOP.has(bi)) out.push(bi);
    }
  }
  return out;
}

// tsvector 字面量：每个词带位置，按原样保留（不经过 Postgres 的解析器，下划线不会被拆开）
export function toTsVector(tokens: string[]): string {
  return tokens.map((t, i) => `${quote(t)}:${i + 1}`).join(" ");
}

// tsquery 字面量：去重后 OR 起来，排序交给 ts_rank
export function toTsQuery(tokens: string[]): string | null {
  const uniq = [...new Set(tokens)];
  return uniq.length ? uniq.map(quote).join(" | ") : null;
}

function quote(t: string): string {
  return `'${t.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}
