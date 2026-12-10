import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";

test("desktop task gives one operator time to finish successive successful actions", async (t) => {
  const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  t.after(() => server.close());
  const create = server.app.rooms.create.bind(server.app.rooms);
  let completed = false;
  server.app.rooms.create = async (input) => {
    const result = await create(input);
    const room = server.app.rooms.get(result.room_id);
    room.settings.watchdog_timeout_ms = 220;
    room.runnerFor = () => ({
      async run({ signal, onToolEvent }) {
        for (const tool of ["browser_snapshot", "computer_type", "computer_hotkey"]) {
          await new Promise(resolve => setTimeout(resolve, 95));
          signal.throwIfAborted();
          onToolEvent({ type: "tool_result", tool, error: false });
        }
        completed = true;
        return { text: "已保存表格", toolsUsed: ["computer_hotkey"] };
      },
      dispose() {},
    });
    return result;
  };
  const response = await fetch(server.url + "/api/workbench/tasks", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: "34567890123456789012345678901234", preset: "operate", prompt: "查资料并录入表格" }),
  });
  assert.equal(response.status, 201);
  const task = await response.json();
  assert.deepEqual(task.members, ["boss"]);
  const room = server.app.rooms.get(task.room_id);
  await room._queue;
  assert.ok(completed);
  assert.equal(room.settings.workbench.state, "ready");
});

test("workbench tasks bind a project, persist inputs and outputs, and reopen after acceptance", { timeout: 15000 }, async (t) => {
  const start = () => startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  let server = await start();
  t.after(() => server.close());
  const request = (path, method = "GET", body) => fetch(server.url + path, {
    method,
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });

  const createRoom = server.app.rooms.create.bind(server.app.rooms);
  const { promise: started, resolve: begin } = Promise.withResolvers();
  const { promise: released, resolve: finish } = Promise.withResolvers();
  t.after(() => finish());
  server.app.rooms.create = async (input) => {
    const created = await createRoom(input);
    const room = server.app.rooms.get(created.room_id);
    room.runnerFor = () => ({
      async run({ signal }) {
        begin();
        await Promise.race([released, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
        return { text: "文档已准备。", toolsUsed: [] };
      },
      dispose() {},
    });
    return created;
  };

  const projectId = server.app.store.getActiveProjectId();
  const payload = {
    request_id: "01020304050607080910111213141516",
    preset: "document",
    project_id: projectId,
    prompt: "撰写项目说明。",
    inputs: [{ name: "项目.txt", content: "项目名称：松枝。" }],
  };
  assert.equal((await request("/api/workbench/tasks", "POST", { ...payload, project_id: "missing" })).status, 404);
  assert.equal((await request("/api/workbench/tasks", "POST", { ...payload, inputs: [{ name: "../bad.txt", content: "x" }] })).status, 400);
  const created = await request("/api/workbench/tasks", "POST", payload);
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.project_id, projectId);
  assert.equal(task.settings.workbench.preset, "document");
  assert.deepEqual(task.members, ["boss", "writer", "librarian", "reviewer"]);

  const roomId = task.room_id;
  await started;
  const active = await (await request("/api/rooms")).json();
  assert.equal(active.rooms.find((room) => room.room_id === roomId)?.active_member_id, "boss");
  const duplicate = await request("/api/workbench/tasks", "POST", payload);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).room_id, roomId);
  assert.equal((await request(`/api/rooms/${roomId}/say`, "POST", { content: "重复发送" })).status, 409);
  assert.equal((await request(`/api/workbench/tasks/${roomId}/accept`, "POST")).status, 409);
  const { files } = await (await request(`/api/rooms/${roomId}/files`)).json();
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].tags, ["workbench-input"]);
  const source = await (await request(`/api/rooms/${roomId}/files/${files[0].file_id}`)).json();
  assert.equal(source.content, "项目名称：松枝。");

  const room = server.app.rooms.get(roomId);
  const output = await room.fileSpace.save({ name: "交接.md", content: "# 项目交接\n" });
  finish();
  await room._queue;
  assert.equal(room.settings.workbench.state, "ready");
  assert.equal(room.snapshot().active_member_id, null);
  const download = await request(`/api/workbench/tasks/${roomId}/artifacts/${output.file_id}/download`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.match(download.headers.get("content-disposition"), /%E4%BA%A4%E6%8E%A5\.md/);
  assert.equal(await download.text(), "# 项目交接\n");

  const accepted = await (await request(`/api/workbench/tasks/${roomId}/accept`, "POST")).json();
  assert.equal(accepted.settings.workbench.state, "accepted");
  await server.close();
  server = await start();
  const restored = await (await request(`/api/rooms/${roomId}`)).json();
  assert.equal(restored.settings.workbench.state, "accepted");
  assert.equal(restored.file_count, 2);
});
