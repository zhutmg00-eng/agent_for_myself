import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

if (process.platform !== "win32") throw Error("requires Windows");
const ps = "powershell.exe";
const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const appRoot = await realpath(process.env.AF_UIA_DRIVER_APP || sourceRoot);
const bridge = path.join(appRoot,"src","automation","windows-uia.ps1");
const modulePath = path.join(appRoot,"src","automation","computer.js");
const testRoot = path.resolve(process.env.AF_UIA_TEST_ROOT || path.join(process.env.FUSION_DATA_ROOT || path.join(sourceRoot,"..","temp"),"af-uia-acceptance"));
if (path.parse(testRoot).root.toUpperCase() !== "D:\\") throw Error("use AF_UIA_TEST_ROOT on D:");
await mkdir(testRoot,{recursive:true}); if (path.parse(await realpath(testRoot)).root.toUpperCase() !== "D:\\") throw Error("fixture path resolves off D:");
const runDir = await mkdtemp(path.join(testRoot,"disposable-"));
process.env.TEMP=process.env.TMP=process.env.TMPDIR=runDir;
process.env.FUSION_DATA_ROOT=path.join(runDir,"data-root");
const started=Date.now(), calls=[];
const pause = ms => new Promise(r => setTimeout(r, ms));
const rc = file => path.join(runDir, file);

// Real native controls, each owned by this process. A transparent, non-activating
// tool window is shown without activation; it accepts no mouse clicks. Observe
// only foreground HWND identity, cursor coordinates and clipboard sequence number;
// never enumerate or inspect other windows or read clipboard contents.
const fixtureSource = rawPS();
function rawPS() { return [
'$ErrorActionPreference="Stop"',
'Add-Type -TypeDefinition @"',
'using System; using System.IO; using System.Text; using System.Runtime.InteropServices; using System.Threading;',
'public static class FusionBackgroundFixture {',
' [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowEx(int xstyle,string klass,string text,int style,int x,int y,int w,int h,IntPtr parent,IntPtr id,IntPtr instance,IntPtr data);',
' [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int code);',
' [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr hwnd,uint color,byte alpha,uint flags);',
' [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);',
' [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int len);',
' [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool SetWindowText(IntPtr h,string s);',
' [StructLayout(LayoutKind.Sequential)] struct Pt { public int x,y; }',
' [StructLayout(LayoutKind.Sequential)] struct Msg { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public Pt pt; public uint priv; }',
' [DllImport("user32.dll")] static extern uint MsgWaitForMultipleObjectsEx(uint n,IntPtr handles,uint timeout,uint mask,uint flags);',
' [DllImport("user32.dll")] static extern bool PeekMessage(out Msg msg,IntPtr h,uint low,uint high,uint remove);',
' [DllImport("user32.dll")] static extern bool TranslateMessage(ref Msg msg);',
' [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Msg msg);',
' [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();',
' [DllImport("user32.dll")] static extern bool GetCursorPos(out Pt p);',
' [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();',
' static IntPtr add(IntPtr root,int id,string value,int extra) { var e=CreateWindowEx(0,"EDIT",value,0x50000080|extra,2,2+(id%10)*10,140,16,root,(IntPtr)id,IntPtr.Zero,IntPtr.Zero); if(e==IntPtr.Zero)throw new Exception("child"); return e; }',
' static string read(IntPtr h){ var s=new StringBuilder(8192); GetWindowText(h,s,s.Capacity); return s.ToString(); }',
' public static void Run(string dir){ var watch=System.Diagnostics.Stopwatch.StartNew(); var fg=GetForegroundWindow(); Pt pointer; GetCursorPos(out pointer); var seq=GetClipboardSequenceNumber();',
'  var window=CreateWindowEx(0x080800A0,"#32770","AgentFusion disposable non-activating fixture",unchecked((int)0x80000000),0,0,160,130,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero); if(window==IntPtr.Zero)throw new Exception("root");',
'  if(!SetLayeredWindowAttributes(window,0,0,2))throw new Exception("alpha");',
'  var editable=add(window,101,"seed",0); var sibling=add(window,107,"sibling",0); add(window,102,"protectedtest",0x20); add(window,103,"readonly",0x800); add(window,104,"a",0); add(window,104,"b",0); add(window,105,"disabled",0x08000000); add(window,106,"lines",4);',
'  var other=CreateWindowEx(0x080800A0,"#32770","AgentFusion disposable sibling",unchecked((int)0x80000000),0,0,1,1,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero); if(other==IntPtr.Zero || !SetLayeredWindowAttributes(other,0,0,2))throw new Exception("other"); var otherInput=add(other,101,"unrelated",0); for(int i=200;i<246;i++)add(other,i,"",0); ShowWindow(other,4);',
'  ShowWindow(window,4); bool tookFocus=false, foregroundChange=false, cursorChange=false, clipChange=false; File.WriteAllText(Path.Combine(dir,"other"),other.ToInt64().ToString());',
'  string cmd=Path.Combine(dir,"command"), ready=Path.Combine(dir,"window"); File.WriteAllText(ready,window.ToInt64().ToString());',
'  try{while(watch.ElapsedMilliseconds<150000 && !File.Exists(Path.Combine(dir,"stop"))){ Msg m; while(PeekMessage(out m,IntPtr.Zero,0,0,1)){TranslateMessage(ref m);DispatchMessage(ref m);} var cur=GetForegroundWindow(); tookFocus|=(cur==window||cur==other); foregroundChange|=(cur!=fg); Pt p;GetCursorPos(out p);cursorChange|=(p.x!=pointer.x||p.y!=pointer.y);clipChange|=(GetClipboardSequenceNumber()!=seq);',
'    if(File.Exists(cmd)){ string key=File.ReadAllText(cmd); if(key.Length>0){File.Delete(cmd); if(key=="local-edit")SetWindowText(editable,"independent user edit"); File.WriteAllText(Path.Combine(dir,"observed-"+key),read(editable)+"\\n"+read(sibling)+"\\n"+tookFocus+"\\n"+foregroundChange+"\\n"+cursorChange+"\\n"+clipChange);}} MsgWaitForMultipleObjectsEx(0,IntPtr.Zero,5,0x04FF,4);}} finally{DestroyWindow(window);}',
' } }',
'"@',
'[FusionBackgroundFixture]::Run($env:AF_UIA_FIXTURE_DIR)',
].join("\n"); }
const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(fixtureSource, "utf16le").toString("base64")], {windowsHide:true, stdio:["ignore","ignore","pipe"],env:{...process.env,AF_UIA_FIXTURE_DIR:runDir}});
let fixtureError = ""; child.stderr.on("data", b=>{fixtureError+=b});
const closed = new Promise((resolve,reject)=>{child.once("error",reject); child.once("close",resolve)});
async function waitFile(name) {
  for(let i=0;i<400;i++) { if(child.exitCode!=null) throw Error("fixture exited: "+fixtureError); try { const data=await readFile(rc(name),"utf8"); if(data.length) return data.replace(/^\ufeff/,""); } catch(e){if(e.code!=="ENOENT")throw e;} await pause(25); }
  throw Error("fixture timeout "+name+" "+fixtureError);
}
async function call(req) {
  const begin=Date.now();
  const p=spawn(ps,["-NoProfile","-NonInteractive","-STA","-File",bridge],{windowsHide:true,stdio:["ignore","pipe","pipe"],env:{...process.env,FUSION_UIA_INPUT:JSON.stringify(req)}});
  let out="",err=""; p.stdout.on("data",b=>out+=b);p.stderr.on("data",b=>err+=b);
  const timer=setTimeout(()=>p.kill(),15000);
  try {const code=await new Promise((r,j)=>{p.once("error",j);p.once("close",r)});if(code!==0) throw Error(err.trim()||("bridge timed out: "+req.action));return JSON.parse(out);}finally{clearTimeout(timer);calls.push({action:req.action,ms:Date.now()-begin}); if(process.env.AF_UIA_TEST_VERBOSE) console.log(req.action,Date.now()-begin);}
}
const observed=async(key)=>{await writeFile(rc("command"),key);return (await waitFile("observed-"+key)).split("\n");};
try {
  const hwnd = await waitFile("window");
  const target={target_window:"hwnd:"+hwnd,pid:child.pid};
  const base={...target,action:"inspect",automation_id:"101",control_type:"Edit"};
  const before=await call(base); assert.equal(before.value_length,4); assert.match(before.token,/^[0-9a-f]{64}$/);
  const deny=(alter,code)=>assert.rejects(()=>call({...base,...alter}),new RegExp("UIA: (?:"+code+")$"));
  await deny({pid:1},"wrong_process");
  await deny({automation_id:"999"},"not_found");
  await deny({automation_id:"104"},"ambiguous_selector");
  await deny({automation_id:"102"},"password_control");
  await deny({automation_id:"105"},"disabled_control");
  await deny({automation_id:"106"},"not_found|multiline_unsupported"); // stock multiline is usually Document, not Edit
  await deny({control_type:"Button"},"unsupported_control");
  await deny({action:"invoke"},"unsupported_action");
  await deny({action:"set_value",value:"abc"},"expected_token_required");
  await deny({action:"set_value",expected_token:before.token,value:"x".repeat(4097)},"invalid_value");
  const ro=await call({...base,automation_id:"103"}); assert.equal(ro.read_only,true);
  await deny({action:"set_value",automation_id:"103",expected_token:ro.token,value:"no"},"read_only");
  await observed("local-edit");
  await deny({action:"set_value",value:"no",expected_token:before.token},"stale_token");
  const refresh=await call(base);
  const list=await call({...target,action:"list"});
  assert.deepEqual(list.controls.map(c=>c.automation_id).sort(),["101","107"]);
  assert.ok(list.controls.every(c=>Object.keys(c).sort().join() === "automation_id,control_type,read_only,supports_value")); assert.equal(list.truncated,false);
  const second={...target,target_window:"hwnd:"+await waitFile("other")};
  const many=await call({...second,action:"list"});assert.equal(many.controls.length,40);assert.equal(many.truncated,true);
  await deny({...second,action:"set_value",expected_token:refresh.token,value:"other"},"stale_token");
  const value="项目 A #42 · 日期 2026-12-10 ; $() ' {}";
  const updated=await call({...base,action:"set_value",expected_token:refresh.token,value});
  assert.equal(updated.verified,true); assert.equal(updated.value_length,value.length); assert.notEqual(updated.token,refresh.token);
  const [actual,sibling]=await observed("native");
  assert.equal(actual,value);assert.equal(sibling,"sibling");
  const otherState=await call({...base,...second}); assert.equal(otherState.value_length,"unrelated".length);
  const { ComputerDriver } = await import(pathToFileURL(modulePath));
  const driver=new ComputerDriver({remoteUrl:""}), via=(action,args)=>driver.backgroundControl(action,args);
  const found=await via("list",target);assert.equal(found.controls.length,2);
  const state=await via("inspect",base);assert.equal(state.token,updated.token);
  const finalValue=value+" driver";
  const written=await via("set_value",{...base,expected_token:state.token,value:finalValue});
  assert.equal(written.verified,true);
  const [driverActual,driverSibling,activation,foregroundChanged,pointerChanged,clipboardChanged]=await observed("final");
  assert.equal(driverActual,finalValue);assert.equal(driverSibling,"sibling");assert.equal(activation,"False","fixture received foreground");
  const metrics={pass:true,finished:new Date().toISOString(),modulePath,bridge,ms:Date.now()-started,bridgeCalls:calls.length,driverCalls:3,listed:list.controls.length,capped:many.controls.length,
    independentReadback:true,siblingUnchanged:true,fixtureEverForeground:activation==="True",foregroundChanged:foregroundChanged==="True",pointerChanged:pointerChanged==="True",clipboardChanged:clipboardChanged==="True",calls};
  const evidence=path.join(testRoot,"uia-"+new Date().toISOString().replace(/[:.]/g,"-")+".json");
  await writeFile(evidence,JSON.stringify(metrics,null,2),{flag:"wx"});console.log(JSON.stringify({...metrics,calls:undefined,evidence}));
} finally {
  await writeFile(rc("stop"),"stop").catch(()=>{});const timer=setTimeout(()=>child.kill(),2000);try{await closed;}finally{clearTimeout(timer);if(path.dirname(runDir)!==testRoot||!path.basename(runDir).startsWith("disposable-"))throw Error("unsafe cleanup path");await rm(runDir,{recursive:true,force:true});}
}
