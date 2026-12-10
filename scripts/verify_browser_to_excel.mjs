import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const [metadata, destination] = process.argv.slice(2);
if (!metadata || !destination || fs.existsSync(destination)) throw Error("Provide build-info.json and a new .xlsx path");
const modules = path.join(path.dirname(path.resolve(metadata)), "src", "automation");
const { BrowserManager, createBrowserTools } = await import(pathToFileURL(path.join(modules,"browser.js")));
const { ComputerDriver, createComputerTools, psEncoded } = await import(pathToFileURL(path.join(modules,"computer.js")));
const { isDesktopForegroundTool, withDesktopForeground } = await import(pathToFileURL(path.join(modules,"desktop-consent.js")));
if (process.env.AF_TEST_ALLOW_FOREGROUND !== "1") throw Error("This legacy native smoke uses real input. Set AF_TEST_ALLOW_FOREGROUND=1 only on a disposable test desktop. For background acceptance use verify_background_workflow.mjs.");
const build = JSON.parse(fs.readFileSync(metadata, "utf8"));
const fields = ["product", "version", "electron", "pi", "builtAt"];
const rows = fields.map(key => [key, String(build[key])]);
const server = http.createServer((_req, res) => {
  res.writeHead(200, {"Content-Type":"text/plain; charset=utf-8"});
  res.end(rows.map(([key,value]) => key + "=" + value).join("\n"));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const manager = new BrowserManager();
const canUse = () => true;
const tools = Object.fromEntries([
  ...createBrowserTools({manager, sessionKey:"excel-" + process.pid, canUse}),
  ...createComputerTools({driver:new ComputerDriver({remoteUrl:""}), canUse}),
].map(t => [t.name,t]));
let seq=0;
const call = (name, params) => {
  const id="legacy-fixture-"+(++seq);
  if(!isDesktopForegroundTool(name))return tools[name].execute(id,params);
  return withDesktopForeground({id,tool:name,input:params},()=>tools[name].execute(id,params));
};
// COM prepares an empty, uniquely named file and reads it back after the UI
// saves it. All report values enter Excel through Computer Use.
const script = `
  $ErrorActionPreference='Stop'
  $ProgressPreference='SilentlyContinue'
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  $excel = New-Object -ComObject Excel.Application
  $excel.DisplayAlerts=$false
  try {
    $book=$excel.Workbooks.Add()
    $sheet=$book.Worksheets.Item(1)
    $sheet.Name='Build'
    $sheet.Range('A1:A5').NumberFormat='@'
    $sheet.Columns.Item(1).ColumnWidth=55
    $file=$env:AF_TRIAL_WORKBOOK
    $book.SaveAs($file,51)
    $excel.Visible=$true
    Add-Type -Name ExcelWindow -Namespace Trial -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetAncestor(System.IntPtr hwnd,uint flag);'
    $root=[Trial.ExcelWindow]::GetAncestor([IntPtr]([int64]$excel.Hwnd),2)
    [void]$sheet.Range('A1').Select()
    [Console]::WriteLine("hwnd:"+$root.ToInt64())
    if ([Console]::ReadLine() -ne 'verify') { return }
    $book.Close($false)
    $saved=$excel.Workbooks.Open($file,0,$true)
    $values=@(1..5 | ForEach-Object { [string]$saved.Worksheets.Item(1).Cells.Item($_,1).Value2 })
    [Console]::WriteLine((ConvertTo-Json -InputObject $values -Compress))
    $saved.Close($false)
  } finally { $excel.Quit() }
`;
let host;
let finished;
try {
  await call("browser_open", {url:"http://127.0.0.1:" + server.address().port});
  const snapshot = (await call("browser_snapshot", {})).content[0].text;
  const values = fields.map(key => {
    const match = snapshot.match(new RegExp(key + "=([a-zA-Z0-9.:-]+)"));
    assert.ok(match, "Browser snapshot missing " + key);
    return key + "=" + match[1];
  });
  host = spawn("powershell.exe", ["-STA","-NoProfile","-EncodedCommand",psEncoded(script)], {
    windowsHide:true, env:{...process.env,AF_TRIAL_WORKBOOK:path.resolve(destination)}, stdio:["pipe","pipe","inherit"],
  });
  finished = new Promise(resolve => host.once("exit", resolve));
  const lines = createInterface({input:host.stdout})[Symbol.asyncIterator]();
  const handle = (await lines.next()).value;
  assert.match(handle, /^hwnd:\d+$/);
  const available = (await call("computer_list_windows", {})).details.windows;
  assert.ok(available.some(w => w.handle === handle), "Excel HWND absent: " + handle + ", spreadsheet windows: " +
    JSON.stringify(available.filter(w => /excel|et$/i.test(w.process)).map(w => w.handle)));
  await call("computer_focus_window", {query:handle});
  for (const text of values) {
    await call("computer_type", {text,target_window:handle});
    await call("computer_hotkey", {combo:"Enter",target_window:handle});
  }
  await call("computer_hotkey", {combo:"Ctrl+S",target_window:handle});
  host.stdin.end("verify\n");
  const saved = JSON.parse((await lines.next()).value);
  assert.deepEqual(saved, rows.map(([k,v]) => k + "=" + v));
  assert.equal(await finished, 0);
  console.log("PASS Edge snapshot → Excel foreground → keyboard entry → Ctrl+S → reopened values:", saved);
} finally {
  if (host && !host.stdin.writableEnded) host.stdin.end();
  if (finished) await finished;
  await manager.killAll();
  server.close();
}
