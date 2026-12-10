import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { ComputerDriver, psEncoded } from "../src/automation/computer.js";

// The receiving windows report event coordinates independently of the driver.
const fixture = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  Add-Type -Name Display -Namespace Trial -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr SetThreadDpiAwarenessContext(System.IntPtr ctx);
    [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetDpiForWindow(System.IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hwnd,int cmd);'
  [void][Trial.Display]::SetThreadDpiAwarenessContext([IntPtr](-4))
  $forms = @()
  foreach ($screen in [Windows.Forms.Screen]::AllScreens) {
    $form = [Windows.Forms.Form]::new()
    $form.StartPosition = 'Manual'
    $form.Size = [Drawing.Size]::new(330,220)
    $form.Location = [Drawing.Point]::new($screen.WorkingArea.X + 100, $screen.WorkingArea.Y + 100)
    $form.Text = 'AgentFusion pointer verification'
    $form.TopMost = $true
    $form.Add_MouseDown({param($s,$e) $s.Capture=$true; $p=$s.PointToScreen($e.Location); [Console]::WriteLine("down $($p.X) $($p.Y)")})
    $form.Add_MouseUp({param($s,$e) $p=$s.PointToScreen($e.Location); [Console]::WriteLine("up $($p.X) $($p.Y)"); $s.Capture=$false})
    $form.Show()
    [void][Trial.Display]::ShowWindow($form.Handle,5)
    $p = $form.PointToScreen([Drawing.Point]::new(65,85))
    $b = $screen.Bounds
    [Console]::WriteLine((@{handle="hwnd:"+$form.Handle.ToInt64();x=$p.X;y=$p.Y;dpi=[Trial.Display]::GetDpiForWindow($form.Handle);bounds=@($b.X,$b.Y,$b.Width,$b.Height)} | ConvertTo-Json -Compress))
    $forms += $form
  }
  [Console]::WriteLine('ready')
  [Windows.Forms.Application]::Run()
`;
const proc = spawn("powershell.exe", ["-STA", "-NoProfile", "-EncodedCommand", psEncoded(fixture)], {windowsHide:true, stdio:["ignore","pipe","inherit"]});
const lines = createInterface({ input:proc.stdout })[Symbol.asyncIterator]();
async function line() {
  let timer;
  try {
    const result = await Promise.race([lines.next(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Desktop event timeout")), 8000); })]);
    assert.ok(!result.done, "Desktop fixture exited");
    return result.value;
  } finally { clearTimeout(timer); }
}
try {
  const screens = [];
  for (let next; (next = await line()) !== "ready";) screens.push(JSON.parse(next));
  console.log("Active screens:", JSON.stringify(screens.map(({dpi,bounds}) => ({dpi,bounds}))));
  assert.ok(screens.length);
  const driver = new ComputerDriver({remoteUrl:""});
  for (const [i, start] of screens.entries()) {
    await driver.click({x:start.x, y:start.y, target_window:start.handle});
    assert.equal(await line(), `down ${start.x} ${start.y}`);
    assert.equal(await line(), `up ${start.x} ${start.y}`);
    const next = screens[(i + 1) % screens.length];
    const end = {x:next.x + 40, y:next.y + 20};
    await driver.drag({from_x:start.x, from_y:start.y, to_x:end.x, to_y:end.y, target_window:start.handle});
    assert.equal(await line(), `down ${start.x} ${start.y}`);
    assert.equal(await line(), `up ${end.x} ${end.y}`);
    console.log("PASS click and drag", [start.x,start.y], [end.x,end.y]);
  }
  if (process.argv.includes("--require-mixed")) assert.ok(new Set(screens.map(s => s.dpi)).size >= 2, "Need two active monitors with different DPI");
} finally { proc.kill(); }
