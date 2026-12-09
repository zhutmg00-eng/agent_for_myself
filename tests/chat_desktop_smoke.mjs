import { TEST_DATA_ROOT, TEST_TEMP_DIR } from "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { _electron } from "playwright";
import { DIRS, electronDist } from "../src/config.js";
import { buildIsolatedChildEnvFromDirs } from "../src/cdrive_guard.js";

// Native dialog results are supplied to keep test runs off the user desktop.
test("packaged Electron: folder picker wiring, binding and per-turn chat controls", {timeout:90000}, async () => {
  const chosen = fs.mkdtempSync(path.join(TEST_TEMP_DIR,"任务资料-"));
  fs.writeFileSync(path.join(chosen,"readme.txt"),"keep this file");
  const main = path.resolve("dist/AgentFusion-win64/resources/app/desktop/main.cjs");
  const stub = path.join(TEST_TEMP_DIR,"test-window.cjs");
  fs.writeFileSync(stub, `
    const {app,dialog}=require("electron");
    app.on("browser-window-created",(_,w)=>{w.show=()=>{};w.focus=()=>{}});
    let calls=0;
    dialog.showOpenDialog=async(win,opts)=>{
      if(!opts.properties.includes("openDirectory"))throw Error("wrong picker");
      if(++calls===1) return {canceled:true,filePaths:[]};
      return {canceled:false,filePaths:[${JSON.stringify(chosen)}]};
    };
    require(${JSON.stringify(main)});
  `);
  const electron = await _electron.launch({ executablePath:path.join(electronDist(),"electron.exe"), args:[stub],
    env:{...buildIsolatedChildEnvFromDirs(DIRS,{stripElectronRunAsNode:true}),FUSION_DATA_ROOT:TEST_DATA_ROOT,
      FUSION_SINGLE_INSTANCE:"0",FUSION_PORT:"19794"} });
  try {
    const page = await electron.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:/,{timeout:45000});
    page.setDefaultTimeout(11000);
    await page.locator("#btn-manage-projects").click();
    const modal = page.getByRole("dialog",{name:"项目工作目录"});
    const select = modal.getByRole("button",{name:"选择文件夹…"});
    assert.ok(await select.isVisible());
    await select.click();
    await select.evaluate(el => { if (el.disabled) return new Promise(resolve => new MutationObserver((_,o)=>{if(!el.disabled){o.disconnect();resolve()}}).observe(el,{attributes:true})); });
    assert.equal(await modal.locator("#proj-path").inputValue(),"");
    await select.click();
    await page.waitForFunction(dir => document.querySelector("#proj-path")?.value===dir,chosen);
    await modal.locator("#proj-submit").click();
    await modal.waitFor({state:"hidden"});
    const reloadProject = () => page.evaluate(async () => (await fetch("/api/projects")).json());
    let state = await reloadProject();
    assert.equal(state.projects.find(p=>p.id===state.active_project_id).root_path,chosen);
    await page.reload();
    await page.locator(".task-home").waitFor();
    state = await reloadProject();
    assert.equal(state.projects.find(p=>p.id===state.active_project_id).root_path,chosen);
    assert.equal(fs.readFileSync(path.join(chosen,"readme.txt"),"utf8"),"keep this file");

    const seen=[];
    const intercept = async (pattern) => page.route(pattern,route=>{
      const body=route.request().postDataJSON();seen.push(body.thinking_level);
      return route.fulfill({status:503,json:{error:"测试：不接入模型"}});
    });
    await intercept("**/api/task");
    await intercept("**/api/dm/*/say");
    await intercept("**/api/rooms/*/say");
    const send = async (input,level) => {
      const box=page.locator(input);
      await box.fill("测试草稿");
      const effort = page.locator(".chat-effort .route-trigger");
      await effort.click();
      const menu = page.getByRole("listbox",{name:"思考强度"});
      await menu.waitFor();
      await menu.locator(`[data-level="${level}"]`).click();
      assert.equal(await effort.getAttribute("aria-expanded"),"false");
      assert.equal(await effort.evaluate(el=>el===document.activeElement),true);
      await box.press("Enter");
      await page.waitForFunction(sel => document.querySelector(sel)?.value === "测试草稿",input);
    };
    await page.locator("#chief-card").click();
    await send("#c-input","high");
    await page.locator("#btn-workspace").click();
    await page.locator("[data-workspace-bot=reviewer]").click();
    const verifyPanel = async (panel) => {
      const bounds = await panel.boundingBox();
      const viewport = await page.evaluate(() => ({width: innerWidth, height: innerHeight}));
      assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 &&
        bounds.x+bounds.width <= viewport.width+1 && bounds.y+bounds.height <= viewport.height+1);
      assert.equal(await panel.evaluate(el=>el.matches(":popover-open")),true);
    };
    const projectChoice=page.locator("#dm-project-select");
    assert.equal(await projectChoice.evaluate(el=>getComputedStyle(el,"::picker(select)").appearance),"base-select");
    await projectChoice.click();
    await page.waitForFunction(()=>document.querySelector("#dm-project-select").matches(":open"));
    await page.keyboard.press("Escape");
    await page.waitForFunction(()=>!document.querySelector("#dm-project-select").matches(":open"));
    await page.setViewportSize({width:1234,height:850});
    const effort = page.locator(".chat-effort .route-trigger");
    const model = page.locator("#dm-model .route-trigger");
    await effort.focus();
    await page.keyboard.press("ArrowDown");
    const effortPanel=page.locator(".effort-panel");
    await verifyPanel(effortPanel);
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    assert.match(await effort.getAttribute("aria-label"),/最高/);
    await model.click();
    const modelPanel=page.locator("#dm-model-panel");
    await verifyPanel(modelPanel);
    await modelPanel.getByRole("option",{name:/跟随全局模型/}).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await model.evaluate(el=>el===document.activeElement),true);
    await page.setViewportSize({width:390,height:680});
    await page.locator("#btn-theme-toggle").click();
    await model.click();
    await verifyPanel(modelPanel);
    await effort.click();
    await modelPanel.waitFor({state:"hidden"});
    await verifyPanel(effortPanel);
    await page.locator("#titlebar").click({position:{x:7,y:18}});
    await effortPanel.waitFor({state:"hidden"});
    await page.setViewportSize({width:1234,height:850});
    await send("#dm-input","max");
    const room = await page.evaluate(async () => (await fetch("/api/rooms",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({title:"对话试用",owner_id:"boss",members:["boss","reviewer"]})})).json());
    assert.ok(room.room_id,JSON.stringify(room));
    await page.evaluate(async id => (await import("/static/js/store.js")).openRoom(id),room.room_id);
    await send("#g-input","low");
    assert.deepEqual(seen,["high","max","low"]);
  } finally {await electron.close();}
});
