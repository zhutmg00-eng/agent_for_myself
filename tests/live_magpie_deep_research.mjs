import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { startServer } from "../src/api/server.js";
import { fetchGatewayModels } from "../src/engine/runtime.js";
import { GATEWAY_URL } from "../src/config.js";

const MODEL = process.env.FUSION_FLASH_ROUTE || "workbuddy/deepseek-v4.1-flash";

test("Magpie Flash 4.1 uses built-in Explore research to cite an attachment and deliver a checked report", { timeout: 140000 }, async (t) => {
  assert.match(MODEL, /\/deepseek-v4\.1-flash$/i, "No substitutions outside Flash 4.1");
  const models = await fetchGatewayModels({ url: GATEWAY_URL, timeoutMs: 5000 });
  assert.ok(models.ok && models.models.some((model) => model.id === MODEL), `Magpie route unavailable: ${MODEL}`);
  process.env.FUSION_PI_ONLINE = "1";
  const server = await startServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await server.app.engine.setDefaultModel(MODEL);
  assert.equal(server.app.engine.defaultModel?.id, MODEL);
  for (const bot of server.app.store.listBots()) server.app.store.upsertBot({ ...bot, model: MODEL });

  const request = (route, method = "GET", body) => fetch(server.url + route, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const marker = `GARDEN-${randomUUID().slice(0, 8)}`;
  const taskRes = await request("/api/workbench/tasks", "POST", {
    request_id: randomUUID().replaceAll("-", ""), preset: "research",
    prompt: "只根据两份附件调研社区花园试验。群主请明确分派给 explore 按各自 file_id 读取两份记录并简要指出差异和未解决问题，reviewer 核对依据，librarian 保存研究报告为 research.md。写出附件内的调查编号，逐条附两个来源 file_id。不联网，不调用终端，可以省略规划师。",
    inputs: [
      { name: "north.txt", content: `调查编号：${marker}。北区：2026 年单日观测，12 株有花。` },
      { name: "south.txt", content: "南区：2026 年单日观测，8 株有花。两区没有提供总株数，不能比较开花率。" },
    ],
  });
  assert.equal(taskRes.status, 201);
  const id = (await taskRes.json()).room_id;
  let snap, files;
  const until = Date.now() + 115000;
  while (Date.now() < until) {
    snap = await (await request(`/api/rooms/${id}`)).json();
    ({ files } = await (await request(`/api/rooms/${id}/files`)).json());
    if (!["queued", "running"].includes(snap.settings.workbench.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  const events = server.app.store.listEvents({ thread_id: `room:${id}`, limit: 6000 });
  const tools = events.filter((event) => event.topic.endsWith(".tool_invoked"));
  const refIds = files.filter((file) => file.tags?.includes("workbench-input")).map((file) => file.file_id);
  assert.equal(refIds.length, 2);
  for (const ref of refIds) {
    assert.ok(tools.some((event) => event.topic.startsWith("worker.explore.") && event.payload.tool === "room_file_read" && String(event.payload.args).includes(ref)),
      `Explore did not read attachment ${ref}`);
  }
  assert.ok(!tools.some((event) => /^(?:browser_|computer_|bash$|powershell$|write$|edit$)/.test(event.payload.tool)));
  const output = files.find((file) => !file.tags?.includes("workbench-input") && /research\.md$/i.test(file.path || file.name));
  assert.ok(output, `No research report; state=${snap.settings.workbench.state}; files=${JSON.stringify(files.map((f) => f.path || f.name))}`);
  const report = await (await request(`/api/rooms/${id}/files/${output.file_id}`)).json();
  assert.ok(report.content.includes(marker), "Missing exact evidence marker");
  for (const ref of refIds) assert.ok(report.content.includes(ref), `Missing attachment citation ${ref}`);
  assert.match(report.content, /未解决|待核实|无法|不宜/);
  const context = await (await request(`/api/rooms/${id}/context`)).json();
  assert.ok(context.members.some((member) => member.bot_id === "explore" && member.model === MODEL));
  console.log(JSON.stringify({ route: MODEL, state: snap.settings.workbench.state, tools: tools.map(({ sender, payload }) => [sender, payload.tool]) }));
});
