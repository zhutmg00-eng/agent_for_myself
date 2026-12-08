import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";
import { DIRS } from "../src/config.js";
import { createSkills } from "../src/skills.js";
import { BotRunner } from "../src/engine/bot.js";

test("Deep Research is bundled and upgrades existing researcher sessions without replacing custom data", (t) => {
  const builtIn = createSkills({ seed: false }).get("deep-research");
  assert.equal(builtIn?.license, "Apache-2.0");
  assert.equal(builtIn.disable_model_invocation, true);
  assert.match(builtIn.body, /未解决问题/);
  assert.ok(fs.existsSync(path.join(builtIn.dir, "NOTICE.md")));
  assert.ok(fs.existsSync(path.join(builtIn.dir, "LICENSE")));

  const custom = path.join(DIRS.skills, "deep-research");
  const packageFile = path.join(custom, "SKILL.md");
  fs.mkdirSync(custom, { recursive: true });
  const contents = "---\nname: deep-research\ndescription: 本地保留版本\n---\n\n不要覆盖我的技能。\n";
  fs.writeFileSync(packageFile, contents, "utf8");
  t.after(() => fs.unlinkSync(packageFile));

  const registry = createSkills();
  assert.equal(registry.get("deep-research").description, "本地保留版本");
  assert.equal(fs.readFileSync(packageFile, "utf8"), contents);

  const legacy = { id: "explore", archetype: "explore", system_prompt: "保留旧角色设置", skills: ["research-brief"] };
  const role = new BotRunner({ bot: legacy, skills: registry });
  const prompt = role.buildPersona();
  assert.match(prompt, /^保留旧角色设置/);
  assert.match(prompt, /内置深度调研流程/);
  assert.match(prompt, /没有可用工具时明确说明未联网/);
  assert.doesNotMatch(prompt, /不要覆盖我的技能/);
  assert.deepEqual(legacy.skills, ["research-brief"]);
  assert.equal(new BotRunner({ bot: legacy, disabledToolsets: ["skills"] }).buildPersona(), legacy.system_prompt);
  assert.equal(new BotRunner({ bot: { ...legacy, id: "writer", archetype: "writer" } }).buildPersona(), legacy.system_prompt);
});

test("Deep Research workbench preset starts the actual Explore role with attachment tools, not browser or shell access", { timeout: 15000 }, async (t) => {
  const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  t.after(() => server.close());
  const create = server.app.rooms.create.bind(server.app.rooms);
  server.app.rooms.create = async (input) => {
    const created = await create(input);
    server.app.rooms.get(created.room_id).enqueueRound = () => {};
    return created;
  };
  const ui = await (await fetch(server.url + "/static/js/views/workspace.js")).text();
  assert.match(ui, /research: \{ label: "深度调研"/);
  const skills = await (await fetch(server.url + "/api/skills")).json();
  assert.ok(skills.skills.some((skill) => skill.name === "deep-research"));
  const res = await fetch(server.url + "/api/workbench/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      request_id: "29020304050607080910111213141516",
      preset: "research",
      prompt: "根据附件调查园艺实验的结果。",
      inputs: [{ name: "实验.txt", content: "记录日期和测量值。" }],
    }),
  });
  assert.equal(res.status, 201);
  const task = await res.json();
  assert.equal(task.settings.workbench.preset, "research");
  assert.deepEqual(task.members, ["boss", "explore", "planner", "reviewer", "librarian"]);
  assert.deepEqual(task.settings.disabled_toolsets, ["exec", "file_write"]);
  const room = server.app.rooms.get(task.room_id);
  const runner = room.runnerFor("explore");
  const names = runner.activeToolNames();
  assert.match(runner.buildPersona(), /内置深度调研流程/);
  assert.ok(names.includes("room_file_read"));
  assert.ok(names.includes("skill_invoke"));
  assert.ok(!names.some((name) => /^(?:browser_|computer_|bash$|powershell$|edit$|write$|room_assign_task$)/.test(name)));
  assert.ok(room.runnerFor("librarian").activeToolNames().includes("room_file_save"));
});
