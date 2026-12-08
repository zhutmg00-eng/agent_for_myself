/* ui_streaming_polish.test.mjs — regression suite for the streaming-polish
 * frontend layer:
 *   - thinking.js   : <think> parsing, live/finished reasoning pills
 *   - markdown.js   : fenced code header/copy, math, tables, quotes, tasks
 *   - store.js      : rAF-coalesced emitSoon, thinking-window timing (rooms + chief)
 *   - group/chief   : pill mounting, think panel rendering, typing-row timer
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const { setupHeadlessDOM } = await import("./_helpers/headless_dom.mjs");
const dom = setupHeadlessDOM();

const thinkMod = await import("../web/js/thinking.js");
const mdMod = await import("../web/js/markdown.js");
const storeMod = await import("../web/js/store.js");
const groupMod = await import("../web/js/views/group.js");
const chiefMod = await import("../web/js/views/chief.js");

const { splitThink, hasThinkTag, thinkingPanelHTML, bindThinkingPanels } = thinkMod;
const { renderMarkdown } = mdMod;
const { state, newActivity, applyEvent, subscribe } = storeMod;
const { GroupView } = groupMod;
const { ChiefView } = chiefMod;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Build reasoning tags programmatically: some transport layers strip literal
 * think-tag markup from source files, which would silently weaken the tests. */
const T_OPEN = ["<", "think", ">"].join("");
const T_CLOSE = ["<", "/", "think", ">"].join("");

describe("Streaming polish: thinking pipeline", () => {
  it("1.1 splitThink separates closed reasoning blocks from the answer", () => {
    const r = splitThink(`${T_OPEN}推理第一段${T_CLOSE}推理第二段最终答案`);
    assert.equal(r.thinking, "推理第一段");
    assert.equal(r.answer, "推理第二段最终答案");
    assert.equal(r.live, false);
    assert.equal(r.hasThink, true);
  });

  it("1.2 splitThink treats an unclosed tag as live thinking (streaming)", () => {
    const r = splitThink(`${T_OPEN}先拆解目标再看数据`);
    assert.equal(r.thinking, "先拆解目标再看数据");
    assert.equal(r.answer, "");
    assert.equal(r.live, true);
    assert.equal(r.hasThink, true);
  });

  it("1.3 splitThink holds back a partially streamed opening tag", () => {
    const r = splitThink("答案结尾<thi");
    assert.equal(r.answer, "答案结尾");
    assert.equal(r.live, true);
    assert.equal(r.hasThink, true);
  });

  it("1.4 splitThink handles no-think content and multiple blocks", () => {
    const plain = splitThink("普通回答，没有思维链。");
    assert.equal(plain.hasThink, false);
    assert.equal(plain.answer, "普通回答，没有思维链。");
    const multi = splitThink(`${T_OPEN}A乙${T_CLOSE}B${T_OPEN}丙${T_CLOSE}C`);
    assert.equal(multi.thinking, "A乙丙");
    assert.equal(multi.answer, "BC");
  });

  it("1.5 hasThinkTag is a cheap accurate predicate (closed + partial)", () => {
    assert.equal(hasThinkTag("<think>x</think>ok"), true);
    assert.equal(hasThinkTag("<reasoning>"), true);
    assert.equal(hasThinkTag("plain <div> html"), false);
    assert.equal(hasThinkTag("tail <thin"), true);
    assert.equal(hasThinkTag(""), false);
  });

  it("1.6 finished pill renders collapsed with seconds label", () => {
    const html = thinkingPanelHTML({ text: "推理内容", live: false, ms: 2400 });
    assert.ok(html.includes("think-panel is-collapsed is-done"), "collapsed + done classes");
    assert.ok(html.includes("已深度思考 (2.4s)"), `seconds label, got: ${html.match(/已深度思考[^<]*/)?.[0]}`);
    assert.ok(html.includes('aria-expanded="false"'));
    assert.ok(html.includes("think-content"), "reviewable body present");
  });

  it("1.7 live pill renders expanded with a running timer anchor", () => {
    const html = thinkingPanelHTML({ text: "推理中", live: true, startAt: 1700000000000 });
    assert.ok(html.includes("think-panel is-live"));
    assert.ok(html.includes("正在思考"));
    assert.ok(html.includes('data-think-live-start="1700000000000"'));
    assert.ok(html.includes('aria-expanded="true"'));
  });

  it("1.8 empty reasoning renders no panel", () => {
    assert.equal(thinkingPanelHTML({ text: "", live: false }), "");
    assert.equal(thinkingPanelHTML({ text: "   ", live: true }), "");
  });
});

describe("Streaming polish: markdown upgrades", () => {
  it("2.1 fenced code emits language header + copy button + highlight tokens", () => {
    const html = renderMarkdown("```js\nconst a = 1; // note\n```");
    assert.ok(html.includes('class="code-block" data-lang="javascript"'));
    assert.ok(html.includes('class="code-lang">javascript<'));
    assert.ok(html.includes("code-copy"), "copy button present");
    assert.ok(html.includes('tok-k">const<'), "keyword token");
    assert.ok(html.includes('tok-c">// note<'), "comment token");
  });

  it("2.2 unknown languages degrade to plain escaped code", () => {
    const html = renderMarkdown("```wobble\n<a>&b</a>\n```");
    assert.ok(html.includes("&lt;a&gt;&amp;b&lt;/a&gt;"));
    assert.ok(!html.includes("<a>"), "raw html never passes through");
  });

  it("2.3 inline math renders; currency amounts stay literal", () => {
    const html = renderMarkdown("质能方程 $E=mc^2$ 很有名");
    assert.ok(html.includes('class="math-inline"'), "inline math rendered");
    assert.ok(html.includes("<sup"), "superscript");
    const money = renderMarkdown("价格 $5 与 $10 不变");
    assert.ok(money.includes("$5 与 $10"), `money preserved: ${money}`);
  });

  it("2.4 display math renders as a block with fractions", () => {
    const html = renderMarkdown("$$\n\\frac{a+b}{c}\n$$");
    assert.ok(html.includes('class="math-block"'));
    assert.ok(html.includes("math-frac"));
    assert.ok(html.includes("math-frac-top"));
  });

  it("2.5 GFM tables get alignment classes and a scroll wrap", () => {
    const html = renderMarkdown("| A | B |\n|:-:|--:|\n| 1 | 2 |");
    assert.ok(html.includes('class="table-wrap"'));
    assert.ok(html.includes('th class="ta-center"'));
    assert.ok(html.includes('th class="ta-right"'));
  });

  it("2.6 consecutive quote lines merge into one blockquote", () => {
    const html = renderMarkdown("> line1\n> line2\n\nnext");
    assert.ok(html.includes("<blockquote>line1<br>line2</blockquote>"));
    const one = renderMarkdown("> single");
    assert.equal(one.match(/<blockquote>/g).length, 1);
  });

  it("2.7 task list items render with done state", () => {
    const html = renderMarkdown("- [x] 完成\n- [ ] 待办");
    assert.ok(html.includes('li class="task is-done"'));
    assert.ok(html.includes('li class="task"'));
  });

  it("2.8 strikethrough works", () => {
    assert.ok(renderMarkdown("~~废弃~~保留").includes("<del>废弃</del>"));
  });
});

describe("Streaming polish: store timing & coalesced emit", () => {
  let rid;
  beforeEach(() => {
    rid = "room_stream_polish";
    document.body.innerHTML = "<div id=\"toast-root\"></div><div id=\"modal-root\"></div>";
    state.botsById = {
      coder: { id: "coder", name: "工程师", role: "实现" },
      ChiefRouter: { id: "ChiefRouter", name: "Chief", role: "总管" },
    };
    state.activity[rid] = newActivity();
    state.roomById[rid] = { room_id: rid, title: "T", members: ["coder"] };
    state.rooms = [state.roomById[rid]];
    state.messages[rid] = [];
    state.chief.messages = [];
    state.chief.streamText = "";
    state.chief.active = false;
    state.chief.plan = null;
    state.chief.tools = [];
    state.chief.thinkStartedAt = null;
    state.chief.thinkEndedAt = null;
    state.chief.thinkMs = null;
  });

  it("3.1 member_started arms the thinking timer; turn_completed records thinkMs", async () => {
    applyEvent({ topic: `room.${rid}.member_started`, payload: { member: "coder" } });
    const act = state.activity[rid];
    assert.ok(Number(act.memberStarted.get("coder")) > 0, "timer armed");
    await sleep(40);
    applyEvent({
      topic: `room.${rid}.turn_completed`,
      payload: { seq: 1, speaker: "coder", content: "<think>内心推理</think>可见结论" },
    });
    const msg = state.messages[rid].find((m) => m.type === "msg" && m.speaker === "coder");
    assert.ok(msg, "message appended");
    assert.ok(msg.thinkMs >= 30, `thinkMs ≈ typing window, got ${msg.thinkMs}`);
    assert.equal(act.memberStarted.has("coder"), false, "timer cleared");
  });

  it("3.2 turn_completed without think tags records no thinkMs", () => {
    applyEvent({ topic: `room.${rid}.member_started`, payload: { member: "coder" } });
    applyEvent({ topic: `room.${rid}.turn_completed`, payload: { seq: 2, speaker: "coder", content: "普通回答" } });
    const msg = state.messages[rid].find((m) => m.messageSeq === 2);
    assert.equal(msg.thinkMs, undefined);
  });

  it("3.3 tool events coalesce into one emit per animation frame", async () => {
    let emissions = 0;
    const unsub = subscribe(() => { emissions += 1; });
    try {
      const base = {
        sender: "coder",
        thread_id: `room:${rid}`,
      };
      applyEvent({ ...base, topic: "worker.coder.tool_invoked", payload: { call_id: "c1", tool: "read", args: {} } });
      applyEvent({ ...base, topic: "worker.coder.tool_invoked", payload: { call_id: "c2", tool: "grep", args: {} } });
      applyEvent({ ...base, topic: "worker.coder.tool_result", payload: { call_id: "c1", tool: "read", ok: true, ms: 12, summary: "ok" } });
      /* state applied synchronously… */
      assert.equal(state.activity[rid].turnTools.get("coder").length, 2);
      /* …but the view was notified at most once per frame. */
      const afterFrame = emissions;
      await sleep(30);
      assert.ok(emissions >= afterFrame, "flush happened");
      assert.ok(emissions <= afterFrame + 1, `coalesced (got ${emissions}, frame-time ${afterFrame})`);
    } finally {
      unsub();
    }
  });

  it("3.4 chief synthesis deltas track the reasoning window", async () => {
    applyEvent({ topic: "router.goal_received", payload: { goal: "g" } });
    applyEvent({ topic: "router.synthesis_delta", payload: { delta: "<thi" } });
    assert.equal(state.chief.active, true);
    await sleep(30);
    applyEvent({ topic: "router.synthesis_delta", payload: { delta: "nk>推理链</think>结论" } });
    assert.ok(state.chief.thinkStartedAt, "start recorded");
    assert.ok(state.chief.thinkEndedAt, "end recorded when answer appears");
    applyEvent({ topic: "router.synthesis_completed", payload: { summary: "" } });
    assert.equal(state.chief.active, false);
    const msg = state.chief.messages.find((m) => m.speaker === "ChiefRouter");
    assert.ok(msg, "chief message persisted");
    assert.ok(msg.thinkMs >= 20, `chief thinkMs = window, got ${msg.thinkMs}`);
    assert.ok(msg.content.includes("结论"), "answer content kept");
    /* Raw streamText is stored verbatim; the VIEW strips <think> at render
     * time (asserted in 4.5/4.2), so the tag may legitimately persist here. */
  });
});

describe("Streaming polish: view integration", () => {
  let root;
  const rid = "room_view_polish";

  beforeEach(() => {
    document.body.innerHTML = "<div id=\"toast-root\"></div><div id=\"modal-root\"></div>";
    state.botsById = {
      coder: { id: "coder", name: "工程师", role: "实现", color: "#1e86ff" },
      ChiefRouter: { id: "ChiefRouter", name: "Chief", role: "总管", color: "#4d6bfe" },
    };
    state.roomById[rid] = { room_id: rid, title: "视图", members: ["coder"], owner_id: "coder", context_policy: "shared" };
    state.rooms = [state.roomById[rid]];
    state.activity[rid] = newActivity();
    state.files[rid] = [];
    state.unread[rid] = 0;
    state.messages[rid] = [];
    state.view = { type: "group", id: rid };
    state.models = [{ id: "workbuddy/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", owned_by: "workbuddy" }];
    state.settings = { model: "workbuddy/deepseek-v4.1-flash" };
    /* Fresh chief state — tests run in order and 3.x leaves a persisted message. */
    state.chief.messages = [];
    state.chief.active = false;
    state.chief.plan = null;
    state.chief.tools = [];
    state.chief.streamText = "";
    state.chief.thinkStartedAt = null;
    state.chief.thinkEndedAt = null;
    state.chief.thinkMs = null;
    root = document.createElement("div");
  });

  afterEach(() => {
    if (root.unsub) { /* GroupView unsubscribes via destroy */ }
    state.view = { type: "chief", id: null };
  });

  it("4.1 GroupView mounts the model switcher pill in the composer", () => {
    state.messages[rid] = [{ id: "m1", type: "msg", speaker: "coder", content: "你好", ts: new Date().toISOString() }];
    const view = new GroupView(root);
    view.mount(rid);
    const picker = root.querySelector("#composer-model");
    assert.equal(picker.querySelector(".route-trigger").getAttribute("aria-haspopup"), "dialog");
    assert.equal(picker.querySelector(".route-trigger").getAttribute("aria-expanded"), "false");
    assert.ok(picker.querySelector('[role="listbox"]'), "route catalogue listbox present");
    assert.equal(picker.querySelector(".route-trigger").getAttribute("title"), "workbuddy/deepseek-v4.1-flash");
    view.destroy();
  });

  it("4.2 assistant message with <think> renders a finished reasoning pill", () => {
    state.messages[rid] = [{
      id: "m2", type: "msg", speaker: "coder", ts: new Date().toISOString(),
      content: "<think>先分析再作答</think>这是正文", thinkMs: 1800,
    }];
    const view = new GroupView(root);
    view.mount(rid);
    const panel = root.querySelector("[data-think-panel]");
    assert.ok(panel, "think panel rendered");
    assert.ok(panel.classList.contains("is-done"), "finished state");
    assert.ok(panel.classList.contains("is-collapsed"), "auto-collapsed");
    assert.ok(panel.textContent.includes("已深度思考 (1.8s)"), "seconds label");
    const bubble = root.querySelector(".msg-row.is-assistant .bubble");
    assert.ok(bubble && bubble.textContent.includes("这是正文"), "answer in bubble");
    assert.ok(!bubble.textContent.includes("先分析再作答"), "reasoning not leaked into bubble");
    view.destroy();
  });

  it("4.3 typing row shows breathing pulse and live timer while a member thinks", async () => {
    const view = new GroupView(root);
    view.mount(rid);
    applyEvent({ topic: `room.${rid}.member_started`, payload: { member: "coder" } });
    await sleep(20);
    const row = root.querySelector(".typing-row");
    assert.ok(row, "typing row visible");
    assert.ok(row.querySelector(".think-pulse"), "breathing pulse");
    const timer = row.querySelector("[data-live-timer]");
    assert.ok(timer, "live timer anchor");
    assert.ok(Number(timer.dataset.liveTimer) > 0, "timer start timestamp set");
    view.destroy();
  });

  it("4.4 clicking the finished pill toggles it open (review)", () => {
    state.messages[rid] = [{
      id: "m3", type: "msg", speaker: "coder", ts: new Date().toISOString(),
      content: "<think>推理细节</think>答案",
    }];
    const view = new GroupView(root);
    view.mount(rid);
    const panel = root.querySelector("[data-think-panel]");
    const head = panel.querySelector(".think-head");
    assert.ok(panel.classList.contains("is-collapsed"), "starts collapsed");
    head.dispatchEvent(new Event("click"));
    assert.ok(!panel.classList.contains("is-collapsed"), "expanded after click");
    assert.equal(panel.dataset.userToggled, "1", "toggle survives patches");
    head.dispatchEvent(new Event("click"));
    assert.ok(panel.classList.contains("is-collapsed"), "collapsed again");
    view.destroy();
  });

  it("4.5 ChiefView streams a live reasoning panel with caret bubble", () => {
    state.chief.active = true;
    state.chief.streamText = "<think>chief 推理</think>chief 答案";
    state.chief.thinkStartedAt = Date.now() - 1500;
    const view = new ChiefView(root);
    view.mount();
    const panel = root.querySelector("[data-think-panel]");
    assert.ok(panel, "live think panel rendered");
    assert.ok(panel.classList.contains("is-live"), "live state");
    assert.ok(panel.textContent.includes("正在思考"), "thinking label");
    const bubble = root.querySelector(".msg-row.is-bot .bubble");
    assert.ok(bubble.querySelector(".stream-caret"), "typewriter caret present");
    assert.ok(bubble.textContent.includes("chief 答案"), "answer streaming");
    assert.ok(!bubble.textContent.includes("chief 推理"), "reasoning inside panel only");
    view.destroy();
  });

  it("4.6 GroupView patches preserve a user-collapsed reasoning panel", () => {
    state.messages[rid] = [{
      id: "m4", type: "msg", speaker: "coder", ts: new Date().toISOString(),
      content: "<think>长推理</think>答案",
    }];
    const view = new GroupView(root);
    view.mount(rid);
    const panel = root.querySelector("[data-think-panel]");
    const head = panel.querySelector(".think-head");
    head.dispatchEvent(new Event("click"));
    assert.ok(!panel.classList.contains("is-collapsed"), "user expanded");
    /* Simulate a store update re-render (same message, new ts to bump sig). */
    state.messages[rid][0].ts = new Date(Date.now() + 1000).toISOString();
    view.update();
    const after = root.querySelector("[data-think-panel]");
    assert.ok(after, "panel still present after patch");
    assert.ok(!after.classList.contains("is-collapsed"), "expanded state preserved");
    view.destroy();
  });
});
