import { test } from "node:test";
import assert from "node:assert/strict";
import { createToolAccuracyExtension, ToolLoopGuard } from "../src/engine/tool_accuracy.js";

test("repeated calls are blocked across model rounds, but fresh user prompts reset the guard", async () => {
  const callbacks = new Map();
  const metrics = [];
  createToolAccuracyExtension({ loopGuard: new ToolLoopGuard({ maxConsecutive: 2 }), onMetric: (m) => metrics.push(m) })(
    { on: (name, callback) => callbacks.set(name, callback) }
  );
  const call = { toolName: "room_file_read", input: { file_id: "file-123" } };
  await callbacks.get("agent_start")();
  assert.equal(await callbacks.get("tool_call")(call), undefined);
  await callbacks.get("tool_result")(call);
  await callbacks.get("turn_start")?.();
  assert.equal((await callbacks.get("tool_call")(call)).block, true);
  assert.equal(metrics.filter((m) => m.type === "loop_prevented").length, 1);
  await callbacks.get("agent_start")();
  assert.equal(await callbacks.get("tool_call")(call), undefined);
});
