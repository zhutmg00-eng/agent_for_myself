import { TEST_TEMP_DIR } from "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createWorkspaceDirectory, validateProjectDir } from "../src/projects.js";
import registerPicker from "../desktop/workspace-picker.cjs";
import { startServer } from "../src/api/server.js";

test("workspace names cannot change the parent, collide silently, or name a device", () => {
  const parent = fs.mkdtempSync(path.join(TEST_TEMP_DIR, "names-"));
  for (const prefix of ["..", "a/b", "a\\b", "?", "<", ":", "con.", "COM1.", "nul.", "a|"]) {
    for (const suffix of ["", ".信息", "0"]) {
      const name = prefix + suffix;
      if (/^\.\.[^/\\.]/.test(name) || name.startsWith("...信息")) continue;
      assert.throws(() => createWorkspaceDirectory(name, parent), /有效的工作区名称/, name);
    }
  }
  assert.throws(() => validateProjectDir("not/absolute"), /完整/);
  assert.throws(() => validateProjectDir(path.parse(TEST_TEMP_DIR).root), /整个磁盘/);
  for (const name of ["论文资料", "Task 25", "résumé.v2"]) {
    const created = createWorkspaceDirectory(name, parent);
    assert.equal(created.root_path, path.join(parent, name));
    fs.writeFileSync(path.join(created.root_path, "notes.txt"), "keep");
    assert.throws(() => createWorkspaceDirectory(name, parent), e => e.status === 409);
    assert.equal(fs.readFileSync(path.join(created.root_path, "notes.txt"), "utf8"), "keep");
  }
});

test("folder picker is cancellable and only opens from the workspace top frame", async () => {
  let pick; let count = 0;
  const mainFrame = { url: "http://127.0.0.1:9091/" }, sender = { mainFrame };
  const win = { webContents: sender, isDestroyed: () => false };
  registerPicker({ getWindow: () => win, getUrl: () => mainFrame.url, defaultPath: () => TEST_TEMP_DIR,
    ipcMain: { handle(channel, fn) { assert.equal(channel, "workspace:pick-folder"); pick = fn; } },
    dialog: { async showOpenDialog(owner, options) {
      assert.equal(owner, win); assert.deepEqual(options.properties, ["openDirectory"]); count++;
      return { canceled: true, filePaths: [] };
    } } });
  assert.equal(await pick({ sender, senderFrame: mainFrame }), null);
  await assert.rejects(pick({ sender, senderFrame: { url: mainFrame.url } }));
  assert.equal(count, 1);
});

test("real HTTP create, open, file access, restart, missing-folder switch and unlink", async () => {
  let server = await startServer({ port: 0, host: "127.0.0.1" });
  const req = (url, method = "GET", body) => fetch(server.url + url, {
    method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  });
  try {
    const name = "项目 2026", parent = fs.mkdtempSync(path.join(TEST_TEMP_DIR, "parent-"));
    const created = await req("/api/projects", "POST", { mode: "create", name, parent_path: parent });
    assert.equal(created.status, 201);
    const { project: p, active_project_id: active } = await created.json();
    assert.equal(active, p.id); assert.deepEqual(fs.readdirSync(p.root_path), []);
    assert.equal(p.root_path, path.join(parent, name));
    fs.writeFileSync(path.join(p.root_path, "说明.txt"), "这里是原文件");
    const duplicate = await req("/api/projects", "POST", { mode: "create", name, parent_path: parent });
    assert.equal(duplicate.status, 409);
    const reopenPath = process.platform === "win32" ? p.root_path.toUpperCase() : p.root_path;
    const reopened = await req("/api/projects", "POST", { root_path: reopenPath });
    assert.equal(reopened.status, 200); assert.equal((await reopened.json()).project.id, p.id);
    const defaultCreate = await req("/api/projects", "POST", { mode: "create", name: "默认位置测试" });
    assert.equal(defaultCreate.status, 201);
    const q = (await defaultCreate.json()).project;
    assert.equal(path.basename(q.root_path), "默认位置测试");
    await server.close(); server = await startServer({ port: 0, host: "127.0.0.1" });
    const state = await (await req("/api/projects")).json();
    assert.equal(state.active_project_id, q.id);
    assert.equal(state.projects.filter(row => row.id === p.id).length, 1);
    const file = await (await req(`/api/projects/${p.id}/file?path=${encodeURIComponent("说明.txt")}`)).json();
    assert.equal(file.content, "这里是原文件");
    fs.rmdirSync(q.root_path);
    assert.equal((await req(`/api/projects/${q.id}/activate`, "POST", {})).status, 400);
    assert.equal((await req(`/api/projects/${p.id}`, "DELETE")).status, 200);
    assert.equal(fs.readFileSync(path.join(p.root_path, "说明.txt"), "utf8"), "这里是原文件");
  } finally { await server.close(); }
});
