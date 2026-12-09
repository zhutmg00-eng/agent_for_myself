import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron } from "playwright";
import { electronDist, DIRS } from "../src/config.js";
import { buildIsolatedChildEnvFromDirs, assertNotC } from "../src/cdrive_guard.js";

const OLD_APP_MAIN = "D:\\能力测试\\AgentFusion-桌面版本\\AgentFusion-协作版-20261209\\resources\\app\\desktop\\main.cjs";
const NEW_APP_MAIN = path.resolve("dist/AgentFusion-win64/resources/app/desktop/main.cjs");

assert.ok(fs.existsSync(OLD_APP_MAIN), `previous desktop build exists: ${OLD_APP_MAIN}`);
assert.ok(fs.existsSync(NEW_APP_MAIN), `new portable build exists: ${NEW_APP_MAIN}`);

const dist = electronDist();
assert.ok(dist, "Set FUSION_ELECTRON_DIST to local Electron runtime");
const exe = path.join(dist, "electron.exe");

const sandboxRoot = assertNotC(
  path.join("D:\\能力测试\\temp\\fusion-upgrade-verify", `run-${process.pid}-${Date.now().toString(36)}`),
  "upgrade verification sandbox",
);
fs.mkdirSync(sandboxRoot, { recursive: true });

const liveDataRoot = path.join(sandboxRoot, "data-live");
const rollbackDataRoot = path.join(sandboxRoot, "data-rollback-backup");
const projectDir = path.join(sandboxRoot, "项目 升级验收 2026");
fs.mkdirSync(liveDataRoot, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });
const sentinelFile = path.join(projectDir, "重要源码.txt");
const sentinelBody = "升级与解绑绝不能删除或篡改此源码文件 — 20261209\n";
fs.writeFileSync(sentinelFile, sentinelBody, "utf8");

function makeStub(name, mainEntry) {
  const stubPath = path.join(sandboxRoot, name);
  fs.writeFileSync(
    stubPath,
    `
    const { app } = require("electron");
    app.on("browser-window-created", (_, w) => { w.show = () => {}; w.focus = () => {}; });
    require(${JSON.stringify(mainEntry)});
    `,
    "utf8",
  );
  return stubPath;
}

async function launchHiddenApp(mainEntry, dataRoot, port, tag) {
  const stub = makeStub(`stub-${tag}.cjs`, mainEntry);
  const isolatedEnv = buildIsolatedChildEnvFromDirs(
    {
      ...DIRS,
      dataRoot,
      data: path.join(dataRoot, "data"),
      workspace: path.join(dataRoot, "workspace"),
      temp: path.join(dataRoot, "temp"),
      tmp: path.join(dataRoot, "temp"),
      cache: path.join(dataRoot, "cache"),
      logs: path.join(dataRoot, "logs"),
    },
    { stripElectronRunAsNode: true },
  );
  const electron = await _electron.launch({
    executablePath: exe,
    args: [stub, "--data-root", dataRoot],
    env: {
      ...isolatedEnv,
      FUSION_DATA_ROOT: dataRoot,
      FUSION_SINGLE_INSTANCE: "0",
      FUSION_PORT: String(port),
      FUSION_DEBUG: "0",
    },
  });
  const page = await electron.firstWindow();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/, { timeout: 45_000 });
  const origin = new URL(page.url()).origin;
  return { electron, page, origin, pageErrors };
}

try {
  // Phase 1: Seed realistic user data inside the ACTUAL previous build (20261209)
  let seededProjectId = "";
  let seededRoomId = "";
  let seededFileId = "";
  {
    const { electron, origin, pageErrors } = await launchHiddenApp(OLD_APP_MAIN, liveDataRoot, 19841, "old-seed");
    try {
      const projRes = await fetch(`${origin}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "项目 升级验收 2026", root_path: projectDir, activate: true }),
      });
      assert.ok(projRes.ok, `old build POST /api/projects: ${projRes.status}`);
      const projJson = await projRes.json();
      seededProjectId = projJson.project?.id || projJson.id;
      assert.ok(seededProjectId, "seeded project id");

      const botRes = await fetch(`${origin}/api/bots/reviewer`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thinking_level: "high" }),
      });
      assert.ok(botRes.ok, `old build PUT /api/bots/reviewer: ${botRes.status}`);

      const roomRes = await fetch(`${origin}/api/rooms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "旧版协作群聊记录",
          owner_id: "boss",
          members: ["boss", "coder", "reviewer"],
          project_id: seededProjectId,
        }),
      });
      assert.ok(roomRes.ok, `old build POST /api/rooms: ${roomRes.status}`);
      const roomJson = await roomRes.json();
      seededRoomId = roomJson.room_id || roomJson.room?.room_id;
      assert.ok(seededRoomId, "seeded room id");

      assert.deepEqual(pageErrors, [], "old build boots cleanly without pageerror");
    } finally {
      await electron.close();
    }
  }

  // Seed persisted room history, room deliverable file, and DM history directly into the old build's DB & room space
  seededFileId = "oldf1234";
  {
    const db = new DatabaseSync(path.join(liveDataRoot, "data", "fusion.db"));
    try {
      const now = new Date().toISOString();
      db.prepare("INSERT INTO room_messages(room_id, seq, speaker, content, kind, ts) VALUES(?, 1, 'user', '旧版任务需求记录', 'message', ?)").run(seededRoomId, now);
      db.prepare("INSERT INTO room_messages(room_id, seq, speaker, content, kind, ts) VALUES(?, 2, 'coder', '旧版工程师已完成初稿并落盘。', 'message', ?)").run(seededRoomId, now);
      db.prepare("INSERT INTO room_files(room_id, file_id, path, description, tags_json, updated_at) VALUES(?, ?, '旧版交付物.md', '升级前保存', '[\"deliverable\"]', ?)").run(seededRoomId, seededFileId, now);
      db.prepare("INSERT INTO dm_messages(bot_id, speaker, content, tools_json, telemetry_json, model, project_id, ts) VALUES('reviewer', 'user', '旧版私聊复核记录', '[]', '{}', 'deepseek/deepseek-v4.1-flash', ?, ?)").run(seededProjectId, now);
      db.prepare("INSERT INTO dm_messages(bot_id, speaker, content, tools_json, telemetry_json, model, project_id, ts) VALUES('reviewer', 'reviewer', '旧版私聊结论：保留完整。', '[]', '{}', 'deepseek/deepseek-v4.1-flash', ?, ?)").run(seededProjectId, now);
    } finally {
      db.close();
    }
    const roomFileDir = path.join(liveDataRoot, "rooms", seededRoomId, "files");
    fs.mkdirSync(roomFileDir, { recursive: true });
    fs.writeFileSync(path.join(roomFileDir, "旧版交付物.md"), "# 旧版交付结论\n保留完整。\n", "utf8");
  }

  // Phase 2: Snapshot liveDataRoot to rollbackDataRoot BEFORE running the new build
  fs.cpSync(liveDataRoot, rollbackDataRoot, { recursive: true });
  assert.ok(fs.existsSync(path.join(rollbackDataRoot, "data", "fusion.db")), "backup DB exists");

  // Phase 3: Launch NEW portable build directly against the old data directory
  {
    const { electron, page, origin, pageErrors } = await launchHiddenApp(NEW_APP_MAIN, liveDataRoot, 19842, "new-upgrade");
    try {
      await page.locator(".task-home").waitFor({ timeout: 15_000 });
      await page.locator(".task-location").filter({ hasText: "项目 升级验收 2026" }).waitFor({ timeout: 10_000 });

      const projectsData = await (await fetch(`${origin}/api/projects`)).json();
      assert.equal(projectsData.active_project_id, seededProjectId, "active project preserved across upgrade");
      assert.equal(
        projectsData.projects.find((p) => p.id === seededProjectId)?.root_path,
        projectDir,
        "Chinese+spaces project path preserved across upgrade",
      );

      const reviewer = await (await fetch(`${origin}/api/bots/reviewer`)).json();
      assert.equal(reviewer.thinking_level, "high", "bot thinking_level override preserved across upgrade");

      const roomsData = await (await fetch(`${origin}/api/rooms`)).json();
      const restoredRoom = (roomsData.rooms || []).find((r) => r.room_id === seededRoomId);
      assert.ok(restoredRoom, "old room preserved across upgrade");
      assert.equal(restoredRoom.title, "旧版协作群聊记录");

      const fileContentRes = await fetch(`${origin}/api/rooms/${seededRoomId}/files/${seededFileId}`);
      assert.equal(fileContentRes.status, 200);
      const fileData = await fileContentRes.json();
      assert.match(String(fileData.content || ""), /旧版交付结论/, "old room deliverable content preserved");

      const msgData = await (await fetch(`${origin}/api/rooms/${seededRoomId}/messages`)).json();
      assert.equal((msgData.messages || []).length, 2, "old room messages preserved across upgrade");
      assert.match(String(msgData.messages[1]?.content || ""), /旧版工程师已完成初稿/);

      const dmData = await (await fetch(`${origin}/api/dm/reviewer/messages`)).json();
      assert.equal((dmData.messages || []).length, 2, "old DM history preserved across upgrade");
      assert.match(String(dmData.messages[1]?.content || ""), /旧版私聊结论/);

      // Create a new workspace via new build UI, then unbind the old project and confirm disk sentinel untouched
      await page.locator(".task-location").click();
      const modal = page.locator("#project-modal");
      await modal.waitFor();
      await modal.locator("#proj-new").click();
      await modal.locator("#proj-name").fill("升级后新建工作区");
      await modal.locator("#proj-submit").click();
      await modal.waitFor({ state: "hidden" });
      await page.locator(".task-location").filter({ hasText: "升级后新建工作区" }).waitFor();

      await page.locator(".task-location").click();
      await modal.waitFor();
      await modal.getByRole("button", { name: "移除 项目 升级验收 2026" }).click();
      await page.locator('[data-act="ok"]').click();
      await page.locator("#project-modal").waitFor();
      assert.equal(fs.readFileSync(sentinelFile, "utf8"), sentinelBody, "unbinding upgraded project never deletes disk files");
      assert.deepEqual(pageErrors, [], "zero renderer page errors during upgrade pass");
    } finally {
      await electron.close();
    }
  }

  // Verify SQLite schema migration applied idx_notices_pending_room on the upgraded DB
  {
    const db = new DatabaseSync(path.join(liveDataRoot, "data", "fusion.db"));
    try {
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_notices_pending_room'").get();
      assert.equal(idx?.name, "idx_notices_pending_room", "SQLite partial notice index migrated on old DB");
    } finally {
      db.close();
    }
  }

  // Phase 3b: Second restart of NEW build confirms upgraded state + new workspace persist across restarts
  {
    const { electron, page, pageErrors } = await launchHiddenApp(NEW_APP_MAIN, liveDataRoot, 19843, "new-restart");
    try {
      await page.locator(".task-home").waitFor({ timeout: 15_000 });
      await page.locator(".task-location").filter({ hasText: "升级后新建工作区" }).waitFor({ timeout: 10_000 });
      assert.deepEqual(pageErrors, [], "zero renderer page errors after restart");
    } finally {
      await electron.close();
    }
  }

  // Phase 4: Rollback verification — previous build boots cleanly against pre-upgrade backup
  {
    const { electron, origin, pageErrors } = await launchHiddenApp(OLD_APP_MAIN, rollbackDataRoot, 19844, "old-rollback");
    try {
      const projectsData = await (await fetch(`${origin}/api/projects`)).json();
      assert.equal(projectsData.active_project_id, seededProjectId, "rollback backup retains original active project");
      const roomsData = await (await fetch(`${origin}/api/rooms`)).json();
      assert.ok((roomsData.rooms || []).some((r) => r.room_id === seededRoomId), "rollback backup retains original room");
      assert.deepEqual(pageErrors, [], "rollback build boots cleanly");
    } finally {
      await electron.close();
    }
  }

  console.log("PASS verify_upgrade_and_rollback (old 20261209 -> backup -> new portable upgrade -> SQLite migration -> restart -> unbind safe -> rollback verified)");
} finally {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
}
