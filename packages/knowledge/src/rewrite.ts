// Query 改写（design.md §检索链路 1）：由代码做，不调模型
//   抽实体：活动 id、故障码、表名、阶段 → 精确过滤 / 精确匹配
//   口语问题追加规范说法（原文保留），让关键词和向量两路都更容易对上规范文本

export interface Rewritten {
  // 用来召回的文本：原文 + 追加的规范说法
  text: string;
  activityIds: string[];
  // 走元数据精确匹配的串：故障码、表名、阶段
  exactKeys: string[];
}

// 口语 → 规范说法
const SYNONYMS: [RegExp, string][] = [
  [/没(给我)?发|没到账|没收到|不到账|没有到账|没发放/, "奖品发放失败原因 发奖任务 入账"],
  [/抽不到|抽不中|一直不中|老是不中|从来没中/, "中奖概率 奖品解锁条件 次数锁 兜底奖品"],
  [/保底|安慰奖|只给积分|都是积分/, "兜底奖品 随机积分"],
  [/大奖|好奖品|贵的奖品/, "高价值奖品 解锁条件"],
  [/几次|多少次|次数/, "抽奖次数 解锁门槛"],
  [/概率|几率|中奖率/, "中奖概率 奖品与概率"],
  [/没了|发完|抽完|没货|售罄/, "库存 售罄 兜底奖品"],
  [/什么时候|截止|结束|开始/, "活动时间"],
  [/积分.*(换|兑换)|怎么参加|怎么抽/, "参与方式 积分兑换抽奖次数"],
  [/审核|复核|发放中|待发放/, "高价值奖品 发放复核"],
  [/黑名单|被封|封号|违规/, "违规账号 兜底奖品"],
];

const ACTIVITY_ID = /(?<!\d)\d{6}(?!\d)/g;
const FAULT_CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const TABLE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
const STAGE = /\bS[1-8]\b/g;

export function rewriteQuery(q: string): Rewritten {
  const extra = SYNONYMS.filter(([re]) => re.test(q)).map(([, s]) => s);
  const exact = [...(q.match(FAULT_CODE) ?? []), ...(q.match(TABLE) ?? []), ...(q.match(STAGE) ?? [])];
  return {
    text: extra.length ? `${q} ${extra.join(" ")}` : q,
    activityIds: [...new Set(q.match(ACTIVITY_ID) ?? [])],
    exactKeys: [...new Set(exact)],
  };
}
