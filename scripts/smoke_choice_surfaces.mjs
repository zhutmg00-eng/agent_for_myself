import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import "../tests/_helpers/env.mjs";
import { TEST_DATA_ROOT } from "../tests/_helpers/env.mjs";
import {startServer} from "../src/api/server.js";
import {chromium} from "playwright";

const out=process.env.AF_SMOKE_OUT;
const server=await startServer({host:"127.0.0.1",port:0,skipGateway:true});
const browser=await chromium.launch({channel:"msedge",headless:true});
try {
  const projectRoot=path.join(TEST_DATA_ROOT,"choice-fixture");
  await fs.mkdir(projectRoot,{recursive:true});
  const room=await server.app.rooms.create({title:"选项验收群聊",owner_id:"boss",members:["boss","reviewer"]});
  const response=await fetch(server.url+"/api/projects",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({name:"另一份项目",root_path:projectRoot})});
  assert.ok(response.ok, await response.clone().text());
  if(out) await fs.mkdir(out,{recursive:true});
  for(const [width,height,theme,motion] of [[1440,900,"light","no-preference"],[920,730,"dark","no-preference"],[390,720,"dark","reduce"]]){
    const page=await browser.newPage({viewport:{width,height},reducedMotion:motion,hasTouch:width<600});
    page.setDefaultTimeout(7500);
    const errors=[];page.on("pageerror",e=>errors.push(e.message));
    await page.goto(server.url);
    await page.locator(".task-home").waitFor();
    if(theme==="dark")await page.locator("#btn-theme-toggle").click();
    const names=[];
    const visible=()=>page.locator('select:not([multiple]):not([size]):visible');
    const audit=async(selector,name) => {
      const el=page.locator(selector).first();
      await el.waitFor();
      const info=await el.evaluate(e=>{
        const a=getComputedStyle(e),m=getComputedStyle(e,"::picker(select)"),opt=e.options[e.selectedIndex]||e.options[0];
        return {appearance:a.appearance,picker:m.appearance,radius:m.borderTopLeftRadius,color:m.backgroundColor,
          selected:opt?.matches(":checked")??false,label:e.labels?.length||e.getAttribute("aria-label")};
      });
      assert.equal(info.appearance,"base-select",name);
      assert.equal(info.picker,"base-select",name);
      assert.equal(info.radius,"16px",name);
      assert.notEqual(info.color,"rgba(0, 0, 0, 0)",name);
      assert.ok(info.label,"unlabelled "+name);
      const old=await el.inputValue();
      await el.click();
      await page.waitForFunction(sel=>document.querySelector(sel)?.matches(":open"),selector);
      const selected=el.locator("option:checked");
      assert.ok(await selected.isVisible(),name+" selected row visible");
      const row=await selected.boundingBox();
      assert.ok(row.x>=0 && row.x+row.width<=width+1 && row.y>=0 && row.y+row.height<=height+1,name+" stays in window: "+JSON.stringify(row));
      if(out)await page.screenshot({path:path.join(out,theme+"-"+width+"-"+name+".png"),animations:"disabled"});
      await page.keyboard.press("Escape");
      await page.waitForFunction(sel=>document.querySelector(sel) && !document.querySelector(sel).matches(":open"),selector);
      assert.equal(await el.inputValue(),old);
      names.push(name);
      return el;
    };
    const mobile=width<=780;
    if(mobile)await page.locator("#btn-mobile-menu").click();
    await page.getByText("协作群聊",{exact:true}).click();
    await page.locator("#btn-new-room").click();
    const newRoom=await audit("#ng-project","new-room-project");
    await page.keyboard.press("Escape");
    await newRoom.waitFor({state:"hidden"});
    if(mobile && !await page.locator("#sidebar").isVisible())await page.locator("#btn-mobile-menu").click();
    await page.locator("#btn-settings").click();
    await audit("#set-provider","provider");
    await audit("#set-model","default-model");
    assert.equal(await visible().count(),2);
    await page.locator(".settings-nav [data-tab=bots]").click();
    await audit("#b-model","member-settings-model");
    await audit("#b-thinking","member-settings-effort");
    assert.equal(await visible().count(),2);
    await page.locator("[data-settings-close]").click();
    await page.locator("[data-workspace-bot=reviewer]").click();
    const dm=await audit("#dm-project-select","dm-project");
    const target=dm.locator('option').filter({hasText:/^另一份项目$/});
    await dm.click();
    await target.click();
    await page.waitForFunction(async()=>Boolean((await import("/static/js/store.js")).state.dmProjects.reviewer));
    await page.locator("[data-dm-mode=profile]").click();
    await audit("#bot-model-select","member-profile-model");
    await page.evaluate(async id=>{
      const store=await import("/static/js/store.js");
      await store.openRoom(id);
      store.state.inspector={type:"group",id,tab:"members"};
      document.dispatchEvent(new CustomEvent("ah:inspector",{detail:store.state.inspector}));
    },room.room_id);
    await audit("[data-room-project]","group-project");
    await audit('[data-member-model="reviewer"]',"group-member-model");
    await page.locator("[data-insp-close]").click();
    const quick=page.locator("#g-plus");
    await quick.click();
    assert.equal(await quick.getAttribute("aria-expanded"),"true");
    await page.keyboard.press("End");
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.menu),"settings");
    await page.keyboard.press("Escape");
    assert.equal(await quick.getAttribute("aria-expanded"),"false");
    assert.ok(await quick.evaluate(el=>el===document.activeElement));
    assert.equal(names.length,9);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log("PASS",width,height,theme,names.join(","));
  }
}finally{await browser.close();await server.close();}
