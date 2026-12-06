// 生成静态备用页（服务器停机省钱时，域名指过去）：以 deploy/raffle/about.html 为底稿，
// 顶部加"演示环境未开启"的提示和真实运行截图，去掉依赖线上站点的链接。
// 用法：node scripts/build-fallback.mjs [截图目录，默认 deploy/fallback-shots] [输出目录，默认 dist/fallback]
// 截图目录里需要：1-raffle.png 2-feedback.png 3-report.png（由本机演示环境截取）
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [shots = "deploy/fallback-shots", out = "dist/fallback"] = process.argv.slice(2);
if (!existsSync(shots)) {
  console.error("用法：node scripts/build-fallback.mjs <截图目录> [输出目录]");
  process.exit(1);
}
const SHOTS = [
  ["1-raffle.png", "用户端：转盘和九宫格调同一个抽奖接口，结果由底座决定，动画停在返回的奖品上"],
  ["2-feedback.png", "用户在抽奖记录上点「对结果有疑问」提交反馈，约 10 秒后收到答复（不暴露内部原因）"],
  ["3-report.png", "客服在排查台看到 Agent 的报告：结论、引用的证据、处置建议；补发要人工审批"],
];
for (const [f] of SHOTS) if (!existsSync(join(shots, f))) throw new Error(`缺截图 ${f}`);

let html = readFileSync("deploy/raffle/about.html", "utf8");
const must = (from, to) => {
  if (!html.includes(from)) throw new Error(`底稿里找不到：${from.slice(0, 60)}`);
  html = html.replace(from, to);
};

// 顶栏：备用页没有抽奖页和排查台可回
must(/<nav>[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "<nav>", "<nav><a href=\"#shots\">运行截图</a></nav>");
must("<title>抽奖平台 · 项目说明</title>", "<title>抽奖平台 + 排查 Agent · 项目说明</title>");
// 停机提示和截图放在目录之前
must(
  '<main>\n  <div class="toc">',
  `<main>
  <div class="note"><b>在线演示环境当前未开启</b>（单台云服务器按需开机，节省费用）。下面是真实运行截图和项目说明；需要在线演示可以联系我开机。</div>
  <section id="shots">
    <h2>运行截图</h2>
${SHOTS.map(([f, cap]) => `    <figure${f.startsWith("3-") ? ' class="narrow"' : ""}><img src="${f}" alt="${cap}" loading="lazy"><figcaption>${cap}</figcaption></figure>`).join("\n")}
  </section>
  <div class="toc">`,
);
must(
  "</style>",
  `  figure { margin:14px 0 22px; }
  figure img { width:100%; border:1px solid var(--line); border-radius:10px; display:block; }
  /* 报告截图是窄长条，铺满会太大 */
  figure.narrow img { width:auto; max-width:min(100%, 520px); }
  figcaption { color:var(--muted); font-size:13px; margin-top:6px; }
</style>`,
);
// 指向线上站点的链接改成纯文字
html = html.replace(/<a id="agentLink\d?" href="\/">([^<]*)<\/a>/g, "$1").replace(/<a href="\/">([^<]*)<\/a>/g, "$1");
html = html.replace(/<script>[\s\S]*?<\/script>\n/, "");
if (/href="\/"|agentLink/.test(html)) throw new Error("还有指向线上站点的链接没处理");

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "index.html"), html);
for (const [f] of SHOTS) copyFileSync(join(shots, f), join(out, f));
console.log(`备用页已生成：${out}/index.html（${SHOTS.length} 张截图）`);
