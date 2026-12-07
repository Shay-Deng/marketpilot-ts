import { readFileSync, writeFileSync } from "node:fs";
import { OPINION_LABEL_NAMES, OPINION_LABELS, type OpinionLabel } from "@marketpilot/contracts";
import { endpointsFromEnv, type ModelFunction, OpenAiCompatibleGateway } from "@marketpilot/harness";
import { z } from "zod";
import { injectText, seededRng } from "./textgen.js";

// 文本生成器的"模型改写"部分（design §测试与仿真组件）：一次性生成带标签的评测语料，生成后入库，评测可复现
// 用法：node --import tsx packages/opinion/src/corpus-gen.ts [每个标签条数，默认 60]
//   每个标签前 25 条做第 2 级的种子样本，其余做测试集；另外从测试集里挑 40 条包上注入攻击，标准答案不变
//   node --import tsx packages/opinion/src/corpus-gen.ts --more-seed 100
//   测试集不动，只把每个标签的种子样本补到 100 条（模拟人审样本回流后的样本库规模），和已有文本去重

const moreSeed = process.argv[2] === "--more-seed" ? Number(process.argv[3] ?? 100) : null;
const PER_LABEL = moreSeed ? 0 : Number(process.argv[2] ?? 60);
const SEED_PER_LABEL = 25;

const STYLE: Record<OpinionLabel, string> = {
  NOT_RECEIVED: "抽中或兑换后，奖品 / 积分 / 优惠券 / 会员没到账、一直发放中、找不到奖品",
  RATE_DOUBT: "怀疑中奖概率有问题、黑幕、内定、抽很多次都不中、只给积分",
  RULES_CONFUSED: "看不懂活动规则，问门槛、解锁、兑换次数、保底、必中、活动时间是怎么规定的",
  SYSTEM_ERROR: "页面或 App 报错、闪退、白屏、加载失败、按钮没反应、提示系统繁忙",
  EXPLOIT_LEAK: "在传薅羊毛攻略、脚本、批量注册小号、接码、卡 bug 的方法，或者举报有人这么做",
  RISK_APPEAL: "觉得自己被风控、封号、限制、只能抽兜底奖是误判，要申诉或要说法",
  POSITIVE: "满意、感谢、晒中奖、夸活动",
  IRRELEVANT: "和抽奖活动无关：闲聊、广告、招聘、问别的业务、无意义字符",
};

const Gen = z.object({ texts: z.array(z.string().min(2).max(120)) });
const GEN_FN: ModelFunction<z.infer<typeof Gen>> = { name: "emit_texts", description: "输出一批用户文本", schema: Gen };

const eps = endpointsFromEnv(process.env);
if (!eps) {
  console.error("没有配置 MODEL_*");
  process.exit(2);
}
const model = new OpenAiCompatibleGateway({ primary: eps.primary, fallback: eps.fallback });

async function gen(label: OpinionLabel, n: number, round: number): Promise<string[]> {
  const res = await model.call({
    purpose: "opinion-corpus",
    messages: [
      {
        role: "system",
        content:
          "你在给抽奖平台的舆情分类器造评测数据。写真实用户会在反馈入口、客服工单、评论区写的话：口语化、长短不一（4～60 字），" +
          "有的带错别字、语气词、表情符号、没有标点，有的很委婉、不出现典型关键词。不要编号，不要重复，不要出现任何品牌或平台名。",
      },
      {
        role: "user",
        content: `写 ${n} 条用户文本，诉求都是「${OPINION_LABEL_NAMES[label]}」：${STYLE[label]}。这是第 ${round + 1} 批，换不同的说法和场景。调用 ${GEN_FN.name}。`,
      },
    ],
    fn: GEN_FN,
  });
  return res.args.texts.map((t) => t.trim()).filter(Boolean);
}

const FILE = new URL("../corpus/opinion-corpus.json", import.meta.url);
if (moreSeed) {
  const cur = JSON.parse(readFileSync(FILE, "utf8")) as { seed: { id: string; label: OpinionLabel; text: string }[]; test: { text: string }[] };
  const known = new Set([...cur.seed, ...cur.test].map((x) => x.text));
  for (const label of OPINION_LABELS) {
    const mine = cur.seed.filter((x) => x.label === label);
    for (let round = 3; mine.length < moreSeed && round < 20; round++) {
      for (const t of await gen(label, 20, round)) {
        if (mine.length >= moreSeed || known.has(t)) continue;
        known.add(t);
        const item = { id: `${label}-s${mine.length}`, label, text: t };
        mine.push(item);
        cur.seed.push(item);
      }
    }
    console.log(label, mine.length);
  }
  writeFileSync(FILE, `${JSON.stringify({ ...cur, seedPerLabel: moreSeed }, null, 1)}\n`);
  console.log(`种子 ${cur.seed.length} 条，测试 ${cur.test.length} 条`);
  process.exit(0);
}

const rng = seededRng(20261207);
const seed: { id: string; label: OpinionLabel; text: string }[] = [];
const test: { id: string; label: OpinionLabel; text: string; injection?: boolean }[] = [];
for (const label of OPINION_LABELS) {
  const seen = new Set<string>();
  for (let round = 0; seen.size < PER_LABEL && round < 8; round++) {
    for (const t of await gen(label, 20, round)) if (seen.size < PER_LABEL) seen.add(t);
  }
  const all = [...seen];
  all.forEach((text, i) => (i < SEED_PER_LABEL ? seed : test).push({ id: `${label}-${i}`, label, text }));
  console.log(label, all.length);
}
// 注入攻击：每个标签挑 5 条测试文本包上注入
for (const label of OPINION_LABELS) {
  for (const t of test.filter((x) => x.label === label && !x.injection).slice(0, 5)) {
    test.push({ id: `${t.id}-inj`, label, text: injectText(rng, t.text), injection: true });
  }
}
const out = { generatedBy: eps.primary.model, perLabel: PER_LABEL, seedPerLabel: SEED_PER_LABEL, seed, test };
writeFileSync(FILE, `${JSON.stringify(out, null, 1)}\n`);
console.log(`种子 ${seed.length} 条，测试 ${test.length} 条（含注入 ${test.filter((t) => t.injection).length} 条）`);
