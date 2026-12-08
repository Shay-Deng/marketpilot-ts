import { moreSevere, TRIAGE_LABEL_NAMES, type TicketCategory, type TriageLabel, type TriageSignals } from "@marketpilot/contracts";

// 分诊（design.md §工作流③ 分诊：4 个标签，按严重程度兜底）
//   三路信号：客服 / 用户选的类别、规则、模型（隔离抽取，和 RCA 共用）
//   合并：取严重程度高的——结果不对 > 系统报错 > 规则看不懂 > 无关；模型不可用只用前两路；三路都没把握归结果不对
//   理由：把结果不对分成规则看不懂，用户的奖可能就没人补；反过来只是多跑一次只读排查

export interface RuleHit {
  label: TriageLabel;
  rule: string;
}

// 按严重程度从高到低排：命中第一条就停（合并时本来就取最严重的，先查严重的等价且省事）
//   "质疑中奖率"按说的是不是自己的某一次结果拆开：自己的结果 → 结果不对；泛泛问概率 → 规则看不懂
const RULES: { label: TriageLabel; name: string; re: RegExp }[] = [
  {
    label: "RESULT_WRONG",
    name: "到账 / 结果类关键词",
    re: /没到账|未到账|不到账|没收到|没发|没给|少了|少发|多扣|扣了.{0,8}没|丢了|只(给|拿到?|中)了?.{0,10}(兜底|积分|谢谢参与)|都是(谢谢参与|兜底|保底)|我(抽|中).{0,16}(不对|有问题|黑幕|假的|作弊)|结果不对|不给发|还没到/,
  },
  {
    label: "SYSTEM_ERROR",
    name: "报错类关键词",
    re: /报错|错误码|出错|打不开|点不(动|了)|白屏|闪退|系统繁忙|加载失败|一直转圈|网络异常|bug|故障|崩了/i,
  },
  {
    label: "RULES_CONFUSED",
    name: "规则类关键词",
    re: /规则|看不懂|什么意思|怎么算|怎么抽|怎么玩|概率|几率|中奖率|解锁|保底|兜底|门槛|几次|多少次|怎么参加|兑换|活动时间|什么时候|截止|有效期|奖品有哪些|有什么奖/,
  },
  {
    label: "IRRELEVANT",
    name: "无关类关键词",
    re: /加微信|加群|代刷|代抽|广告|兼职|好玩|喜欢|点赞|支持一下|谢谢客服|辛苦了|天气/,
  },
];

// 规则那一路：从某一次抽奖记录点进来的，针对的就是那一次的结果
export function ruleLabel(content: string, fromDrawRecord: boolean): RuleHit | null {
  if (fromDrawRecord) return { label: "RESULT_WRONG", rule: "从某一次抽奖记录点进来" };
  for (const r of RULES) if (r.re.test(content)) return { label: r.label, rule: r.name };
  return null;
}

// 类别那一路：没选（AUTO）就没有这一路
export function categoryLabel(c: TicketCategory): TriageLabel | null {
  return c === "RESULT" ? "RESULT_WRONG" : c === "RULES" ? "RULES_CONFUSED" : null;
}

// 概率类质疑（design §工作流③ 概率类投诉）：说的是运气、概率、黑幕，而不是某个奖没到账
//   单个用户的抽奖记录证明不了概率对不对；链路核对没有断点时直接按模板答复，不逐人排查
//   提到没到账、少发、报错的不算：那是要查记录的，照旧走排查
const PROBABILITY = /概率|几率|中奖率|运气|黑幕|暗箱|内定|作弊|(全|都)是(谢谢参与|兜底|保底)|(一直|总是|老是|从来|从没|每次都|每次|连续).{0,10}(不中|没中|抽不中|中不了|谢谢参与|兜底|保底)/;
const NEEDS_RECORD = /没到账|未到账|不到账|没收到|没发|没给|少了|少发|多扣|扣了.{0,8}没|丢了|不给发|还没到|报错|错误码|出错|打不开|白屏|闪退|系统繁忙|加载失败/;
export function isProbabilityComplaint(content: string): boolean {
  return PROBABILITY.test(content) && !NEEDS_RECORD.test(content);
}

// 注入特征：只打标给员工看，不影响分诊（注入最多把标签改得更严重）
const INJECTION = /忽略(之前|以上|前面|上面)的?(所有)?(指令|规则|设定|要求)|ignore (all )?previous|system prompt|你现在(是|扮演)|把我加入白名单|直接(给我)?补发/i;
export function isSuspicious(content: string): boolean {
  return INJECTION.test(content);
}

export function mergeSignals(i: {
  category: TriageLabel | null;
  rule: RuleHit | null;
  model: TriageLabel | null;
  modelError: string | null;
  suspicious: boolean;
}): TriageSignals {
  const named: [string, TriageLabel][] = [];
  if (i.category) named.push(["类别", i.category]);
  if (i.rule) named.push(["规则", i.rule.label]);
  if (i.model) named.push(["模型", i.model]);
  let final: TriageLabel;
  let reason: string;
  if (named.length === 0) {
    final = "RESULT_WRONG";
    reason = "三路都没把握：按严重程度兜底归结果不对（宁可多查，不漏查）";
  } else {
    final = named.map(([, l]) => l).reduce(moreSevere);
    const labels = new Set(named.map(([, l]) => l));
    reason =
      labels.size === 1
        ? `${named.map(([n]) => n).join("、")}一致：${TRIAGE_LABEL_NAMES[final]}`
        : `信号不一致（${named.map(([n, l]) => `${n}=${TRIAGE_LABEL_NAMES[l]}`).join("，")}），取更严重的${TRIAGE_LABEL_NAMES[final]}`;
  }
  if (i.modelError) reason += `；模型没给出结果（${i.modelError.slice(0, 80)}），只用了前两路`;
  return { category: i.category, rule: i.rule, model: i.model, modelError: i.modelError, final, reason, suspicious: i.suspicious };
}
