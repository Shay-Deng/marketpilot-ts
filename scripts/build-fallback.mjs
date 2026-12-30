// 生成静态备用页（服务器停机省钱时，域名指过去）：以 deploy/raffle/about.html 为底稿，
// 顶部加排查回放的入口和真实运行截图，去掉依赖线上站点的链接。
// 先构建回放页：pnpm --filter @marketpilot/web build:replay（产物在 dist/replay）
// 用法：node scripts/build-fallback.mjs [截图目录，默认 deploy/fallback-shots] [输出目录，默认 dist/fallback]
// 演示视频（可选）：截图目录里放 demo.mp4、demo.jpg（封面）、demo.json（章节 [{t,title}]），有就放在页面最上面
// 截图目录里需要：1-raffle.png 2-feedback.png 3-report.png（由本机演示环境截取）
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [shots = "deploy/fallback-shots", out = "dist/fallback"] = process.argv.slice(2);
if (!existsSync(shots)) {
  console.error("用法：node scripts/build-fallback.mjs <截图目录> [输出目录]");
  process.exit(1);
}
const REPLAY = "dist/replay";
if (!existsSync(join(REPLAY, "replay.html"))) throw new Error("缺回放页：先跑 pnpm --filter @marketpilot/web build:replay");
const SHOTS = [
  ["1-raffle.png", "用户端：转盘和九宫格调同一个抽奖接口，结果由底座决定，动画停在返回的奖品上"],
  ["2-feedback.png", "用户在抽奖记录上点「对结果有疑问」提交反馈，约 10 秒后收到答复（不暴露内部原因）"],
  ["3-report.png", "客服在排查台看到 Agent 的报告：结论、引用的证据、处置建议；补发要人工审批"],
];
for (const [f] of SHOTS) if (!existsSync(join(shots, f))) throw new Error(`缺截图 ${f}`);

const hasVideo = existsSync(join(shots, "demo.mp4"));
const chapters = hasVideo ? JSON.parse(readFileSync(join(shots, "demo.json"), "utf8")) : [];
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

let html = readFileSync("deploy/raffle/about.html", "utf8");
const must = (from, to) => {
  if (!html.includes(from)) throw new Error(`底稿里找不到：${from.slice(0, 60)}`);
  html = html.replace(from, to);
};

// 顶栏：备用页没有抽奖页和排查台可回
must(/<nav>[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "<nav>", "<nav>" + (hasVideo ? '<a href="#video">演示视频</a>' : "") + "<a href=\"replay.html\">排查回放 →</a><a href=\"#shots\">运行截图</a></nav>");
must("<title>抽奖平台 · 项目说明</title>", "<title>抽奖平台 + 排查 Agent · 项目说明</title>");
// 截图放在目录之前
must(
  '<main>\n  <div class="toc">',
  `<main>${hasVideo ? `
  <section id="video">
    <h2>功能演示视频</h2>
    <p>${mmss(chapters.at(-1).end)}，带字幕、没有声音。录自真实运行的系统，用户和故障都是模拟的，等待的时间剪掉了。点章节可以跳着看。</p>
    <video id="demo" controls playsinline preload="metadata" poster="demo.jpg" src="demo.mp4"></video>
    <div class="chapters">${chapters.map((c) => `<button type="button" data-t="${c.t}"><b>${mmss(c.t)}</b> ${c.title}</button>`).join("")}</div>
  </section>` : ""}
  <section id="replay">
    <h2>看一次真实排查</h2>
    <p>服务器按需开启，平时看到的是这个静态页，不用邀请码。下面是在真实底座上录下来的 3 次排查，点进去按当时的节奏播放：查 8 个阶段、定位断点、模型补证、出报告，每条证据都能点开看原始记录。完整系统可以在面试时现场演示。</p>
    <p><a class="cta" href="replay.html">打开排查回放 →</a></p>
  </section>
  <section id="shots">
    <h2>运行截图</h2>
${SHOTS.map(([f, cap]) => `    <figure${f.startsWith("3-") ? ' class="narrow"' : ""}><img src="${f}" alt="${cap}" loading="lazy"><figcaption>${cap}</figcaption></figure>`).join("\n")}
  </section>
  <div class="toc">`,
);
must(
  "</style>",
  `  a.cta { display:inline-block; padding:10px 18px; border-radius:10px; background:#2f5fe0; color:#fff; font-weight:600; text-decoration:none; }
  #video video { width:100%; aspect-ratio:16/9; border:1px solid var(--line); border-radius:10px; display:block; background:#000; }
  .chapters { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
  .chapters button { font:inherit; font-size:13px; padding:5px 11px; border-radius:8px; border:1px solid var(--line); background:transparent; color:inherit; cursor:pointer; }
  .chapters button:hover { border-color:#2f5fe0; }
  .chapters b { color:var(--muted); font-weight:500; margin-right:3px; }
  figure { margin:14px 0 22px; }
  figure img { width:100%; border:1px solid var(--line); border-radius:10px; display:block; }
  /* 报告截图是窄长条，铺满会太大 */
  figure.narrow img { width:auto; max-width:min(100%, 520px); }
  figcaption { color:var(--muted); font-size:13px; margin-top:6px; }
</style>`,
);
// 「一分钟体验」指向回放；「怎么体验」讲的是开机时的操作，加一句前提
must(/<div><b>一分钟体验<\/b>.*<\/div>/.exec(html)?.[0] ?? "<div><b>一分钟体验</b>", '<div><b>一分钟体验</b>打开<a href="replay.html">排查回放</a>，选一张工单点「开始排查」，约 10 秒看完一次真实排查，还能点开证据、批准补发。</div>');
must("<h2>怎么体验</h2>", "<h2>怎么体验（完整系统开启时）</h2>");
// 指向线上站点的链接改成纯文字
html = html.replace(/<a id="agentLink\d?" href="\/">([^<]*)<\/a>/g, "$1").replace(/<a href="\/">([^<]*)<\/a>/g, "$1");
html = html.replace(/<script>[\s\S]*?<\/script>\n/, "");
html = html.replace(/^.*a#agentLink \{.*\n/m, "");
if (/href="\/"|agentLink/.test(html)) throw new Error("还有指向线上站点的链接没处理");

// 章节跳转（底稿自己的脚本上面已经去掉）
if (hasVideo) must("</body>", `<script>
const v = document.getElementById("demo");
document.querySelectorAll(".chapters button").forEach((b) => b.addEventListener("click", () => { v.currentTime = Number(b.dataset.t); void v.play(); }));
</script>
</body>`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "img"), { recursive: true });
cpSync(REPLAY, out, { recursive: true });
// 正文里的架构图：取已提交的版本，不把没定稿的改动发到公开仓库
for (const f of new Set([...html.matchAll(/src="(img\/[^"]+)"/g)].map((m) => m[1])))
  writeFileSync(join(out, f), execFileSync("git", ["show", `HEAD:deploy/raffle/${f}`], { maxBuffer: 1 << 26 }));
writeFileSync(join(out, "index.html"), html);
for (const [f] of SHOTS) copyFileSync(join(shots, f), join(out, f));
if (hasVideo) for (const f of ["demo.mp4", "demo.jpg"]) copyFileSync(join(shots, f), join(out, f));
console.log(`备用页已生成：${out}/index.html（${SHOTS.length} 张截图 + 排查回放${hasVideo ? " + 演示视频" : ""}）`);
