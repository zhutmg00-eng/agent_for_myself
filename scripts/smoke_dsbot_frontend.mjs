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
    await shot("detail");
    assert.deepEqual(errors,[]);
    await page.close();
    console.log("PASS", width, height, theme);
  }
} finally { await browser?.close(); await server.close(); }
