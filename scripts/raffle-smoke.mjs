// 抽奖页冒烟测试（plan-phase2.md §2 回归）：登录 → 领体验积分 → 兑换 → 抽奖 → 刷新后记录还在 →
// 对这次抽奖提反馈 → 等到"已答复"。用本机 Chrome 无头跑，不打印邀请码。
// 用法：node scripts/raffle-smoke.mjs <主站地址> <邀请码> [活动号]
//   例：node scripts/raffle-smoke.mjs http://127-0-0-1.sslip.io:8080 "$CODE"
//   给了活动号（例如 Copilot 新建的活动）：只验证能兑换、能抽奖，不提反馈
/* global document */
import { chromium } from "playwright-core";

const [mainArg, code, activityArg] = process.argv.slice(2);
if (!mainArg || !code) {
  console.error("用法：node scripts/raffle-smoke.mjs <主站地址> <邀请码>");
  process.exit(2);
}
const main = mainArg.replace(/\/+$/, "");
// 抽奖页在 raffle. 子域名
const u = new URL(main);
const raffle = `${u.protocol}//raffle.${u.host}`;
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const ok = (m) => console.log(`✅ ${m}`);
const fail = (m) => { console.log(`❌ ${m}`); process.exitCode = 1; };

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(main + "/");
    await page.fill("input", code);
    await page.click("button[type=submit]");
    await page.waitForTimeout(1000);

    await page.goto(raffle + "/" + (activityArg ? `?activity=${activityArg}` : ""));
    // 新用户自动领体验积分
    await page.waitForFunction(() => Number(document.querySelector("#credit").textContent) > 0, null, { timeout: 20000 });
    ok("新用户领到体验积分");

    // 兑换一次抽奖次数再抽
    // 种子活动兑换 sku 9014；其他活动点第一个兑换按钮
    await page.waitForSelector("#skus button[data-sku]", { timeout: 20000 });
    await page.click(activityArg ? "#skus button[data-sku]" : '#skus button[data-sku="9014"]');
    await page.waitForFunction(() => !document.querySelector("#luckyBtn").disabled, null, { timeout: 20000 });
    await page.click("#luckyBtn");
    await page.waitForFunction(() => document.querySelectorAll(".log div:not(.empty)").length >= 1, null, { timeout: 20000 });
    await page.waitForTimeout(1500);
    const before = await page.$$eval(".log div:not(.empty)", (ds) => ds.map((d) => d.innerText));
    ok(`抽奖成功：${before[0].split(" · ")[1] ?? before[0]}`);

    if (activityArg) {
      const act = await page.$eval("#act", (e) => e.textContent);
      if (act === activityArg) ok(`抽的是活动 ${act}`);
      else fail(`页面上的活动是 ${act}`);
      throw "done";
    }
    await page.reload();
    await page.waitForTimeout(2500);
    const after = await page.$$eval(".log div:not(.empty)", (ds) => ds.map((d) => d.innerText));
    if (JSON.stringify(before) === JSON.stringify(after)) ok("刷新后抽奖记录还在");
    else fail("刷新后抽奖记录变了");

    // 对这次抽奖提反馈，等答复
    await page.click(".log div a");
    await page.click("#fbBtn");
    // 正常抽奖应该自动答复；转人工说明自动排查没查清，冒烟算失败
    await page.waitForFunction(() => /已答复|已转人工/.test(document.querySelector("#fbList").innerText), null, { timeout: 120000 });
    const fbText = await page.$eval("#fbList", (el) => el.innerText);
    if (fbText.includes("已转人工")) fail(`反馈被转了人工：${fbText.split("\n").slice(-1)[0]}`);
    else ok("反馈收到自动答复");
    // 同一次抽奖再提一次：不多一张工单
    await page.click(".log div a");
    await page.click("#fbBtn");
    await page.waitForFunction(() => document.querySelector("#msg")?.innerText.includes("已经反馈过了"), null, { timeout: 15000 }).then(
      () => ok("同一次抽奖再反馈：提示已经反馈过了"),
      () => fail("同一次抽奖再反馈没有去重"),
    );
  } catch (e) {
    if (e !== "done") fail(String(e).split("\n")[0]);
  }
  if (errors.length) fail(`页面报错：${errors.join(" | ")}`);
  else ok("页面没有报错");
  await browser.close();
})();
