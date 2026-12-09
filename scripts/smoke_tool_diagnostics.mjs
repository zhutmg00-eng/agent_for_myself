import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const output = process.env.AF_SMOKE_OUT ? path.resolve(process.env.AF_SMOKE_OUT) : null;
const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
await import("../tests/_helpers/env.mjs");
const { startServer } = await import("../src/api/server.js");
const { chromium } = await import("playwright");
if (output) await fs.mkdir(output,{recursive:true});

const server=await startServer({host:"127.0.0.1",port:0,skipGateway:true});
let browser;
try {
  const id="task-"+"7".repeat(32);
  await server.app.rooms.create({
    workbench_id:id,title:"Tool diagnostics fixture",owner_id:"boss",members:["boss","reviewer"],
    settings:{workbench:{state:"ready",preset:"research"}},
  });
  const room=server.app.rooms.get(id);
  room.settings.workbench={state:"ready",preset:"research"};
  server.app.store.upsertRoom(room.snapshot());
  const emit=(kind,payload)=>server.app.events.publish({topic:"worker.reviewer."+kind,sender:"reviewer",thread_id:"room:"+id,payload});
  const call={tool_call_id:"a",turn:7,tool:"room_file_read",args:"NEVER_SHOW_THIS"};
  await emit("tool_invoked",call);
  await emit("tool_result",{...call,ok:false,ms:17});
  browser=await chromium.launch({headless:true,channel:"msedge"});
  for(const width of [1440,900,420]) {
    const page=await browser.newPage({viewport:{width,height:900}});
    await page.goto(server.url+"/#"+id);
    const runtime=page.locator('[data-task-tab="runtime"]');
    await runtime.waitFor({state:"attached",timeout:12000});
    if(!await runtime.isVisible()) await page.locator('button[data-task-action="details"]').filter({visible:true}).first().click();
    await runtime.click();
    const details=page.locator(".task-tool-issues");
    await details.locator("summary").click();
    const rows=details.locator("li");
    await rows.first().waitFor();
    assert.equal(await rows.count(),1);
    assert.match(await rows.first().textContent(),/room_file_read.*7.*失败/s);
    assert.doesNotMatch(await details.textContent(),/NEVER_SHOW_THIS/);
    assert.ok(await details.evaluate(el=>el.open && el.scrollWidth<=el.clientWidth+1));
    if (output) await page.screenshot({path:path.join(output,"af-tool-issues-"+width+".png")});
    console.log("Verified task diagnostics at", width);
    await page.close();
  }
} finally { await browser?.close(); await server.close(); }
