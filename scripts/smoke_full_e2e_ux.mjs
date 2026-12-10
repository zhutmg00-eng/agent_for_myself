import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "../tests/_helpers/env.mjs";
import { TEST_DATA_ROOT } from "../tests/_helpers/env.mjs";
import { startServer } from "../src/api/server.js";
import { chromium } from "playwright";

const outDir = process.env.AF_SMOKE_OUT ? path.resolve(process.env.AF_SMOKE_OUT) : null;
if (outDir) fs.mkdirSync(outDir, { recursive: true });

const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
const browser = await chromium.launch({ channel: "msedge", headless: true });

const longModelId = "custom/very-long-enterprise-reasoning-preview-2026-12-09-extended";
const deliverableName = "交付摘要报告-用于验证长文件名显示与下载.md";
const deliverableBody = "# 交付验收结论\n\n- 核对项：全部通过\n- 关键文件：保留完整\n";

try {
  // Register an extra ultra-long model in the runtime catalog for overflow testing.
  server.app.engine?.models?.push?.({
    id: longModelId,
    display_name: "Enterprise Reasoning Preview 2026 Ultra Extended Context",
    owned_by: "custom",
    context_length: 1_000_000,
    reasoning: true,
  });

  // Deterministic scripted runners for workbench tasks created during this E2E pass.
  const origRoomsCreate = server.app.rooms.create.bind(server.app.rooms);
  server.app.rooms.create = async (opts) => {
    const created = await origRoomsCreate(opts);
    const room = server.app.rooms.get(created?.room_id) || created;
    if (opts?.settings?.workbench && room) {
      room.runnerFor = (botId) => ({
        run: async ({ thinkingLevel }) => {
          if (botId === "boss") {
            await room.assignTask("coder", "生成交付摘要并申请执行验证命令", {
              id: "t_build",
              assignedBy: "boss",
              thinkingLevel: "high",
            });
            await room.assignTask("reviewer", "复核交付摘要并确认结论", {
              id: "t_review",
              dependsOn: ["t_build"],
              assignedBy: "boss",
              thinkingLevel: "low",
            });
            return { text: "已拆解任务：由工程师生成交付物并提交验证，随后由审查员复核。", ms: 15 };
          }
          if (botId === "coder") {
            assert.equal(thinkingLevel, "high", "coder receives coordinator-delegated high effort");
            const req = server.app.approval.request({
              tool: "bash",
              input: { command: "custom_release_check --scope=e2e" },
              ctx: { roomId: room.room_id, botId: "coder" },
              reason: "运行本地验证脚本以确认交付物完整性",
            });
            await server.app.events.publish({
              topic: "worker.coder.approval_requested",
              sender: "worker.coder",
              thread_id: `room:${room.room_id}`,
              payload: { request_id: req.id, tool: "bash", room_id: room.room_id },
            });
            const outcome = await server.app.approval.waitFor(req.id, { timeoutMs: 15_000 });
            await server.app.events.publish({
              topic: "worker.coder.approval_resolved",
              sender: "worker.coder",
              thread_id: `room:${room.room_id}`,
              payload: { request_id: req.id, outcome: outcome?.outcome || "deny" },
            });
            assert.equal(outcome?.outcome, "allow", "user approved bash command from UI");
            const saved = await room.fileSpace.save({
              name: deliverableName,
              content: deliverableBody,
              description: "端到端验收交付物",
              actor: "coder",
            });
            return {
              text: `验证通过，已保存交付物 \`${deliverableName}\`（file_id=${saved.file_id}）。`,
              toolResults: [{ name: "room_file_save", ok: true }],
              ms: 25,
            };
          }
          if (botId === "reviewer") {
            assert.equal(thinkingLevel, "low", "reviewer receives coordinator-delegated low effort");
            return {
              text: "已逐项复核交付摘要，字段完整且无冲突，可以验收。",
              toolResults: [{ name: "room_file_read", ok: true }],
              ms: 12,
            };
          }
          return { text: `${botId} 已完成。`, ms: 8 };
        },
      });
    }
    return created;
  };

  // 1. Desktop 125% DPI full keyboard + mouse workflow
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1.25,
    acceptDownloads: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(server.url);
  await page.locator(".task-home").waitFor();

  // Step A: Create new workspace with Chinese + spaces
  const workspaceName = "项目 验收 2026";
  await page.keyboard.press("Control+n");
  await page.locator("#task-prompt").fill("原项目草稿");
  await page.locator("#task-picker").setInputFiles({
    name: "原项目资料.txt", mimeType: "text/plain", buffer: Buffer.from("原项目"),
  });
  await page.getByText("原项目资料.txt", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".task-location").click();
  const projModal = page.locator("#project-modal");
  await projModal.waitFor();
  await projModal.locator("#proj-new").click();
  await projModal.locator("#proj-name").fill(workspaceName);
  await projModal.locator("#proj-submit").click();
  await projModal.waitFor({ state: "hidden" });
  await page.locator(".task-location").filter({ hasText: workspaceName }).waitFor();

  await page.keyboard.press("Control+n");
  assert.equal(await page.locator("#task-prompt").inputValue(), "");
  assert.equal(await page.locator("#task-inputs li").count(), 0);
  await page.keyboard.press("Escape");

  await page.locator(".task-location").click();
  await projModal.locator("[data-proj-use]").click();
  await projModal.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+n");
  assert.equal(await page.locator("#task-prompt").inputValue(), "原项目草稿");
  await page.getByText("原项目资料.txt", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".task-location").click();
  await projModal.locator("[data-proj-use]").click();
  await projModal.waitFor({ state: "hidden" });

  const createdDir = path.join(TEST_DATA_ROOT, "workspaces", workspaceName);
  assert.ok(fs.statSync(createdDir).isDirectory(), "created Chinese+spaces workspace folder on disk");
  const sentinelPath = path.join(createdDir, "保留原文件.txt");
  fs.writeFileSync(sentinelPath, "解绑工作区绝对不能删除此文件", "utf8");

  // Reload to verify active project persistence
  await page.reload();
  await page.locator(".task-location").filter({ hasText: workspaceName }).waitFor();

  // Step B: Launch workbench task via Ctrl+N keyboard shortcut + attach input + Ctrl+Enter
  await page.keyboard.press("Control+n");
  const composer = page.getByRole("dialog", { name: "发起任务" });
  const promptBox = composer.getByRole("textbox", { name: "任务描述" });
  await promptBox.waitFor();
  await composer.locator("#task-picker").setInputFiles({
    name: "需求说明.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("请生成交付摘要并完成审批与验收。"),
  });
  await composer.getByText("需求说明.txt", { exact: true }).waitFor();
  await promptBox.fill("端到端流程验证：生成交付摘要并通过审批验收");
  await promptBox.press("Control+Enter");

  // Step C: Task opens -> approval callout appears -> approve in Settings modal
  await page.getByRole("heading", { name: /端到端流程验证/ }).waitFor();
  const approvalBtn = page.locator(".task-approval-callout");
  await approvalBtn.waitFor({ timeout: 10_000 });
  await approvalBtn.click();

  const settingsModal = page.locator(".settings-modal");
  await settingsModal.waitFor();
  const apprRow = settingsModal.locator(".appr-row").filter({ hasText: "bash" }).first();
  await apprRow.waitFor();
  await apprRow.locator("details summary").click();
  await apprRow.locator("pre").filter({ hasText: "custom_release_check" }).waitFor();
  await apprRow.locator('[data-act="allow"]').click();
  await settingsModal.locator("[data-settings-close]").click();
  await settingsModal.waitFor({ state: "hidden" });

  // Step D: Watch progress, delegated efforts, and wait for ready state
  const acceptBtn = page.locator("[data-task-action=accept]");
  await acceptBtn.waitFor({ timeout: 12_000 });
  const panel = page.locator("#task-detail-panel");
  await panel.locator("[data-task-tab=progress]").click();
  await panel.locator(".task-steps li").filter({ hasText: "思考强度：高" }).waitFor();
  await panel.locator(".task-steps li").filter({ hasText: "思考强度：低" }).waitFor();
  if (outDir) await page.screenshot({ path: path.join(outDir, "e2e-progress.png"), animations: "disabled" });

  // Step E: Preview & download deliverable
  await panel.locator("[data-task-tab=files]").click();
  const artifactBtn = panel.locator(".task-artifact").filter({ hasText: deliverableName });
  await artifactBtn.waitFor();
  await artifactBtn.click();
  await page.locator(".modal").filter({ hasText: "交付验收结论" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "hidden" });

  const downloadLink = panel.locator("a[download]").first();
  const downloadHref = await downloadLink.getAttribute("href");
  assert.ok(downloadHref, "download link exists");
  const dlRes = await fetch(server.url + downloadHref);
  assert.equal(dlRes.status, 200);
  assert.equal(await dlRes.text(), deliverableBody, "downloaded deliverable matches saved content");

  // Step F: Accept task and verify persistence across reload
  await acceptBtn.click();
  await page.locator(".task-detail-meta .task-state.is-accepted").waitFor();
  await page.reload();
  await page.locator(".task-detail-meta .task-state.is-accepted").waitFor();

  // Step G: Return to workspace -> test empty/no-results search and clear-search recovery
  await page.locator("[data-task-action=home]").click();
  await page.locator(".task-home").waitFor();
  const searchInput = page.locator("#task-query");
  await searchInput.fill("完全不存在的检索词_xyz_999");
  await page.locator(".task-history-empty").filter({ hasText: "没有符合条件的任务" }).waitFor();
  await page.locator('[data-action="clear-search"]').click();
  await page.locator("[data-task]").filter({ hasText: "端到端流程验证" }).waitFor();

  // Confirming Chinese composition must leave search open. An immediate Enter
  // after editing must use the current query, even before the debounce fires.
  await page.locator("#btn-search").click();
  const globalSearch = page.locator("#search-input");
  await globalSearch.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.ok(await globalSearch.isVisible());
  await globalSearch.evaluate((input) => {
    input.value = "完全不存在_xyz";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await page.locator("#search-results .empty-mini").waitFor();
  await page.keyboard.press("Escape");

  // Step H: Settings -> Offline Memory single-retry & About -> Diagnostics
  await page.keyboard.press("Control+,");
  await settingsModal.waitFor();
  assert.equal(await settingsModal.locator('.settings-nav [data-tab="perf"]').count(), 0);
  let memoryReads = 0;
  await page.route("**/api/memory?*", (route) => {
    memoryReads++;
    return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"memory offline e2e"}' });
  });
  await settingsModal.locator('.settings-nav [data-tab="memory"]').click();
  await settingsModal.getByText(/memory offline e2e/).waitFor();
  await page.waitForTimeout(220);
  assert.equal(memoryReads, 1, "offline memory does not loop");
  await settingsModal.locator("#mem-refresh").click();
  await page.waitForTimeout(220);
  assert.equal(memoryReads, 2, "explicit refresh retries once");
  await page.unroute("**/api/memory?*");

  await settingsModal.locator('.settings-nav [data-tab="about"]').click();
  await settingsModal.locator("#about-diagnostics").click();
  await settingsModal.locator("#perf-refresh-btn").waitFor();
  assert.equal(await settingsModal.locator("#perf-iso-banner").count(), 0);
  await page.keyboard.press("Escape");
  await settingsModal.waitFor({ state: "hidden" });

  // Step I: Verify long model name renders without horizontal overflow in Settings & DM
  await page.locator("[data-workspace-bot=reviewer]").click();
  await page.locator(".dm-shell").waitFor();
  await page.locator("#dm-model .route-trigger").click();
  const modelPanel = page.locator("#dm-model-panel");
  await modelPanel.waitFor();
  await modelPanel.getByRole("option", { name: new RegExp("Enterprise Reasoning Preview") }).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no horizontal overflow with ultra-long model name");

  // Step J: Unbind project via confirmDialog -> verify disk files untouched!
  await page.locator("#btn-workspace").click();
  await page.locator(".task-location").click();
  await projModal.waitFor();
  await projModal.getByRole("button", { name: `移除 ${workspaceName}` }).click();
  await page.locator('[data-act="ok"]').click();
  await page.locator("#project-modal").waitFor();
  assert.equal(await page.locator(".modal-backdrop").count(), 1, "reopened project modal does not stack duplicate backdrops");
  await page.waitForFunction((targetName) => {
    const rows = Array.from(document.querySelectorAll("#project-modal .proj-row-name")).map((el) => el.textContent);
    return !rows.includes(targetName);
  }, workspaceName);
  assert.equal(fs.readFileSync(sentinelPath, "utf8"), "解绑工作区绝对不能删除此文件", "unbinding project never deletes disk files");
  await page.keyboard.press("Escape");
  await page.locator("#project-modal").waitFor({ state: "hidden" });

  // Step K: Disconnected state resilience check
  await page.route("**/api/events*", (route) => route.abort("failed"));
  await page.evaluate(async () => {
    const store = await import("/static/js/store.js");
    store.state.connected = false;
    store.state.connecting = false;
    store.emit();
  });
  await page.locator("#conn-pill.bad").waitFor();
  await page.locator("#conn-text").filter({ hasText: "本地服务离线" }).waitFor();
  if (outDir) await page.screenshot({ path: path.join(outDir, "e2e-disconnected.png"), animations: "disabled" });

  assert.deepEqual(errors, [], "zero uncaught renderer errors in desktop 125% E2E");
  await context.close();

  // 2. Verify 150% DPI scaling & 390px touch reduced-motion viewports
  for (const cfg of [
    { label: "dpi150-dark", width: 1024, height: 640, dpr: 1.5, theme: "dark", motion: "no-preference", touch: false },
    { label: "touch390-dark-reduce", width: 390, height: 844, dpr: 2, theme: "dark", motion: "reduce", touch: true },
  ]) {
    const ctx = await browser.newContext({
      viewport: { width: cfg.width, height: cfg.height },
      deviceScaleFactor: cfg.dpr,
      reducedMotion: cfg.motion,
      hasTouch: cfg.touch,
    });
    const p = await ctx.newPage();
    const errs = [];
    p.on("pageerror", (e) => errs.push(e.message));
    await p.goto(server.url);
    await p.locator(".task-home").waitFor();
    if (cfg.theme === "dark") await p.locator("#btn-theme-toggle").click();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${cfg.label} no horizontal overflow`);
    // Keyboard focus traversal smoke
    await p.keyboard.press("Tab");
    assert.ok(await p.evaluate(() => document.activeElement && document.activeElement !== document.body), `${cfg.label} keyboard focus visible`);
    if (outDir) await p.screenshot({ path: path.join(outDir, `e2e-${cfg.label}.png`), animations: "disabled" });
    assert.deepEqual(errs, [], `${cfg.label} zero page errors`);
    await ctx.close();
  }

  console.log("PASS full_e2e_ux (create->task->approve->progress->preview/download->accept->search->settings->long-model->unbind->disconnect->125%/150%/390px)");
} finally {
  await browser.close();
  await server.close();
}
