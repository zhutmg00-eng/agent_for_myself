/**
 * Unit & integration tests for Browser Use & Computer Use + manual permission gating.
 */
import { TEST_DATA_ROOT, onCleanup } from "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BrowserManager,
  BROWSER_TOOL_NAMES,
  createBrowserTools,
  validateBrowserUrl,
  sanitizeSessionName,
} from "../src/automation/browser.js";
import {
  ComputerDriver,
  COMPUTER_TOOL_NAMES,
  createComputerTools,
  psEncoded,
  toWindowsSendKeys,
  escapeWindowsSendKeysText,
  toXdotoolKey,
} from "../src/automation/computer.js";
import { createApproval } from "../src/approval.js";
import { withDesktopForeground, makeForegroundGrants } from "../src/automation/desktop-consent.js";
import { createHooksExtension } from "../src/hooks.js";
import { Store, defaultPermissions } from "../src/store.js";
import { createRoomTools } from "../src/rooms/tools.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s0AAAAASUVORK5CYII=",
  "base64",
);

function mkTmpArtifacts() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "af-auto-test-"));
}

test("Browser URL validation & session sanitization", () => {
  assert.equal(validateBrowserUrl("example.com"), "https://example.com/");
  assert.equal(validateBrowserUrl("http://127.0.0.1:3000/test"), "http://127.0.0.1:3000/test");
  assert.throws(() => validateBrowserUrl(""), /URL/);
  assert.throws(() => validateBrowserUrl("file:///etc/passwd"), /http\/https/);
  assert.throws(() => validateBrowserUrl("javascript:alert(1)"), /http\/https/);

  assert.match(sanitizeSessionName("room 1 / Coder!"), /^af-room-1-coder-[0-9a-f]{16}$/);
  assert.notEqual(sanitizeSessionName("甲"), sanitizeSessionName("乙"));
  assert.notEqual(sanitizeSessionName("a".repeat(40) + "1"), sanitizeSessionName("a".repeat(40) + "2"));
  assert.equal(sanitizeSessionName(""), "af-default");
});

test("Browser tools enforce manual permission and kill switch", async () => {
  const dir = mkTmpArtifacts();
  const calls = [];
  const execImpl = async (bin, args) => {
    calls.push({ bin, args });
    if (args.includes("--version")) return { stdout: "playwright-cli 0.1.0\n", stderr: "" };
    const fnArg = args.find((a) => a.startsWith("--filename="));
    if (fnArg) {
      const target = fnArg.slice("--filename=".length);
      fs.writeFileSync(target, PNG_1X1);
      return { stdout: `Saved ${target}`, stderr: "" };
    }
    return { stdout: `ok ${args.join(" ")}`, stderr: "" };
  };

  const mgr = new BrowserManager({ execImpl, artifactsRoot: dir });
  const det = await mgr.detect(true);
  assert.equal(det.available, true);
  assert.equal(det.driver, "playwright-cli");

  let granted = false;
  const tools = createBrowserTools({
    manager: mgr,
    roomId: "r1",
    botId: "coder",
    canUse: () => granted,
  });
  assert.deepEqual(tools.map((t) => t.name), [...BROWSER_TOOL_NAMES]);

  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  // Denied when not manually granted
  await assert.rejects(
    () => byName.browser_open.execute("c1", { url: "https://example.com" }),
    /Browser Use 手动授权/,
  );

  // Manually grant -> all 9 tools work
  granted = true;
  const openRes = await byName.browser_open.execute("c2", { url: "example.com" });
  assert.match(openRes.content[0].text, /https:\/\/example\.com\//);

  const snapRes = await byName.browser_snapshot.execute("c3", {});
  assert.match(snapRes.content[0].text, /snapshot/);

  const shotRes = await byName.browser_screenshot.execute("c4", { full_page: true });
  assert.match(shotRes.content[0].text, /\/api\/automation\/artifacts\/browser_.*\.png/);
  assert.equal(shotRes.content.some((c) => c.type === "image" && c.mimeType === "image/png"), true);

  await byName.browser_click.execute("c5", { ref: "e12" });
  await byName.browser_type.execute("c6", { ref: "e13", text: "hello", submit: true });
  await byName.browser_press.execute("c7", { key: "Enter" });
  await byName.browser_scroll.execute("c8", { delta_y: 400 });
  await byName.browser_eval.execute("c9", { expression: "document.title" });
  await byName.browser_close.execute("c10", {});

  // Kill switch blocks execution
  mgr.setEmergencyStop(true);
  await assert.rejects(
    () => byName.browser_open.execute("c11", { url: "https://example.com" }),
    /急停/,
  );
  mgr.setEmergencyStop(false);

  // Revoke permission live -> immediately blocked
  granted = false;
  await assert.rejects(
    () => byName.browser_snapshot.execute("c12", {}),
    /Browser Use 手动授权/,
  );

  fs.rmSync(dir, { recursive: true, force: true });
});

test("Computer key mapping helpers (Windows SendKeys & xdotool)", () => {
  assert.equal(toWindowsSendKeys("Ctrl+Shift+S"), "^+s");
  assert.equal(toWindowsSendKeys("Alt+F4"), "%{F4}");
  assert.equal(toWindowsSendKeys("Ctrl+Enter"), "^{ENTER}");
  assert.equal(escapeWindowsSendKeysText("a+b%(c)"), "a{+}b{%}{(}c{)}");
  assert.equal(toXdotoolKey("Ctrl+Shift+C"), "ctrl+shift+c");
  assert.equal(toXdotoolKey("Alt+Tab"), "alt+Tab");
  assert.ok(Buffer.from(psEncoded("hello"), "base64").toString("utf16le") === "hello");
});

test("ComputerDriver headless linux fallback vs mocked win32 & all defined computer_* tools", async () => {
  const dir = mkTmpArtifacts();

  // Headless Linux without DISPLAY -> cleanly reports unavailable
  const headless = new ComputerDriver({
    platform: "linux",
    env: {},
    remoteUrl: "",
    artifactsRoot: dir,
    execImpl: async () => ({ stdout: "", stderr: "" }),
  });
  const hDet = await headless.detect(true);
  assert.equal(hDet.available, false);
  assert.match(String(hDet.reason || ""), /图形桌面|DISPLAY/);

  // Mocked Windows driver and explicitly authorized foreground calls
  const winDriver = new ComputerDriver({
    platform: "win32",
    remoteUrl: "",
    artifactsRoot: dir,
    execImpl: async (bin, args) => {
      const encIdx = args.indexOf("-EncodedCommand");
      if (encIdx >= 0) {
        const script = Buffer.from(args[encIdx + 1], "base64").toString("utf16le");
        if (script.includes("MainWindowTitle")) {
          return { stdout: JSON.stringify([{ Id: 123, ProcessName: "Code", MainWindowTitle: "VS Code" }]), stderr: "" };
        }
        const m = script.match(/Save\('([^']+\.png)'/);
        if (m) {
          fs.writeFileSync(m[1], PNG_1X1);
          return { stdout: "1920x1080@-1280,0", stderr: "" };
        }
      }
      return { stdout: "5.1", stderr: "" };
    },
  });

  const wDet = await winDriver.detect(true);
  assert.equal(wDet.available, true);
  assert.equal(wDet.driver, "windows-win32-powershell");

  let granted = false;
  const tools = createComputerTools({
    driver: winDriver,
    botId: "coder",
    canUse: () => granted,
  });
  assert.deepEqual(tools.map((t) => t.name), [...COMPUTER_TOOL_NAMES]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  // Denied when not manually granted
  await assert.rejects(() => byName.computer_list_windows.execute("c1", {}), /Computer Use 手动授权/);

  granted = true;
  const winList = await byName.computer_list_windows.execute("c2", {});
  assert.match(winList.content[0].text, /VS Code/);

  const foregroundCall = (tool,id,input) => withDesktopForeground({id,tool,input},
    () => byName[tool].execute(id,input));
  await assert.rejects(() => byName.computer_focus_window.execute("c3", { query: "VS Code" }), /未取得本次/);
  await foregroundCall("computer_focus_window","c3",{query:"hwnd:123"});
  const shot = await byName.computer_screenshot.execute("c4", {});
  assert.match(shot.content[0].text, /\/api\/automation\/artifacts\/desktop_.*\.png/);
  assert.equal(shot.content.some((c) => c.type === "image"), true);
  assert.deepEqual(shot.details.origin, { x: -1280, y: 0 });
  await foregroundCall("computer_click","left-monitor",{x:-200,y:50,target_window:"hwnd:123"});

  await foregroundCall("computer_click","c5",{x:120,y:240,button:"left",clicks:1,target_window:"hwnd:123"});
  await foregroundCall("computer_drag","c6",{from_x:10,from_y:20,to_x:100,to_y:200,target_window:"hwnd:123"});
  await foregroundCall("computer_type","c7",{text:"hello world",target_window:"hwnd:123"});
  await foregroundCall("computer_hotkey","c8",{combo:"Ctrl+S",target_window:"hwnd:123"});
  await foregroundCall("computer_scroll","c9",{delta_y:-300,x:50,y:50,target_window:"hwnd:123"});
  await byName.computer_wait.execute("c10", { ms: 100 });

  // Emergency stop blocks
  winDriver.setEmergencyStop(true);
  await assert.rejects(() => byName.computer_click.execute("c11", { x: 10, y: 10 }), /急停/);
  winDriver.setEmergencyStop(false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("Approval classifier distinguishes read-only vs mutating automation tools", () => {
  const dbPath = path.join(TEST_DATA_ROOT, "data", "auto-approval.db");
  const store = new Store(dbPath);
  onCleanup(() => store.close());
  const appr = createApproval({ store });
  const ctx = { roomId: "r_auto_appr", botId: "coder" };

  appr.setMode("smart");
  assert.equal(appr.evaluate({ tool: "browser_snapshot", input: {}, ...ctx }).decision, "allow");
  assert.equal(appr.evaluate({ tool: "browser_table_rows", input: {}, ...ctx }).decision, "allow");
  assert.equal(appr.evaluate({ tool: "browser_eval", input: {}, ...ctx }).decision, "ask");
  assert.equal(appr.evaluate({ tool: "browser_screenshot", input: {}, ...ctx }).decision, "allow");
  assert.equal(appr.evaluate({ tool: "computer_list_windows", input: {}, ...ctx }).decision, "allow");
  assert.equal(appr.evaluate({ tool: "computer_screenshot", input: {}, ...ctx }).decision, "allow");
  assert.equal(appr.evaluate({ tool: "computer_wait", input: {}, ...ctx }).decision, "allow");

  assert.equal(appr.evaluate({ tool: "computer_click", input: { x: 10, y: 20 }, ...ctx }).decision, "ask");
  assert.equal(appr.evaluate({ tool: "computer_type", input: { text: "hi" }, ...ctx }).decision, "ask");
  assert.equal(appr.evaluate({ tool: "computer_fill_table", input: {}, ...ctx }).decision, "ask");
  assert.equal(appr.evaluate({ tool: "computer_hotkey", input: { keys: "Ctrl+S" }, ...ctx }).decision, "ask");
  assert.equal(appr.evaluate({ tool: "browser_open", input: { url: "https://example.com" }, ...ctx }).decision, "ask");
  assert.equal(appr.evaluate({ tool: "browser_click", input: { ref: "e1" }, ...ctx }).decision, "ask");

  appr.setMode("yolo");
  assert.equal(appr.evaluate({ tool: "computer_click", input: { x: 10, y: 20 }, ...ctx }).decision, "ask");
});

test("Permissions default OFF and createRoomTools mounts automation tools only after manual grant", async () => {
  const def = defaultPermissions();
  assert.equal(def.can_use_browser, false);
  assert.equal(def.can_use_computer, false);

  const dir = mkTmpArtifacts();
  try {
    const browser = new BrowserManager({
      artifactsRoot: dir,
      execImpl: async () => ({ stdout: "ok", stderr: "" }),
    });
    const computer = new ComputerDriver({
      platform: "win32",
      artifactsRoot: dir,
      execImpl: async () => ({ stdout: "ok", stderr: "" }),
    });

    const perms = {
      coder: { ...defaultPermissions() },
      boss: { ...defaultPermissions(), can_create_subgroup: true },
    };
    const fakeRoom = {
      room_id: "r_auto",
      owner_id: "boss",
      members: ["boss", "coder"],
      isOwner: (id) => id === "boss",
      permissionsOf: (id) => perms[id] || defaultPermissions(),
      listMembers: () => [],
      contextPolicy: "shared",
      record: { title: "Auto Test", topic: "" },
    };

    // Before manual grant -> 0 browser_* and 0 computer_* tools
    const beforeTools = createRoomTools({
      room: fakeRoom,
      botId: "coder",
      permissions: perms.coder,
      automation: { browser, computer },
    }).map((t) => t.name);
    assert.equal(beforeTools.some((n) => n.startsWith("browser_")), false);
    assert.equal(beforeTools.some((n) => n.startsWith("computer_")), false);

    // Owner's room_grant_permission schema does NOT expose browser/computer grant fields
    const ownerTools = createRoomTools({
      room: fakeRoom,
      botId: "boss",
      permissions: perms.boss,
      automation: { browser, computer },
    });
    const grantTool = ownerTools.find((t) => t.name === "room_grant_permission");
    assert.ok(grantTool);
    assert.equal("can_use_browser" in grantTool.parameters.properties, false);
    assert.equal("can_use_computer" in grantTool.parameters.properties, false);

    // After manual grant -> all 9 browser_* and all 9 computer_* tools mounted
    perms.coder.can_use_browser = true;
    perms.coder.can_use_computer = true;
    const afterTools = createRoomTools({
      room: fakeRoom,
      botId: "coder",
      permissions: perms.coder,
      automation: { browser, computer },
    }).map((t) => t.name);
    for (const name of BROWSER_TOOL_NAMES) assert.ok(afterTools.includes(name), `missing ${name}`);
    for (const name of COMPUTER_TOOL_NAMES) assert.ok(afterTools.includes(name), `missing ${name}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Table tool fails closed on invalid geometry or unsupported drivers and requires manual authorization", async () => {
  const captured = [];
  const driver = new ComputerDriver({platform:"win32",remoteUrl:"",execImpl:async (_file, args, opts) => {
    if (!args.includes("-EncodedCommand")) return { stdout:"5.1" };
    const script = Buffer.from(args.at(-1),"base64").toString("utf16le");
    assert.match(script, /Worksheets\.Item/);
    assert.ok(script.indexOf("SpreadsheetWindowObjects") < script.indexOf("GetActiveObject"));
    assert.match(script, /RootWindow.+-eq \$handle/);
    assert.match(script, /MergeCells -or \$current\.HasFormula/);
    assert.match(script, /ClearContents/);
    captured.push(JSON.parse(opts.env.FUSION_TABLE_INPUT));
    return {stdout: JSON.stringify({workbook:"fixture.xlsx",sheet:"Result",range:"$A$1:$B$1",saved:true})};
  }});
  let granted = false;
  const t = createComputerTools({driver, canUse:()=>granted}).find(x=>x.name==="computer_fill_table");
  const valid = {workbook:"fixture.xlsx",sheet:"Result",target_window:"hwnd:23456",rows:[[404,"=literal"]],save:true};
  assert.deepEqual(t.parameters.required,["workbook","sheet","target_window","rows","save"]);
  await assert.rejects(() => t.execute("no-grant",valid), /授权/);
  granted = true;
  for (const override of [
    {workbook:"D:\\fixture.xlsx"},{workbook:"fixture.xlsm"},{sheet:""},{target_window:"Fixture"},
    {start_cell:"A1:B3"},{start_cell:"XFD1"},{start_cell:"A1048576",rows:[[1],[2]]},
    {rows:[[1,2],[3]]},{rows:[[Number.NaN]]},{rows:[[null]]},{rows:[[""]]},
    {rows:Array.from({length:501},()=>[1])},{save:undefined}
  ]) await assert.rejects(() => t.execute("invalid",{...valid,...override}));
  assert.equal(captured.length,0);
  driver.setEmergencyStop(true);
  await assert.rejects(() => t.execute("stopped",valid), /急停/);
  assert.equal(captured.length,0);
  driver.setEmergencyStop(false);
  const res=await t.execute("valid",{...valid,start_cell:"a1"});
  assert.equal(res.details.saved,true);
  assert.deepEqual(captured,[{workbook:"fixture.xlsx",sheet:"Result",start_cell:"A1",rows:[[404,"=literal"]],save:true}]);
  const remote = new ComputerDriver({platform:"win32",remoteUrl:"http://localhost",fetchImpl:()=>assert.fail("no network")});
  await assert.rejects(()=>remote.fillTable(valid), /Windows/);
});


test("Browser table extraction treats keys as data and uses only the current DOM", async () => {
  const { runInNewContext } = await import("node:vm");
  const manager = new BrowserManager({remoteUrl:""});
  const attempted = '"); globalThis.write = 1; //';
  const calls = [];
  manager.evaluate = async (session, expression) => {
    calls.push({session,expression});
    const ctx = {
      document:{title:"Test registry",querySelectorAll: selector => {
        assert.equal(selector,"table tr");
        return [["100","other"],["404","Not  Found"],["503","Service Unavailable"],[attempted,"literal"]]
          .map(cells=>({cells:cells.map(textContent=>({textContent}))}));
      }},
      location:{href:"https://example.com/"},
    };
    const parsed = JSON.parse(JSON.stringify(runInNewContext(expression, ctx)()));
    assert.equal(ctx.write,undefined);
    return {output:JSON.stringify(parsed)};
  };
  let allowed=false;
  const tool = createBrowserTools({manager,sessionKey:"table-test",canUse:()=>allowed}).find(t=>t.name==="browser_table_rows");
  await assert.rejects(()=>tool.execute("no",{keys:["404"]}),/手动授权/);
  allowed=true;
  for (const keys of [[],[" "],[7],["x".repeat(81)],Array(13).fill("404")]) {
    await assert.rejects(()=>tool.execute("invalid",{keys}));
  }
  assert.equal(calls.length,0);
  const out=await tool.execute("yes",{keys:["404","503",attempted]});
  assert.deepEqual(JSON.parse(out.content[0].text).rows,[["404","Not Found"],["503","Service Unavailable"],[attempted,"literal"]]);
  assert.equal(calls.length,1);
});


test("Desktop approval grants one exact foreground call even in Yolo, not a replay, parallel twin, or refresh", async () => {
  const store = new Store(path.join(TEST_DATA_ROOT,"data","foreground-once.db"));
  const appr = createApproval({ store });
  const ctx = {roomId:"isolated",botId:"chief"};
  appr.setMode("yolo");
  const args={target_window:"hwnd:100",text:"a"};
  const name="computer_type";
  let now=1000;
  const grants=makeForegroundGrants({now:()=>now});
  const listeners={};
  const asked=[];
  createHooksExtension([],{
    approval:appr,approvalContext:ctx,onForegroundApproved:grants.grant,
    onApprovalRequested: req=>asked.push(req),
  })({on:(kind,fn)=>{listeners[kind]=fn;}});
  try {
    const {signal}=new AbortController();
    const events=["one","two"].map(toolCallId=>listeners.tool_call({toolName:name,toolCallId,input:args},{signal}));
    assert.equal(asked.length,2);
    assert.notEqual(asked[0].id,asked[1].id);
    assert.equal(asked[0].approval.once_only,true);
    assert.equal(appr.resolve(asked[0].id,{decision:"allow",scope:"always"}).ok,false);
    assert.equal(appr.resolve(asked[0].id,{decision:"allow",scope:"once"}).ok,true);
    assert.equal(appr.resolve(asked[1].id,{decision:"deny",scope:"once"}).ok,true);
    assert.equal(await events[0],undefined);
    assert.equal((await events[1]).block,true);
    assert.equal(appr.evaluate({tool:name,input:args,ctx}).decision,"ask");
    assert.equal(grants.consume("two",name,args,signal),false);
    assert.equal(grants.consume("one",name,{text:"a",target_window:"hwnd:100"},signal),true);
    assert.equal(grants.consume("one",name,args,signal),false);
    grants.grant("changed",name,args);
    assert.equal(grants.consume("changed",name,{...args,target_window:"hwnd:200"}),false);
    grants.grant("expired",name,args);
    now+=8001;
    assert.equal(grants.consume("expired",name,args),false);
    const cancelled=new AbortController();
    grants.grant("cancelled",name,args,cancelled.signal);
    cancelled.abort();
    assert.equal(grants.consume("cancelled",name,args),false);

    let injected=0;
    const raw=createComputerTools({driver:{type:async()=>{injected++;return {typed:1};}},canUse:()=>true}).find(t=>t.name===name);
    await assert.rejects(()=>raw.execute("outside",args),/未取得本次/);
    await withDesktopForeground({id:"inside",tool:name,input:args}, async()=>{
      await raw.execute("inside",args);
      await assert.rejects(()=>raw.execute("inside",args),/未取得本次/);
    });
    assert.equal(injected,1);
  } finally { store.close(); }
});


test("Pi model calls cannot move desktop without a fresh human decision but background operations continue", async () => {
  const {createEngine}=await import("../src/engine/runtime.js");
  const {BotRunner}=await import("../src/engine/bot.js");
  const store=new Store(path.join(TEST_DATA_ROOT,"data","bot-desktop-once.db"));
  const appr=createApproval({store});
  appr.setMode("yolo");
  const model="deepseek/deepseek-v4.1-flash";
  const engine=await createEngine({
    provider:"custom",gatewayUrl:"http://127.0.0.1:19992/v1",defaultModel:model,
    fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[{id:model}]})}),
  });
  const seen=[];
  const replies=[];
  const input={query:"hwnd:123"};
  const tools=createComputerTools({
    driver:{
      platform:"win32",
      focusWindow:async target=>{seen.push(target);return {focused:target};},
      listWindows:async()=>({windows:[{pid:10,handle:"hwnd:123",title:"fixture"}]}),
    },
    canUse:()=>true,
  });
  const runner=new BotRunner({
    bot:{id:"chief",model},
    cwd:path.join(TEST_DATA_ROOT,"fixture-no-foreground"),
    engine,approval:appr,customTools:tools,
    onApprovalRequested: request=>{
      assert.equal(seen.length,replies.length===0?0:1);
      const allow=replies.length===0;
      replies.push(request.id);
      appr.resolve(request.id,{decision:allow?"allow":"deny",scope:"once"});
    },
  });
  const origFetch=globalThis.fetch;
  let invoke=0;
  globalThis.fetch=async (_target, opts)=>{
    const received=JSON.parse(opts.body);
    ++invoke;
    const chunk={id:"chunk-"+invoke,object:"chat.completion.chunk",created:0,model};
    const frame=(delta,finish_reason)=>"data: "+JSON.stringify({...chunk,choices:[{index:0,delta,finish_reason}]})+"\n\n";
    let payload;
    if(invoke<=2){
      if(invoke===2) assert.equal(received.messages.filter(m=>m.role==="tool").length,2);
      const call=(index,id,name,args)=>({index,id,type:"function",function:{name,arguments:JSON.stringify(args)}});
      const calls=[call(0,"try_"+invoke,"computer_focus_window",input)];
      if(invoke===1)calls.push(call(1,"observe","computer_list_windows",{}));
      payload=frame({role:"assistant",tool_calls:calls},null)+frame({},"tool_calls");
    } else {
      const transcript=received.messages.filter(m=>m.role==="tool").map(m=>m.content).join("\n");
      assert.match(transcript,/hwnd:123/);
      assert.match(transcript,/未获批准/);
      payload=frame({role:"assistant",content:"Verification done."},null)+frame({},"stop");
    }
    return new Response(payload+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
  };
  try{
    const r=await runner.run({prompt:"Validate fixture desktop consent."});
    assert.equal(r.error,undefined);
    assert.deepEqual(seen,["hwnd:123"]);
    assert.equal(new Set(replies).size,2);
    assert.equal(r.text,"Verification done.");
  }finally{
    globalThis.fetch=origFetch;
    await runner.dispose();
    store.close();
  }
});

test("Windows UIA wrapper uses only the bounded semantic bridge and refuses unsupported targets", async () => {
  const calls=[];
  const driver=new ComputerDriver({platform:"win32",remoteUrl:"",execImpl:async (_,args,opts)=>{
    if(!args.includes("-EncodedCommand"))return {stdout:"5.1"};
    const script=Buffer.from(args.at(-1),"base64").toString("utf16le");
    assert.match(script,/windows-uia\.ps1/);
    assert.doesNotMatch(script,/SendInput|SetForegroundWindow|SetCursorPos/);
    assert.ok(args.includes("-STA"));
    calls.push(JSON.parse(opts.env.FUSION_UIA_INPUT));
    return {stdout:JSON.stringify({ok:true,verified:true})};
  }});
  let allowed=false;
  const tools=Object.fromEntries(createComputerTools({driver,canUse:()=>allowed}).map(t=>[t.name,t]));
  const target={target_window:"hwnd:901",pid:42};
  const exact={...target,automation_id:"1001",control_type:"Edit"};
  await assert.rejects(()=>tools.computer_uia_list.execute("denied",target),/授权/);
  allowed=true;
  for(const bad of [{...target,pid:0},{...target,target_window:"Calculator"}]){
    await assert.rejects(()=>tools.computer_uia_list.execute("bad",bad),/窗口|hwnd/);
  }
  await assert.rejects(()=>tools.computer_uia_set_value.execute("no-token",{...exact,value:"foo"}),/token/);
  await tools.computer_uia_list.execute("list",target);
  await tools.computer_uia_inspect.execute("inspect",exact);
  assert.equal((await tools.computer_uia_set_value.execute("write",{...exact,value:"北京",expected_token:"a".repeat(64)})).details.verified,true);
  assert.deepEqual(calls.map(x=>x.action),["list","inspect","set_value"]);
  driver.setEmergencyStop(true);
  await assert.rejects(()=>tools.computer_uia_list.execute("stopped",target),/急停/);
});
