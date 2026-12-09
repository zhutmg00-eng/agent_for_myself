import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import "../tests/_helpers/env.mjs";
import {startServer} from "../src/api/server.js";
import {chromium} from "playwright";

const server=await startServer({host:"127.0.0.1",port:0,skipGateway:true});
const out=process.env.AF_SMOKE_OUT;
const browser=await chromium.launch({channel:"msedge",headless:true});
try {
  if(out)await fs.mkdir(out,{recursive:true});
  for(const [width,height,theme,motion] of [[1234,850,"light","no-preference"],[760,680,"dark","no-preference"],[390,680,"dark","reduce"]]){
    const page=await browser.newPage({viewport:{width,height},reducedMotion:motion});
    page.setDefaultTimeout(7500);
    const errors=[];page.on("pageerror",err=>errors.push(err.message));
    await page.goto(server.url);
    if(theme==="dark") await page.locator("#btn-theme-toggle").click();
    await page.locator("[data-workspace-bot=reviewer]").click();
    const effort=page.locator(".chat-effort .route-trigger");
    const model=page.locator("#dm-model .route-trigger");
    const head=await page.locator(".dm-head").boundingBox();
    if(width<=640) assert.ok(head.height<120,"member identity must not wrap into a vertical column");
    const modelPanel=page.locator("#dm-model-panel");
    const effortPanel=page.locator(".effort-panel");
    for(const [control,panel,label] of [[model,modelPanel,"model"],[effort,effortPanel,"effort"]]){
      await control.click();
      await panel.waitFor();
      const bounds=await panel.boundingBox();
      assert.ok(bounds.x>=0 && bounds.y>=0 && bounds.x+bounds.width<=width+1 && bounds.y+bounds.height<=height+1);
      if(out)await page.screenshot({path:path.join(out,theme+"-"+width+"-"+label+".png"),animations:"disabled"});
    }
    await modelPanel.waitFor({state:"hidden"});
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    assert.match(await effort.getAttribute("aria-label"),/最高/);
    await effort.focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.getByRole("option",{name:"最高"}).getAttribute("aria-selected"),"true");
    await page.keyboard.press("Escape");
    assert.ok(await effort.evaluate(el=>el===document.activeElement));
    await model.click();
    await modelPanel.getByRole("combobox").fill("找不到的型号");
    await modelPanel.getByText(/没有匹配的模型/).waitFor();
    await page.locator("#titlebar").click({position:{x:7,y:18}});
    await modelPanel.waitFor({state:"hidden"});
    if(width===1234) {
      await model.click();
      const specific = modelPanel.locator(".route-option").filter({hasText:"auto/deepseek-v4.1-flash"});
      await specific.click();
      await page.waitForFunction(async()=>{
        const {state}=await import("/static/js/store.js");
        return state.botsById.reviewer.model_override==="auto/deepseek-v4.1-flash";
      });
      await model.click();
      const inheritance = modelPanel.getByRole("option",{name:/跟随全局模型/});
      assert.equal(await inheritance.getAttribute("aria-selected"),"false");
      await inheritance.click();
      await page.waitForFunction(async()=>{
        const {state}=await import("/static/js/store.js");
        return !state.botsById.reviewer.model_override;
      });
    }
    assert.deepEqual(errors,[]);
    await page.close();
    console.log("PASS",width,height,theme,motion);
  }
}finally{await browser.close();await server.close();}
