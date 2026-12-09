import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import "../tests/_helpers/env.mjs";
import { startServer } from "../src/api/server.js";
import { chromium } from "playwright";

const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
const output = process.env.AF_SMOKE_OUT;
const id = "task-" + "a".repeat(32);
const title = "复核项目交接材料";
let browser;
try {
  if (output) await fs.mkdir(output, { recursive: true });
  for (const [room, name, status, preset] of [[id,title,"ready","review"],["task-"+"b".repeat(32),"整理试用说明","accepted","document"],["task-"+"c".repeat(32),"准备上线检查清单","running","collaborate"]]) {
    await server.app.rooms.create({ workbench_id: room, title: name, owner_id: "boss", members: ["boss","reviewer"], project_id: "default-workspace", settings: { workbench: { state: status, preset } } });
  }
  await server.app.events.publish({ topic: "room." + id + ".task_assigned", thread_id: "room:" + id, payload: { assigned_by: "boss", member: "reviewer", task: "核对版本与交付清单" } });
  await server.app.events.publish({ topic: "room." + id + ".task_assigned", thread_id: "room:" + id, payload: { member: "reviewer", task: "历史分派未附发起人" } });
  browser = await chromium.launch({ channel: "msedge", headless: true });
  for (const [width,height,theme] of [[1440,900,"light"],[1440,900,"dark"],[760,850,"light"],[390,844,"light"],[320,740,"dark"]]) {
    const page = await browser.newPage({ viewport: { width,height }, reducedMotion: width === 320 ? "reduce" : "no-preference", hasTouch: width <= 390 });
    page.setDefaultTimeout(8000); const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(server.url);
    const home = page.locator(".task-home");
    const queue = home.getByRole("heading", { name: "任务队列" });
    await queue.waitFor();
    if (theme === "dark") await page.locator("#btn-theme-toggle").click();
    await page.evaluate(() => document.fonts.ready);
    const shot = async name => { if (output) await page.screenshot({ path: path.join(output, theme+"-"+width+"-"+name+".png") }); };
    await shot("workspace");
    assert.ok(await home.evaluate(el => el.scrollWidth <= el.clientWidth+1));
    if (width <= 780) await page.locator("#btn-mobile-menu").click();
    else if (await page.locator("#sidebar").evaluate(el => el.classList.contains("is-rail"))) await page.locator("#btn-toggle-sidebar").click();
    const sidebar = page.locator("#sidebar");
    await sidebar.locator("[data-sidebar-task]").filter({ hasText: title }).waitFor();
    await page.locator("#chief-card").click();
    await page.waitForFunction(() => document.querySelector(".chief-card").classList.contains("is-active"));
    if (width <= 780) await page.locator("#btn-mobile-menu").click();
    await page.locator("#btn-workspace").click();
    await queue.waitFor();
    const launcher = home.locator("[data-action=compose]");
    await launcher.click();
    const composer = page.getByRole("dialog", { name:"发起任务" });
    const prompt = composer.getByRole("textbox", { name:"任务描述" });
    await prompt.waitFor();
    assert.equal(await composer.evaluate(el => el.matches(":modal")), width < 900);
    await prompt.fill("我写的草稿");
    const template = composer.getByText("使用任务模板",{exact:true});
    await template.click();
    await composer.locator("[data-starter='0']").click();
    const filled = await prompt.inputValue();
    assert.match(filled,/^我写的草稿\n\n/);
    await template.click();
    await composer.locator("[data-starter='0']").click();
    assert.equal(await prompt.inputValue(),filled);
    assert.match(await page.locator("#task-template-feedback").textContent(),/已在草稿中/);
    if (width === 1440 && theme === "light") {
      await composer.locator("#task-picker").setInputFiles({name:"交接.txt",mimeType:"text/plain",buffer:Buffer.from("待复核的材料")});
      await composer.getByText("交接.txt",{exact:true}).waitFor();
      let locked;
      const check = new Promise(resolve => { locked = resolve; });
      await page.route("**/api/workbench/tasks",async route => {
        await check;
        await route.fulfill({status:503,json:{error:"试用：提交暂不可用"}});
      });
      try {
        await prompt.press("Control+Enter");
        await composer.getByRole("button",{name:"正在提交"}).waitFor();
      } finally { locked(); }
      await composer.getByRole("alert").filter({hasText:"提交暂不可用"}).waitFor();
      assert.equal(await prompt.inputValue(),filled);
      assert.ok(await composer.getByText("交接.txt",{exact:true}).isVisible());
    }
    await shot("composer");
    await page.keyboard.press("Escape");
    await composer.waitFor({state:"hidden"});
    await launcher.click();
    assert.equal(await prompt.inputValue(),filled);
    await page.keyboard.press("Escape");
    await home.locator("[data-filter=review]").click();
    assert.equal(await home.locator("[data-filter=review]").getAttribute("aria-pressed"),"true");
    await home.locator("[data-task]").filter({hasText:title}).click();
    await page.getByRole("heading",{name:title,exact:true}).waitFor();
    const details = page.locator(".task-panel-toggle");
    if (width <= 1090) await details.click();
    const panel = page.locator("#task-detail-panel");
    const known = panel.locator(".task-steps li").filter({hasText:"核对版本与交付清单"});
    const legacy = panel.locator(".task-steps li").filter({hasText:"历史分派未附发起人"});
    await known.waitFor();
    assert.match(await known.textContent(), /老板.*分派给.*审查员/s);
    assert.equal(await legacy.locator(".handoff-connector").count(),0);
    assert.match(await legacy.textContent(), /未记录发起人/);
    if (width === 1440 && theme === "light") {
      await server.app.events.publish({ topic: "room." + id + ".task_assigned", thread_id: "room:" + id, payload: { assigned_by: "boss", member: "reviewer", task: "核对试用包摘要" } });
      await panel.locator(".task-steps li").filter({hasText:"核对试用包摘要"}).waitFor();
    }
    await panel.evaluate(el => Promise.allSettled(el.getAnimations({subtree:true}).map(x=>x.finished)));
    await shot("detail");
    await panel.locator("[data-task-tab=files]").click();
    assert.equal(await panel.locator("[data-task-tab=files]").getAttribute("aria-pressed"),"true");
    if (width <= 1090) {
      await page.keyboard.press("Escape");
      assert.equal(await details.getAttribute("aria-expanded"),"false");
      assert.equal(await details.evaluate(el => el === document.activeElement),true);
    }
    assert.deepEqual(errors,[]);
    await page.close();
    console.log("PASS", width, height, theme);
  }
} finally { await browser?.close(); await server.close(); }
