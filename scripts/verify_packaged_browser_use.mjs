import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PACKED_APP = path.resolve("dist/AgentFusion-win64/resources/app");
const browserModPath = path.join(PACKED_APP, "src", "automation", "browser.js");
const cdriveModPath = path.join(PACKED_APP, "src", "cdrive_guard.js");
assert.ok(fs.existsSync(browserModPath), `packaged browser.js exists: ${browserModPath}`);

// Isolate data root strictly off C: and strip PATH to verify zero global playwright-cli dependency
const sandboxRoot = path.join("D:\\能力测试\\temp\\fusion-browser-verify", `run-${process.pid}-${Date.now().toString(36)}`);
fs.mkdirSync(sandboxRoot, { recursive: true });
process.env.FUSION_DATA_ROOT = sandboxRoot;
const originalPath = process.env.PATH;
const sysRoot = process.env.SystemRoot || process.env.WINDIR || "";
process.env.PATH = sysRoot ? `${path.join(sysRoot, "System32")}${path.delimiter}${sysRoot}` : "";

const { BrowserManager, createBrowserTools } = await import(pathToFileURL(browserModPath).href);
const { isCDrivePath } = await import(pathToFileURL(cdriveModPath).href);

const fixtureHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Packaged Browser Use Fixture</title></head>
<body>
  <h1>AgentFusion 浏览器回归页</h1>
  <a href="/details" target="_blank">打开明细</a>
  <ul id="items"><li>项目 Alpha</li><li>项目 Beta</li></ul>
  <form id="f">
    <label for="note">验收备注</label>
    <input id="note" name="note" type="text" placeholder="输入备注">
    <button id="submit-btn" type="submit">提交验收</button>
  </form>
  <p id="status">READY</p>
  <script>
    document.getElementById("f").addEventListener("submit", (e) => {
      e.preventDefault();
      document.getElementById("status").textContent = "SUBMITTED: " + document.getElementById("note").value;
    });
  </script>
</body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(fixtureHtml);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const fixtureUrl = `http://127.0.0.1:${server.address().port}/fixture`;

const manager = new BrowserManager({ artifactsRoot: path.join(sandboxRoot, "artifacts") });
let allowed = false;
const tools = createBrowserTools({
  manager,
  sessionKey: "packed-e2e",
  botId: "coder",
  roomId: "r-packed",
  canUse: () => allowed,
});
const toolByName = Object.fromEntries(tools.map((t) => [t.name, t]));

try {
  // 1. Verify bundled playwright-cli resolution strictly inside packaged app (without global PATH)
  assert.ok(manager.entry, "bundled playwright-cli entry resolved with stripped PATH");
  assert.ok(
    path.resolve(manager.entry).toLowerCase().startsWith(PACKED_APP.toLowerCase()),
    `bundled playwright-cli resolves inside packaged app: ${manager.entry}`,
  );
  assert.equal(manager.channel, "msedge", "detects installed Windows Edge channel");

  const detectInfo = await manager.detect(true);
  assert.equal(detectInfo.available, true, `packaged BrowserManager.detect available (${detectInfo.reason || "ok"})`);

  // 2. Denied / unapproved member -> fails closed before invoking browser
  await assert.rejects(() => toolByName.browser_open.execute("deny-1", { url: fixtureUrl }), /权限|授权|开启/);
  assert.equal(manager.sessions.size, 0, "denied browser_open creates zero sessions");

  // 3. Approved member -> navigate, snapshot, fill form, click submit, verify DOM & off-C screenshot
  allowed = true;
  const openRes = await toolByName.browser_open.execute("ok-1", { url: fixtureUrl });
  assert.ok(openRes.content?.[0]?.text, "browser_open succeeded");

  const snapRes = await toolByName.browser_snapshot.execute("ok-2", {});
  const snapText = snapRes.content?.[0]?.text || "";
  assert.match(snapText, /项目 Alpha/, "snapshot captures page content");

  // Extract input and button refs from Playwright CLI snapshot (e.g. [ref=e7])
  const inputRef = snapText.match(/textbox[^\n]*\[ref=(e\d+)\]/i)?.[1];
  const btnRef = snapText.match(/button\s+"提交验收"[^\n]*\[ref=(e\d+)\]/i)?.[1];
  assert.ok(inputRef && btnRef, `found textbox (${inputRef}) and submit button (${btnRef}) refs in snapshot`);
  const scoped = await toolByName.browser_snapshot.execute("scope", { ref: btnRef, depth: 2, boxes: true });
  assert.match(scoped.content[0].text, /提交验收.*\[box=/);
  assert.doesNotMatch(scoped.content[0].text, /项目 Alpha/);
  const refreshed = await toolByName.browser_snapshot.execute("full-page", {});
  const linkRef = refreshed.content[0].text.match(/link "打开明细".*?\[ref=(e\d+)\]/)?.[1];
  assert.ok(linkRef);
  await toolByName.browser_click.execute("open-details", { ref: linkRef });
  const tabs = await toolByName.browser_tab_list.execute("tabs", {});
  assert.match(tabs.content[0].text, /\/details/);
  await toolByName.browser_tab_select.execute("details", { index: 1 });
  const details = await toolByName.browser_eval.execute("url", { expression: "() => location.pathname" });
  assert.match(details.content[0].text, /\/details/);
  await toolByName.browser_tab_select.execute("back", { index: 0 });

  const formPage = await toolByName.browser_snapshot.execute("form", {});
  const formText = formPage.content[0].text;
  await toolByName.browser_type.execute("ok-3", { ref: formText.match(/textbox[^\n]*\[ref=(e\d+)\]/)[1], text: "AgentFusion 验收通过" });
  await toolByName.browser_click.execute("ok-4", { ref: formText.match(/button "提交验收"[^\n]*\[ref=(e\d+)\]/)[1] });

  const evalRes = await toolByName.browser_eval.execute("ok-5", {
    expression: "() => document.getElementById('status').textContent",
  });
  assert.match(evalRes.content?.[0]?.text || "", /SUBMITTED: AgentFusion 验收通过/, "form submission updated live DOM");

  const shotRes = await toolByName.browser_screenshot.execute("ok-6", {});
  const shotName = shotRes.details?.filename;
  const shotFile = shotName ? path.join(sandboxRoot, "artifacts", shotName) : null;
  assert.ok(shotFile && fs.existsSync(shotFile), `screenshot file created: ${shotFile}`);
  assert.equal(isCDrivePath(shotFile), false, "screenshot saved strictly off C: drive");
  const header = fs.readFileSync(shotFile).subarray(0, 4);
  assert.deepEqual([...header], [0x89, 0x50, 0x4e, 0x47], "screenshot is valid PNG");
  assert.ok(shotRes.content?.some((b) => b.type === "image" && b.mimeType === "image/png"), "tool returns inline multimodal PNG block");

  // 4. Emergency kill switch -> terminates active sessions and blocks subsequent calls
  const killed = await manager.killAll();
  assert.equal(killed.emergencyStopped, true);
  assert.equal(manager.sessions.size, 0, "killAll clears active sessions");
  await assert.rejects(() => toolByName.browser_open.execute("kill-1", { url: fixtureUrl }), /急停|暂停|停止/);

  console.log(`PASS verify_packaged_browser_use (entry=${path.relative(PACKED_APP, manager.entry)}, channel=${manager.channel}, deny->approve->dom->form->png->killAll)`);
} finally {
  process.env.PATH = originalPath;
  await manager.killAll().catch(() => {});
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
}
