import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { startServer } from "../src/api/server.js";
import { fetchGatewayModels } from "../src/engine/runtime.js";
import { GATEWAY_URL } from "../src/config.js";

const MODEL = process.env.FUSION_FLASH_ROUTE || "workbuddy/deepseek-v4.1-flash";
test("Magpie Flash 4.1 completes a workbench document and reports measured request context", { timeout: 135000 }, async (t) => {
  assert.match(MODEL, /\/deepseek-v4\.1-flash$/i, "No substitutions outside Flash 4.1");
  const models = await fetchGatewayModels({ url: GATEWAY_URL, timeoutMs: 5000 });
  assert.ok(models.ok && models.models.some((model) => model.id === MODEL), `Magpie route unavailable: ${MODEL}`);
  process.env.FUSION_PI_ONLINE = "1";
  const server = await startServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await server.app.engine.setDefaultModel(MODEL);
  assert.equal(server.app.engine.defaultModel?.id, MODEL);
  for (const bot of server.app.store.listBots()) server.app.store.upsertBot({ ...bot, model: MODEL });

  const request = (endpoint, method = "GET", body) => fetch(server.url + endpoint, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const marker = `CANOPY-${randomUUID().slice(0, 8)}`;
  const project = server.app.store.getActiveProjectId();
  const created = await request("/api/workbench/tasks", "POST", {
    request_id: randomUUID().replaceAll("-", ""), preset: "document", project_id: project,
    prompt: "Read the attached source via room_file_read and deliver handoff.md in the shared room as Markdown. Include its exact reference code. Have a reviewer read the delivered file to check the code. Do not use the terminal or write to the project.",
    inputs: [{ name: "reference.txt", content: `Public demo reference code: ${marker}\n` }],
  });
  assert.equal(created.status, 201);
  const id = (await created.json()).room_id;
  const checkUntil = Date.now() + 110000;
  let snap, files, trace;
  while (Date.now() < checkUntil) {
    snap = await (await request(`/api/rooms/${id}`)).json();
    ({ files } = await (await request(`/api/rooms/${id}/files`)).json());
    trace = server.app.store.listEvents({ thread_id: `room:${id}`, limit: 6000 });
    if (!["queued", "running"].includes(snap.settings.workbench.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 850));
  }
  const report = await (await request(`/api/rooms/${id}/context`)).json();
  const invocations = trace.filter((e) => e.topic.endsWith(".tool_invoked"));
  for (const event of invocations) assert.doesNotMatch(event.payload.tool, /^(bash|powershell|write|edit)$/);
  const output = files.find((file) => !file.tags?.includes("workbench-input") && /handoff\.md$/.test(file.path || file.name));
  assert.ok(output, `No handoff.md; state=${snap.settings.workbench.state}; got ${JSON.stringify(files.map((f) => f.path || f.name))}`);
  assert.ok(invocations.some((event) => event.topic.startsWith("worker.reviewer.") && event.payload.tool === "room_file_read" && String(event.payload.args).includes(output.file_id)), "Reviewer must read the delivered file by id");
  const view = await (await request(`/api/rooms/${id}/files/${output.file_id}`)).json();
  assert.ok(view.content.includes(marker));
  assert.ok(report.cache.requests >= 3);
  assert.ok(report.members.every((member) => member.model === MODEL && member.input_tokens > 0));
  assert.ok(report.tool_calls.total > 0);
  console.log(JSON.stringify({ route: MODEL, state: snap.settings.workbench.state, report, tools: invocations.map(({ sender, payload }) => [sender, payload.tool]) }));
});
