import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ComputerDriver, psEncoded } from "../src/automation/computer.js";

// Run on an interactive Windows desktop. Only address the disposable form.
const title = "AgentFusion 窗口验收 " + process.pid;
const script = `
  $ErrorActionPreference = "Stop"
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -Name Display -Namespace Trial -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hwnd,int cmd);'
  $form = New-Object System.Windows.Forms.Form
  $form.Text = '${title}'
  $second = New-Object System.Windows.Forms.Form
  $second.Text = '${title}'
  $form.Add_Shown({
    [void][Trial.Display]::ShowWindow($form.Handle, 5)
    $second.Show()
    [void][Trial.Display]::ShowWindow($second.Handle,5)
    $form.WindowState='Minimized'
    [Console]::WriteLine("$($form.Handle.ToInt64()),$($second.Handle.ToInt64())")
  })
  [void]$form.ShowDialog()
`;
const form = spawn("powershell.exe", ["-STA", "-NoProfile", "-EncodedCommand", psEncoded(script)], {
  windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
});
try {
  const handles = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("窗口创建超时")), 10000);
    form.once("error", reject);
    form.stdout.once("data", (chunk) => { clearTimeout(timeout); resolve(chunk.toString().trim().split(",").map(h => "hwnd:" + h)); });
  });
  const driver = new ComputerDriver({ remoteUrl: "" });
  const { windows } = await driver.listWindows();
  assert.equal(handles.length, 2);
  assert.ok(handles.every(handle => windows.some(w => w.pid === form.pid && w.handle === handle && w.title === title)));
  await assert.rejects(() => driver.focusWindow(title), /匹配到多个窗口/);
  for (const handle of [handles[0], handles[1], handles[0]]) {
    assert.ok((await driver.focusWindow(handle)).focused.includes(title));
  }
  await assert.rejects(() => driver.type("should never enter", handles[1]), /失去焦点/);
  await assert.rejects(() => driver.focusWindow("absent-" + title), /未找到匹配窗口/);
  console.log("PASS minimized restore, three verified activations, duplicate titles, stale keyboard target and missing window");
} finally {
  form.kill();
}
