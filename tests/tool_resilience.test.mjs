import { TEST_DATA_ROOT, TEST_TEMP_DIR } from "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { localFind, localGrep, expandBraces, compileGlobMatcher } from "../src/engine/local_search.js";
import { repairToolArguments, enrichToolError, enhanceSessionToolAccuracy } from "../src/engine/tool_accuracy.js";
import { createEngine } from "../src/engine/runtime.js";
import { BotRunner } from "../src/engine/bot.js";

function makeFixtureTree() {
  const dir = fs.mkdtempSync(path.join(TEST_TEMP_DIR, "实习 调研-"));
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sub", "deep"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(dir, "ignored_dir"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored_dir/\n*.secret\n", "utf8");
  fs.writeFileSync(path.join(dir, "docs", "brief.md"), "# 调研简报\n第一行：可达科技\n第二行：其他内容\n第三行：智灵方案\n", "utf8");
  fs.writeFileSync(path.join(dir, "sub", "deep", "notes.txt"), "普通记录\n可达|智灵 关键词测试\n", "utf8");
  fs.writeFileSync(path.join(dir, "sub", "report.docx"), "fake-docx-header", "utf8");
  fs.writeFileSync(path.join(dir, "sub", "draft.secret"), "可达 应该被 gitignore 忽略", "utf8");
  fs.writeFileSync(path.join(dir, "ignored_dir", "skip.md"), "可达 应该被 gitignore 忽略", "utf8");
  fs.writeFileSync(path.join(dir, "node_modules", "pkg", "mod.txt"), "可达 应该被 node_modules 忽略", "utf8");
  fs.writeFileSync(path.join(dir, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x61, 0x62]));
  return dir;
}

test("localFind supports brace globs, Chinese+spaces paths, .gitignore, and limit without fd binary", async () => {
  const dir = makeFixtureTree();
  assert.deepEqual(expandBraces("**/*.{md,pdf,docx,txt}"), ["**/*.md", "**/*.pdf", "**/*.docx", "**/*.txt"]);
  assert.equal(compileGlobMatcher("*.md")("docs/brief.md"), true);

  const res = await localFind({ pattern: "**/*.{md,pdf,docx,txt}", path: dir, limit: 50 });
  const text = res.content[0].text;
  assert.match(text, /docs\/brief\.md/);
  assert.match(text, /sub\/deep\/notes\.txt/);
  assert.match(text, /sub\/report\.docx/);
  assert.ok(!text.includes("ignored_dir"), "respects .gitignore directory");
  assert.ok(!text.includes("draft.secret"), "respects .gitignore extension");
  assert.ok(!text.includes("node_modules"), "skips node_modules");

  const empty = await localFind({ pattern: "**/*.rs", path: dir, limit: 10 });
  assert.equal(empty.content[0].text, "No files found matching pattern");
});

test("nested ignore rules use their own directory as the anchor for find and grep", async () => {
  const dir = makeFixtureTree();
  fs.writeFileSync(path.join(dir, "sub", ".gitignore"), "/item.txt\ndeep/private.txt\n");
  for (const name of ["sub/item.txt", "sub/deep/private.txt", "sub/deep/item.txt", "docs/item.txt"]) {
    fs.writeFileSync(path.join(dir, name), "nested-marker");
  }
  for (const result of [
    await localFind({ pattern: "*.txt", path: dir }),
    await localGrep({ pattern: "nested-marker", path: dir }),
  ]) {
    const output = result.content[0].text;
    assert.match(output, /sub\/deep\/item\.txt/);
    assert.match(output, /docs\/item\.txt/);
    assert.doesNotMatch(output, /sub\/(item|deep\/private)\.txt/);
  }
});

test("localGrep supports regex, CJK alternation, context, glob filter, skips binary/gitignore, and falls back to literal on invalid regex", async () => {
  const dir = makeFixtureTree();

  const res = await localGrep({ pattern: "可达|智灵", path: dir, limit: 20 });
  const text = res.content[0].text;
  assert.match(text, /docs\/brief\.md:2: 第一行：可达科技/);
  assert.match(text, /docs\/brief\.md:4: 第三行：智灵方案/);
  assert.match(text, /sub\/deep\/notes\.txt:2:/);
  assert.ok(!text.includes("ignored_dir") && !text.includes("node_modules") && !text.includes("draft.secret"));

  // Glob + context filter
  const mdOnly = await localGrep({ pattern: "智灵", path: dir, glob: "**/*.md", context: 1, limit: 10 });
  assert.match(mdOnly.content[0].text, /docs\/brief\.md-3- 第二行：其他内容/);
  assert.match(mdOnly.content[0].text, /docs\/brief\.md:4: 第三行：智灵方案/);
  assert.ok(!mdOnly.content[0].text.includes("notes.txt"));

  // Malformed regex falls back to literal search instead of failing the tool call
  const badRegex = await localGrep({ pattern: "可达|智灵 (", path: dir, limit: 10 });
  assert.match(badRegex.content[0].text, /searched as literal text/);
});

test("repairToolArguments normalizes quoted paths, room/memory/skill aliases, csv<->array coercions, bounds, and redundant room_id", () => {
  // Quoted path with spaces
  const qPath = repairToolArguments("read", { path: ' "D:\\AgentFusion\\实习 调研\\brief.md" ', offset: 0, limit: -5 });
  assert.equal(qPath.args.path, "D:\\AgentFusion\\实习 调研\\brief.md");
  assert.equal(qPath.args.offset, 1);
  assert.equal(qPath.args.limit, undefined);

  // room_assign_task aliases + array_to_csv
  const assignSchema = {
    type: "object",
    additionalProperties: false,
    required: ["member", "task"],
    properties: {
      member: { type: "string" },
      task: { type: "string" },
      depends_on: { type: "string" },
      write_scope: { type: "string" },
    },
  };
  const assigned = repairToolArguments(
    "room_assign_task",
    { bot_id: "coder", instruction: "写代码", depends_on: ["t1", "t2"], write_scope: ["src/a.js", "src/b.js"], room_id: "r1" },
    assignSchema,
  );
  assert.deepEqual(assigned.args, {
    member: "coder",
    task: "写代码",
    depends_on: "t1, t2",
    write_scope: "src/a.js, src/b.js",
  });

  // room_file_save aliases + csv_to_array tags
  const saveSchema = {
    type: "object",
    additionalProperties: false,
    required: ["name", "content"],
    properties: {
      name: { type: "string" },
      content: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
    },
  };
  const saved = repairToolArguments(
    "room_file_save",
    { filename: "report.md", text: "# hi", tags: "draft, summary", room_id: "r1" },
    saveSchema,
  );
  assert.deepEqual(saved.args, { name: "report.md", content: "# hi", tags: ["draft", "summary"] });

  // room_file_read stringified out-of-range line_count & aliases
  const readSchema = {
    type: "object",
    additionalProperties: false,
    required: ["file_id"],
    properties: {
      file_id: { type: "string" },
      start_line: { type: "integer" },
      line_count: { type: "integer" },
      contains: { type: "string" },
    },
  };
  const rfr = repairToolArguments("room_file_read", { id: "abc12345", offset: "0", limit: "250", query: "HOLD" }, readSchema);
  assert.deepEqual(rfr.args, { file_id: "abc12345", start_line: 1, line_count: 100, contains: "HOLD" });

  // Windows missing Git Bash recovery hint
  const bashHint = enrichToolError({
    toolName: "bash",
    args: { command: "ls" },
    errorText: "No bash shell found. Options: Install Git for Windows",
  });
  assert.match(bashHint, /powershell/i);
});

test("real pi BotRunner session with PI_OFFLINE=1 and empty PATH runs grep, find, read-on-dir, read-EOF, and ls-on-file without errors", async () => {
  const fixtureDir = makeFixtureTree();
  const origPath = process.env.PATH;
  const origOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  process.env.PATH = "";

  const engine = await createEngine({
    provider: "custom",
    gatewayUrl: "http://127.0.0.1:19991/v1",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "deepseek/deepseek-v4.1-flash" }] }) }),
  });
  const runner = new BotRunner({
    bot: { id: "coder", model: "deepseek/deepseek-v4.1-flash" },
    engine,
    cwd: fixtureDir,
  });

  try {
    const session = await runner.ensureSession();
    const tools = session.agent?.state?.tools || session.agent?._state?.tools || [];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.ok(byName.grep && byName.find && byName.read && byName.ls, "built-in tools registered");

    // 1. grep succeeds offline without rg binary
    const grepRes = await byName.grep.execute("tc-grep", { pattern: "可达|智灵", path: fixtureDir, limit: 20 });
    assert.match(grepRes.content[0].text, /brief\.md:2: 第一行：可达科技/);
    assert.equal(grepRes.details?.fallback, "local-node");

    // 2. find succeeds offline without fd binary (exact pattern from user screenshot)
    const findRes = await byName.find.execute("tc-find", { pattern: "**/*.{md,pdf,docx,txt}", path: fixtureDir, limit: 50 });
    assert.match(findRes.content[0].text, /docs\/brief\.md/);
    assert.match(findRes.content[0].text, /sub\/report\.docx/);
    assert.equal(findRes.details?.fallback, "local-node");

    // 3. read on a directory gracefully lists entries instead of throwing EISDIR
    const readDirRes = await byName.read.execute("tc-readdir", { path: path.join(fixtureDir, "docs") });
    assert.match(readDirRes.content[0].text, /is a directory/);
    assert.match(readDirRes.content[0].text, /brief\.md/);

    // 4. read with offset past EOF returns informational EOF message instead of throwing
    const readEofRes = await byName.read.execute("tc-readeof", { path: path.join(fixtureDir, "docs", "brief.md"), offset: 999 });
    assert.match(readEofRes.content[0].text, /End of file reached/);

    // 5. ls on a regular file returns file metadata instead of throwing Not a directory
    const lsFileRes = await byName.ls.execute("tc-lsfile", { path: path.join(fixtureDir, "docs", "brief.md") });
    assert.match(lsFileRes.content[0].text, /is a file/);
  } finally {
    process.env.PATH = origPath;
    if (origOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = origOffline;
    await runner.dispose();
  }
});

test("live BotRunner.run() tool-call loop executes offline grep & find fallbacks end-to-end with ok=true", async () => {
  const fixtureDir = makeFixtureTree();
  const origPath = process.env.PATH;
  const origOffline = process.env.PI_OFFLINE;
  const origFetch = globalThis.fetch;
  process.env.PI_OFFLINE = "1";
  process.env.PATH = "";

  const engine = await createEngine({
    provider: "custom",
    gatewayUrl: "http://127.0.0.1:19992/v1",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "deepseek/deepseek-v4.1-flash" }] }) }),
  });
  const runner = new BotRunner({
    bot: { id: "explore", model: "deepseek/deepseek-v4.1-flash" },
    engine,
    cwd: fixtureDir,
  });

  const sentBodies = [];
  let turn = 0;
  globalThis.fetch = async (_target, opts) => {
    const body = JSON.parse(opts.body);
    sentBodies.push(body);
    turn += 1;
    const chunk = { id: `chatcmpl-tr-${turn}`, object: "chat.completion.chunk", created: 0, model: "deepseek/deepseek-v4.1-flash" };
    const frame = (delta, finish_reason) => "data: " + JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
    if (turn === 1) {
      return new Response(
        frame({
          role: "assistant",
          tool_calls: [
            { index: 0, id: "call_grep_1", type: "function", function: { name: "grep", arguments: JSON.stringify({ pattern: "可达|智灵", path: fixtureDir, limit: 20 }) } },
            { index: 1, id: "call_find_1", type: "function", function: { name: "find", arguments: JSON.stringify({ pattern: "**/*.{md,pdf,docx,txt}", path: fixtureDir, limit: 50 }) } },
          ],
        }, null)
          + frame({}, "tool_calls")
          + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(
      frame({ role: "assistant", content: "已检索到简报与文档。" }, null)
        + frame({}, "stop")
        + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  };

  try {
    const res = await runner.run({ prompt: "请用 grep 和 find 查找可达或智灵相关资料" });
    assert.equal(res.error, undefined);
    assert.equal(res.text, "已检索到简报与文档。");
    assert.equal(sentBodies.length, 2, "model received tool results on turn 2");
    const toolMsgs = sentBodies[1].messages.filter((m) => m.role === "tool");
    assert.equal(toolMsgs.length, 2, "both grep and find tool results returned");
    const joined = toolMsgs.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    assert.match(joined, /brief\.md:2: 第一行：可达科技/);
    assert.match(joined, /sub\/report\.docx/);
    assert.ok(!/not available|could not be downloaded/i.test(joined), "no missing rg/fd errors");
    assert.ok(res.toolResults.every((r) => r.ok === true), `all tool calls succeeded: ${JSON.stringify(res.toolResults)}`);
  } finally {
    globalThis.fetch = origFetch;
    process.env.PATH = origPath;
    if (origOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = origOffline;
    await runner.dispose();
  }
});


test("grep reads small generated tool-output logs without waiting for the upstream executable bootstrap", async () => {
  const dir = path.join(TEST_TEMP_DIR,"tool_outputs");
  fs.mkdirSync(dir,{recursive:true});
  const file = path.join(dir,"browser_snapshot_test_c123.log");
  fs.writeFileSync(file,'header\ncell "404"\nmeaning\ncell "503"\nending\n',"utf8");
  let upstreamCalls=0;
  const tool={name:"grep",execute:async()=>{upstreamCalls++;return {content:[{type:"text",text:"upstream"}]};}};
  enhanceSessionToolAccuracy({agent:{state:{tools:[tool]}}},{cwd:dir});
  const got=await tool.execute("a",{path:file,pattern:'cell "(404|503)"',context:1});
  assert.equal(got.details.fallback,"local-node");
  assert.match(got.content[0].text,/404[\s\S]+503/);
  assert.equal(upstreamCalls,0);
  await tool.execute("b",{path:path.join(TEST_TEMP_DIR,"outside.log"),pattern:"404"});
  await tool.execute("c",{path:path.join(dir,"nested","outside.log"),pattern:"404"});
  assert.equal(upstreamCalls,2);
});
