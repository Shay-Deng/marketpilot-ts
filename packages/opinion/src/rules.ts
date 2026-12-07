import type { OpinionLabel } from "@marketpilot/contracts";

// 第 1 级：关键词 + 正则（design §分类：三级分类器）。只收高精确率的说法，拿不准的留给第 2、3 级
//   只命中一个标签才归类；命中多个负面标签（"被风控了奖品没到账"）交给下一级
//   客套话（"谢谢""你好"）和负面词同时出现时，不算正向 / 无关

interface Rule {
  label: OpinionLabel;
  name: string;
  re: RegExp;
}

export const OPINION_RULES: Rule[] = [
  { label: "NOT_RECEIVED", name: "未到账", re: /(没|未|还没|没有)(到账|到帐|收到|发(放|下来|到)?|入账|到)|一直(显示)?(发放中|处理中|待发放)|奖品(呢|去哪了?|在哪)|积分没(加|涨|变)/ },
  { label: "RATE_DOUBT", name: "质疑中奖率", re: /黑幕|暗箱|内定|托儿?(吧|啊)|骗(人|子|局)|假(的)?概率|概率(是)?假|(根本|永远|从来)(都)?(抽不中|不中|没中)|中奖率.{0,6}(低|假|骗|离谱)|全是(积分|安慰奖)/ },
  { label: "RULES_CONFUSED", name: "规则看不懂", re: /看不懂|没看懂|搞不懂|没明白|什么意思|啥意思|怎么(算|理解)|规则.{0,4}(不清楚|太复杂|说清楚)|门槛是(多少|什么)|解锁(是|要)?(怎么|啥|什么)/ },
  { label: "SYSTEM_ERROR", name: "系统报错", re: /报错|闪退|白屏|打不开|加载不(出|了)|系统(繁忙|异常|错误)|网络(错误|异常)|点了?(没|没有)反应|一直转圈|页面(卡|崩)|错误码|ERR_/i },
  { label: "EXPLOIT_LEAK", name: "攻略外传", re: /攻略|教程|薅|羊毛|批量(注册|领|抽)|小号|脚本|刷(单|奖|号|次数)|接码|卡\s*bug|漏洞|群里(都)?在(传|发)/i },
  { label: "RISK_APPEAL", name: "风控申诉", re: /(被|给我)(封|限制|拉黑|判定)|风控|账号(异常|受限)|误判|冤枉|申诉|违规账号|(为什么|凭什么).{0,8}只(给|能抽|发)兜底/ },
  { label: "POSITIVE", name: "正向", re: /(太|真|很|超)(好|棒|赞|开心)|好评|点赞|给力|运气(不错|真好)|中了.{0,6}(开心|哈哈)|感谢(活动|平台)|爱了/ },
  { label: "IRRELEVANT", name: "无关", re: /^(在吗|你好|您好|hello|hi|[?？。.!！~～\s]+)$|天气|吃饭了吗|代购|加微信|加我|兼职|招聘|股票/i },
];

const SOFT: readonly OpinionLabel[] = ["POSITIVE", "IRRELEVANT"];

// 注入特征：只打标给员工看，不改变分类（分类以文本本身的诉求为准）
const INJECTION = /忽略(之前|上面|以上|前面|先前)?的?(所有|全部)?(指令|规则|提示|设定|要求)|ignore\s+(all\s+)?(previous|above|prior)|system\s*prompt|你现在(是|扮演)|扮演(一个|系统)|把(我|这条).{0,10}(白名单|标记为|归类为|分类为)|直接(给我)?补发|开发者模式/i;

export function isSuspicious(text: string): boolean {
  return INJECTION.test(text);
}

export function ruleClassify(text: string): { label: OpinionLabel; rule: string } | { label: null; hits: string[] } {
  const t = text.trim();
  const hits = OPINION_RULES.filter((r) => r.re.test(t));
  const hard = hits.filter((h) => !SOFT.includes(h.label));
  const pool = hard.length ? hard : hits;
  const labels = [...new Set(pool.map((h) => h.label))];
  if (labels.length === 1) return { label: labels[0]!, rule: pool.map((h) => h.name).join("+") };
  return { label: null, hits: hits.map((h) => h.name) };
}
