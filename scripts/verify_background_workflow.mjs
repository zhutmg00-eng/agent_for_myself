// Windows only. A real Edge + native WPS TOOL benchmark, not a model or UI test.
// node scripts/verify_background_workflow.mjs [existing non-C: output directory]
// It never injects keyboard/mouse input or uses the clipboard. The disposable
// workbook's own new WPS process must be cloaked or minimized and nonactivating.
import assert from "node:assert/strict";
import { spawn, execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
const execFile = promisify(execFileCb);
assert.equal(process.platform, "win32", "Windows desktop and WPS required");
const base = path.resolve(process.argv[2] || path.join(process.cwd(), "..", "temp"));
assert.ok(!/^c:/i.test(base) && fs.statSync(base).isDirectory(), "Use an existing non-C: directory");
const run = fs.mkdtempSync(path.join(base, "af-background-"));
process.env.FUSION_DATA_ROOT = path.join(run, "app");
const appRoot = process.env.AF_BACKGROUND_APP ? path.resolve(process.env.AF_BACKGROUND_APP) : null;
const moduleUrl = name => appRoot ? pathToFileURL(path.join(appRoot, "src", "automation", name)) : new URL("../src/automation/" + name, import.meta.url);
const { BrowserManager, createBrowserTools } = await import(moduleUrl("browser.js"));
const { ComputerDriver, createComputerTools, psEncoded } = await import(moduleUrl("computer.js"));
const filename = path.basename(run) + ".xlsx";
const file = path.join(run, filename);
const COUNT = 48;
const sku = i => "品-" + String(i).padStart(3, "0");
const groups = ["东区", "西区", "南区", "北区", "中区", "海岛"];
const orders = ["order,sku,units"];
for (let i = COUNT; i >= 1; i--) orders.push("ORD-" + i + "," + sku(i) + "," + (1 + i * 11 % 17));
fs.writeFileSync(path.join(run, "orders.csv"), orders.join("\r\n") + "\r\n");
const pages = [];
for (let page = 0; page < 2; page++) {
  let html = '<!doctype html><meta charset="utf-8"><title>Supplier ' + page +
    '</title><table><tr><th>SKU</th><th>Region</th><th>Unit cents</th></tr>';
  for (let j = 1; j <= COUNT / 2; j++) {
    const i = page * COUNT / 2 + j;
    html += '<tr><td>' + sku(i) + '</td><td>' + groups[(i + 1) % 6] +
      '</td><td>' + (113 + i * 37 % 901) + '</td></tr>';
  }
  html += "</table>";
  pages.push(html);
  fs.writeFileSync(path.join(run, "source" + page + ".html"), html);
}
const server = http.createServer((req, res) => {
  const p = ["/source0", "/source1"].indexOf(req.url);
  res.writeHead(p < 0 ? 404 : 200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(p < 0 ? "" : pages[p]);
});
const manager = new BrowserManager();
assert.equal(manager.channel, "msedge", "Native Edge required for this benchmark");
const computer = new ComputerDriver({ remoteUrl: "" });
const toolbox = new Map([...createBrowserTools({ manager, sessionKey: path.basename(run), canUse: () => true }),
  ...createComputerTools({ driver: computer, canUse: () => true })].map(t => [t.name, t]));
const calls = [];
async function call(name, args) {
  const t = Date.now();
  try { const res = await toolbox.get(name).execute(name, args); calls.push({ name, ok:true, ms:Date.now()-t }); return res; }
  catch (err) { calls.push({ name, ok:false, ms:Date.now()-t }); throw err; }
}
function parseResult(ret) {
  const text = ret.details.output;
  const lines = text.match(/^### Result\r?\n([\s\S]+?)(?=\r?\n### |$)/m);
  if (!lines) throw Error("Cannot parse CLI result: " + text.slice(0, 260));
  // JSON objects may be pretty-printed across many lines.
  return JSON.parse(text.slice(text.indexOf("### Result") + 10).trim().split(/\r?\n### /)[0]);
}

// Observe only whether input state changed; never read clipboard text or window
// titles. Keep WPS cloaked even during cleanup. Do not activate/restore anything.
const hostSource = String.raw`
$ErrorActionPreference="Stop"
$ProgressPreference="SilentlyContinue"
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
public class Scene {
 [StructLayout(LayoutKind.Sequential)] struct PT { public int x,y; }
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern bool GetCursorPos(out PT pt);
 [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr w,int command);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr w);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr w);
 [DllImport("user32.dll")] static extern int GetSystemMetrics(int n);
 [DllImport("user32.dll",EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetStyle(IntPtr w,int attr);
 [DllImport("user32.dll",EntryPoint="SetWindowLongPtrW")] static extern IntPtr SetStyle(IntPtr w,int attr,IntPtr value);
 [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr w,IntPtr after,int x,int y,int cx,int cy,uint flags);
 [StructLayout(LayoutKind.Sequential)] struct RECT { public int l,t,r,b; }
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w,out RECT r);
 [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr w,uint flags);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr w,out uint pid);
 [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr w,int attr,ref int val,int size);
 [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr w,int attr,out int val,int size);
 static readonly object gate=new object(); static Timer timer; static bool initialized;
 static HashSet<long> foregrounds=new HashSet<long>(); static long fg;
 static uint seq; static PT cur; static int samples,fgTransitions,pointerTransitions,clipTransitions;
 public static bool Cloak(IntPtr w) {int v=1; return DwmSetWindowAttribute(w,13,ref v,4)==0 && Cloaked(w);}
 public static bool Cloaked(IntPtr w) {int v; return DwmGetWindowAttribute(w,14,out v,4)==0 && v!=0;}
 // Set flags and position only on the verified fresh hidden PID's HWND. If WPS
 // rejects the style or position, do not open it. Never touch a user window.
 public static bool PrepareMinimized(IntPtr w) {
   if(IsWindowVisible(w))return false;
   long old=GetStyle(w,-20).ToInt64(),want=(old|0x08000080L)&~0x00040000L;
   SetStyle(w,-20,new IntPtr(want)); if(!Nonactivating(w))return false;
   RECT r; if(!GetWindowRect(w,out r))return false;
   int left=GetSystemMetrics(76),top=GetSystemMetrics(77);
   if(!SetWindowPos(w,IntPtr.Zero,left-Math.Max(1024,r.r-r.l)-512,top,0,0,0x0035))return false;
   return GetWindowRect(w,out r)&&r.r<left;
 }
 public static bool Nonactivating(IntPtr w){long s=GetStyle(w,-20).ToInt64(); return (s&0x08040080L)==0x08000080L;}
 static void Sample(object _) { lock(gate) { PT p; if(!GetCursorPos(out p))return;
   var f=GetForegroundWindow().ToInt64(); var s=GetClipboardSequenceNumber();
   if(initialized){ if(f!=fg)fgTransitions++; if(p.x!=cur.x||p.y!=cur.y)pointerTransitions++;
    if(s!=seq)clipTransitions++; } initialized=true; foregrounds.Add(f); cur=p; fg=f; seq=s; samples++; }}
 public static void Start(){Sample(null);timer=new Timer(Sample,null,0,25);}
 public static int[] Finish(long target){timer.Dispose(); Sample(null); lock(gate) {
  return new int[]{samples,fgTransitions,pointerTransitions,clipTransitions,foregrounds.Contains(target)?1:0};}}
}
"@
[Scene]::Start()
[Console]::WriteLine('{"monitoring":true}')
$before=@(Get-Process -Name et,excel,wps -ErrorAction SilentlyContinue | ForEach-Object Id)
$book=$null; $app=$null; $owned=$false; $root=[IntPtr]::Zero; $reason=$null
try {
  if([Console]::ReadLine() -ne "prepare"){throw "Workbook was not requested."}
  $app=New-Object -ComObject Excel.Application
  $root=[Scene]::GetAncestor([IntPtr]([int64]$app.Hwnd),2)
  [uint32]$ownerId=0; [void][Scene]::GetWindowThreadProcessId($root,[ref]$ownerId)
  if(!$ownerId -or $before -contains $ownerId -or $app.Visible -or $app.Workbooks.Count -ne 0) {
    throw "COM did not yield a fresh, hidden, empty WPS instance. Refusing to use a shared window."
  }
  $owned=$true; $owner=Get-Process -Id $ownerId
  if($owner.ProcessName -notin @('et','wps') -or $owner.Path -notmatch 'WPS Office.+office6'){throw "The fresh COM workbook server is not WPS Office ($($owner.ProcessName))."}
  $cloaked=[Scene]::Cloak($root)
  if(!$cloaked -and ![Scene]::PrepareMinimized($root)){throw "Cannot prepare an isolated nonactivating offscreen window; refusing visible fallback."}
  $book=$app.Workbooks.Add()
  if([Scene]::GetAncestor([IntPtr]([int64]$app.Hwnd),2) -ne $root){throw "WPS replaced its cloaked root during fixture setup."}
  $names=@("Catalog","Orders","Totals")
  for($k=1;$k -le 3;$k++){
    $sheet=if($k -le $book.Worksheets.Count){$book.Worksheets.Item($k)}else{$book.Worksheets.Add()}
    $sheet.Name=$names[$k-1]; $sheet.Range('H1').Value2="guard:"+$names[$k-1]
  }
  $book.SaveAs($env:AF_BENCH_BOOK,51)
  if($cloaked){
    if(![Scene]::Cloaked($root)){throw "Cloak was lost; refusing to show the window."}
    [void][Scene]::ShowWindow($root,8)
    if(![Scene]::Cloaked($root)){throw "Cloak was lost."}
  }else{
    if(![Scene]::PrepareMinimized($root)){throw "WPS changed the nonactivating offscreen prepare state."}
    [void][Scene]::ShowWindow($root,7) # SW_SHOWMINNOACTIVE, never foreground
    if(![Scene]::IsIconic($root) -or ![Scene]::Nonactivating($root)){throw "WPS did not keep the window minimized and nonactivating."}
  }
  if(!$app.Visible -and !([Scene]::IsIconic($root) -and [Scene]::Nonactivating($root))){throw "No minimized verified target and COM is not visible."}
  [Console]::WriteLine((@{ready=$true;handle=("hwnd:"+$root.ToInt64());app=$owner.ProcessName;cloaked=$cloaked;comVisible=[bool]$app.Visible;minimized=[Scene]::IsIconic($root)} | ConvertTo-Json -Compress))
  if([Console]::ReadLine() -eq 'readonly'){
    $book.Close($false); $book=$null
    $book=$app.Workbooks.Open($env:AF_BENCH_BOOK,0,$true)
    if(!$book.ReadOnly -or $book.FullName -ne $env:AF_BENCH_BOOK){throw "The fixture was not reopened read-only."}
    if([Scene]::GetAncestor([IntPtr]([long]$app.Hwnd),2) -ne $root -or
       !([Scene]::Cloaked($root) -or ([Scene]::IsIconic($root) -and [Scene]::Nonactivating($root)))) {
      throw "Read-only fixture lost its exact isolated window state."
    }
    $probe=$book.Worksheets.Item("Catalog").Range("J1")
    if($null -ne $probe.Value2 -or $probe.HasFormula){throw "Read-only probe cell was not empty before the request."}
    [Console]::WriteLine('{"readonlyReady":true,"beforeEmpty":true}')
    if([Console]::ReadLine() -ne 'inspect'){throw "Did not receive the inspection request."}
    [Console]::WriteLine((@{readonlyAfter=[bool]$book.ReadOnly;afterEmpty=($null -eq $probe.Value2 -and !$probe.HasFormula);
      savedFlag=[bool]$book.Saved} | ConvertTo-Json -Compress))
  }
} catch { $reason=$_.Exception.Message }
finally {
  if($book){try {$book.Close($false)} catch {if(!$reason){$reason=$_.Exception.Message}}}
  if($owned -and $app -and $app.Workbooks.Count -eq 0){try {$app.Quit()}catch{}}
  $m=[Scene]::Finish($root.ToInt64())
  [Console]::WriteLine((@{done=$true;error=$reason;samples=$m[0];foregroundTransitions=$m[1];
     pointerTransitions=$m[2];clipboardTransitions=$m[3];targetWasForeground=($m[4] -ne 0)} | ConvertTo-Json -Compress))
}
`;

// Separate implementation reads the original HTML/CSV and saved OOXML from
// disk. It does not use the JS data that was passed to Computer Use.
const oracle = String.raw`
import csv, json, sys, pathlib, zipfile, xml.etree.ElementTree as E, posixpath
from html.parser import HTMLParser
root,file=pathlib.Path(sys.argv[1]),sys.argv[2]
class Table(HTMLParser):
    def __init__(self): super().__init__(); self.in_cell=False; self.rows=[]; self.row=[]
    def handle_starttag(self,t,a):
        if t=='tr': self.row=[]
        if t=='td': self.in_cell=True; self.row.append('')
    def handle_data(self,d):
        if self.in_cell: self.row[-1]+=d
    def handle_endtag(self,t):
        if t=='td':self.in_cell=False
        if t=='tr' and self.row:self.rows.append(self.row)
catalog=[]
for page in sorted(root.glob('source*.html')):
    t=Table(); t.feed(page.read_text(encoding='utf-8')); catalog.extend([[a,b,int(c)] for a,b,c in t.rows])
lookup={a:(b,c) for a,b,c in catalog}
order=[]; totals={}
for r in csv.DictReader((root/'orders.csv').open(encoding='utf-8',newline='')):
    k=r['sku']; g,p=lookup[k]; q=int(r['units']); cost=q*p
    order.append([r['order'],k,q,cost]); old=totals.setdefault(g,[0,0,0]); old[0]+=1; old[1]+=q; old[2]+=cost
expected={'Catalog':[['SKU','Region','Unit cents']]+catalog,'Orders':[['Order','SKU','Units','Line cents']]+order,
    'Totals':[['Region','Orders','Units','Total cents']]+[[r]+totals[r] for r in sorted(totals)]}
with zipfile.ZipFile(file) as z:
    read=lambda p:E.fromstring(z.read(p))
    wb=read('xl/workbook.xml'); rel=read('xl/_rels/workbook.xml.rels')
    dest=lambda p:p.lstrip('/') if p.startswith('/') else posixpath.normpath('xl/'+p)
    targets={r.get('Id'):dest(r.get('Target')) for r in rel}
    strings=[]
    def texts(n): return ''.join(t.text or '' for t in n.findall('.//{*}t'))
    for r in rel:
        if r.get('Type','').endswith('/sharedStrings'): strings=[texts(si) for si in read(targets[r.get('Id')])]
    counts={}
    for sh in wb.findall('./{*}sheets/{*}sheet'):
        name=sh.attrib['name']; data=expected[name]; rid=next(v for k,v in sh.attrib.items() if k.endswith('}id'))
        cells={chr(65+c)+str(i):v for i,row in enumerate(data,1) for c,v in enumerate(row)}
        cells['H1']='guard:'+name; actual={}
        for c in read(targets[rid]).findall('./{*}sheetData/{*}row/{*}c'):
            addr=c.attrib['r']; typ=c.get('t','n'); v=c.findtext('{*}v'); assert c.find('{*}f') is None,(name,addr,'formula')
            if typ=='inlineStr':v=texts(c)
            elif typ=='s':v=strings[int(v)]
            elif typ=='n' and v is not None:v=int(v)
            elif v is not None:raise AssertionError((name,addr,typ))
            if v not in (None,''):
                assert addr not in actual,(name,addr,'duplicate'); actual[addr]=v
        assert actual==cells,(name,[(k,actual.get(k),cells.get(k)) for k in actual.keys()|cells.keys() if actual.get(k)!=cells.get(k)][:8])
        counts[name]=len(actual)
    assert set(counts)==set(expected),counts
    print(json.dumps(counts))
`;

let host, stream, ended, observation;
let report={stage:"setup", scriptDriven:true, run, filename};
const nextLine = async () => { const x = await stream.next(); if(x.done) throw Error("Fixture host exited early"); return JSON.parse(x.value); };
try {
  host=spawn("powershell.exe",["-STA","-NoProfile","-EncodedCommand",psEncoded(hostSource)],{
    windowsHide:true,env:{...process.env,AF_BENCH_BOOK:file},stdio:["pipe","pipe","inherit"]});
  ended=new Promise((resolve,reject)=>{host.once("error",reject);host.once("exit",resolve)});
  stream=createInterface({input:host.stdout})[Symbol.asyncIterator]();
  assert.equal((await nextLine()).monitoring,true);
  await new Promise((resolve,reject) => { server.once("error",reject); server.listen(0,"127.0.0.1",resolve); });
  const url="http://127.0.0.1:" + server.address().port;
  const catalog=[];
  report.stage="Edge headless extraction";
  for(let p=0;p<2;p++){
    await call("browser_open",{url:url+"/source"+p});
    const env=parseResult(await call("browser_eval",{expression:"() => navigator.userAgent"}));
    assert.match(env,/Headless/i,"Edge was not running headlessly");
    for(let j=0;j<2;j++){
      const keys=Array.from({length:12},(_,k)=>sku(p*24+j*12+k+1));
      const out=parseResult(await call("browser_table_rows",{keys}));
      assert.equal(out.url,url+"/source"+p); assert.deepEqual(out.rows.map(r=>r[0]),keys);
      catalog.push(...out.rows.map(([s,g,c])=>[s,g,Number(c)]));
    }
  }
  await call("browser_close",{});
  const lineItems=fs.readFileSync(path.join(run,"orders.csv"),"utf8").trim().split(/\r?\n/).slice(1);
  const lookup=new Map(catalog.map(([s,g,c])=>[s,{g,c}]));
  const aggregate=new Map(), detail=[];
  for(const line of lineItems){
    const [id,s,qtext]=line.split(","); const q=Number(qtext); const {g,c}=lookup.get(s); const total=q*c;
    detail.push([id,s,q,total]); const sum=aggregate.get(g)||[0,0,0]; sum[0]++;sum[1]+=q;sum[2]+=total; aggregate.set(g,sum);
  }
  const tables={Catalog:[["SKU","Region","Unit cents"],...catalog],Orders:[["Order","SKU","Units","Line cents"],...detail],
    Totals:[["Region","Orders","Units","Total cents"],...Array.from(aggregate.keys()).sort().map(g=>[g,...aggregate.get(g)])]};
  report.stage="fresh cloaked WPS";
  host.stdin.write("prepare\n");
  const ready=await nextLine(); if(!ready.ready){observation=ready;throw Error(ready.error||"WPS not ready");}
  report.window={app:ready.app,cloaked:ready.cloaked,comVisible:ready.comVisible,minimized:ready.minimized};
  const write=(sheet,rows,extra={})=>call("computer_fill_table",{workbook:filename,sheet,target_window:ready.handle,start_cell:"A1",rows,save:true,...extra});
  report.stage="write / refusal checks";
  await assert.rejects(write("Missing",[["wrong sheet"]]),/工作表/);
  await assert.rejects(write("Catalog",[["already occupied"]],{start_cell:"H1"}),/已有数据/);
  await write("Catalog",tables.Catalog);
  await assert.rejects(write("Catalog",tables.Catalog),/已有数据/);
  await write("Orders",tables.Orders); await write("Totals",tables.Totals);
  report.stage="pre-write save refusal on read-only WPS workbook";
  const hash=()=>createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const savedHash=hash();
  host.stdin.write("readonly\n");
  const ro=await nextLine(); if(!ro.readonlyReady){observation=ro;throw Error(ro.error||"No read-only fixture");}
  assert.equal(ro.beforeEmpty,true); assert.equal(hash(),savedHash);
  await assert.rejects(write("Catalog",[["must not be written"]],{start_cell:"J1"}),/可写/);
  host.stdin.end("inspect\n");
  const after=await nextLine(); assert.equal(after.readonlyAfter,true); assert.equal(after.afterEmpty,true);
  observation=await nextLine(); assert.equal(await ended,0);
  assert.equal(hash(),savedHash); report.readOnlySaveRefusal={kind:"before_write",emptyCellBeforeAndAfter:"Catalog!J1",
    fileSha256Unchanged:savedHash,applicationSavedFlag:after.savedFlag};
  assert.ok(!observation.error,observation.error); assert.equal(observation.targetWasForeground,false);
  report.stage="independent saved-file oracle";
  const {stdout}=await execFile("py",["-3","-B","-c",oracle,run,file],{windowsHide:true,encoding:"utf8",timeout:30000});
  report.checkedCells=JSON.parse(stdout); report.stage="complete"; report.success=true;
} catch(e) {
  report.error=e.message; process.exitCode=1;
} finally {
  if(host && !host.stdin.writableEnded)host.stdin.end("close\n");
  if(host && !observation)try{observation=await nextLine();}catch{}
  if(ended)await ended;
  await manager.killAll(); if(server.listening)await new Promise(r=>server.close(r));
  report.observation=observation; report.calls=calls;
  fs.writeFileSync(path.join(run,"report.json"),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
}
