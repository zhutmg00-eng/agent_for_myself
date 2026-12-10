
import assert from "node:assert/strict";
import "../tests/_helpers/env.mjs";
import {startServer} from "../src/api/server.js";
import {chromium} from "playwright";

const server=await startServer({host:"127.0.0.1",port:0,skipGateway:true});
const browser=await chromium.launch({channel:"msedge",headless:true});
try {
  const scope={roomId:"isolated-fixture",botId:"boss"};
  const a=server.app.approval;
  a.setMode("yolo");
  const input={query:"hwnd:424242"};
  const desktop=a.request({tool:"computer_focus_window",input,ctx:scope,reason:"前台切换，仅允许这一次"});
  const regular=a.request({tool:"browser_open",input:{url:"http://127.0.0.1:1/"},ctx:scope,reason:"普通浏览审批对照"});
  for(const [width,height,dark] of [[1440,900,false],[390,740,true]]) {
    const page=await browser.newPage({viewport:{width,height},reducedMotion:"reduce"});
    const failures=[];
    page.on("pageerror",err=>failures.push(err.message));
    try {
      await page.goto(server.url);
      if(dark) await page.locator("#btn-theme-toggle").click();
      if(width<781) await page.locator("#btn-mobile-menu").click();
      await page.locator("#btn-settings").click();
      await page.locator('.settings-nav [data-tab="approvals"]').click();
      const one=page.locator('[data-appr-id="'+desktop.id+'"]');
      const normal=page.locator('[data-appr-id="'+regular.id+'"]');
      await one.waitFor();
      assert.equal(await one.locator("[data-scope]").count(),1);
      assert.equal(await one.locator("[data-scope]").first().getAttribute("data-scope"),"once");
      assert.equal(await normal.locator("[data-scope]").count(),3);
      assert.ok(await one.getByRole("button",{name:"仅允许这一步"}).isVisible());
      if(dark) {
        const reply=page.waitForResponse(r=>r.url().includes("/api/approvals/"+desktop.id)&&r.request().method()==="POST");
        await one.getByRole("button",{name:"仅允许这一步"}).click();
        const res=await reply;
        assert.ok(res.ok(),await res.text());
        await one.waitFor({state:"hidden"});
        assert.equal(a.evaluate({tool:"computer_focus_window",input,ctx:scope}).decision,"ask");
      }
      assert.deepEqual(failures,[]);
    }finally{await page.close();}
  }
  console.log("PASS: headless Edge, real approval UI/API at 1440 and 390 px; no desktop action executed; no replay auto-granted.");
} finally {
  await browser.close();
  await server.close();
}
