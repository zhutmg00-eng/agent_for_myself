
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { ComputerDriver, createComputerTools, psEncoded } from "../src/automation/computer.js";

const [file, progId = "Excel.Application"] = process.argv.slice(2);
if (process.platform !== "win32" || !file || !path.isAbsolute(file) || fs.existsSync(file) ||
    !["Excel.Application", "KET.Application"].includes(progId)) {
  throw new Error("Usage: node scripts/verify_spreadsheet_computer_use.mjs <new absolute .xlsx path> [Excel.Application|KET.Application]");
}
const host = spawn("powershell.exe", ["-STA","-NoProfile","-EncodedCommand",psEncoded(String.raw`
  $ErrorActionPreference='Stop'
  $ProgressPreference='SilentlyContinue'
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  $excel = New-Object -ComObject $env:AF_FIXTURE_PROGID
  $book=$null
  $saved=$null
  try {
    $book=$excel.Workbooks.Add()
    $guard=$book.Worksheets.Item(1)
    $guard.Name='Guard'
    $guard.Range('A1').Value2='untouched'
    $result=$book.Worksheets.Add()
    $result.Name='Result'
    [void]$guard.Activate()
    $file=$env:AF_FIXTURE_FILE
    $book.SaveAs($file,51)
    Add-Type -Name Root -Namespace Trial -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetAncestor(System.IntPtr hwnd,uint flag);'
    $excel.Visible=$true
    $root=[Trial.Root]::GetAncestor([IntPtr]([int64]$excel.Hwnd),2)
    [Console]::WriteLine("hwnd:"+$root.ToInt64())
    if ([Console]::ReadLine() -ne 'verify') { return }
    $book.Close($false)
    $book=$null
    $saved=$excel.Workbooks.Open($file,0,$true)
    $sheet=$saved.Worksheets.Item('Result')
    $cells=@('A1','B1','A2','B2','A3','B3') | ForEach-Object { $cell=$sheet.Range($_); @{value=$cell.Value2;formula=$cell.HasFormula} }
    $g=$saved.Worksheets.Item('Guard').Range('A1').Value2
    @{cells=$cells;guard=$g} | ConvertTo-Json -Compress -Depth 6
  } finally {
    if ($saved) { try { $saved.Close($false) } catch {} }
    if ($book) { $book.Close($false) }
  }
`)], { windowsHide:true, env:{...process.env,AF_FIXTURE_FILE:file,AF_FIXTURE_PROGID:progId}, stdio:["pipe","pipe","inherit"] });
const exited = new Promise((resolve, reject) => {host.once("exit", resolve); host.once("error", reject)});
const lines = createInterface({input:host.stdout})[Symbol.asyncIterator]();
const driver = new ComputerDriver({remoteUrl:""});
const tool = createComputerTools({driver,canUse:()=>true}).find(t=>t.name==="computer_fill_table");
const rows = [["状态码","官方英文名称"],[404,"Not Found"],[503,"=literal"]];
try {
  const handle = (await lines.next()).value;
  assert.match(handle, /^hwnd:[1-9]\d+$/);
  // When Office has not yet inserted itself into the running-object table,
  // this checks whether its live workbook can safely be matched at all.
  const request = {workbook:path.basename(file),sheet:"Result",target_window:handle,rows,save:true};
  await assert.rejects(() => tool.execute("missing-sheet",{...request,sheet:"No Such Sheet"}), /工作表/);
  await assert.rejects(() => tool.execute("occupied",{...request,sheet:"Guard"}), /已有数据/);
  const result = await tool.execute("write-valid",request);
  assert.equal(result.details.saved,true);
  await assert.rejects(() => tool.execute("duplicate",request), /已有数据/);
  host.stdin.end("verify\n");
  const reopened = JSON.parse((await lines.next()).value);
  assert.deepEqual(reopened.cells.map(c=>c.value), rows.flat());
  assert.ok(reopened.cells.every(c=>c.formula===false));
  assert.equal(reopened.guard,"untouched");
  assert.equal(await exited,0);
  console.log("PASS native spreadsheet tool: exact inactive sheet, refused wrong/occupied targets, literal formula text, reopened disk readback, untouched guard sheet.");
} finally {
  if (!host.stdin.writableEnded) host.stdin.end();
  await exited;
}
