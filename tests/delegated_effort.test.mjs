import "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/rooms/room.js";
import { createRoomTools } from "../src/rooms/tools.js";
import { BotRunner } from "../src/engine/bot.js";
import { createEngine } from "../src/engine/runtime.js";
import { scopeTaskEffort } from "../src/engine/task_effort.js";

function roomWithMembers() {
  const log = [];
  const room = new Room({ record: {room_id:"effort", owner_id:"lead", settings:{max_chatter_relays:12}},
    events: { publish: async (event) => { log.push(event); } },
  });
  room.members = ["lead","writer","checker"];
  room.speaking_slots = [...room.members];
  return { room, log };
}
const assignTool = (room, botId) => createRoomTools({room, botId}).find(t => t.name === "room_assign_task");
function fakeSession(initial = "medium") {
  return {
    thinkingLevel: initial, writes: [], reads: [], model: {reasoning:true},
    setThinkingLevel(level, options) { this.writes.push([level, options]); this.thinkingLevel = level; },
    subscribe() {return () => {};},
    async prompt(prompt) { this.reads.push([prompt,this.thinkingLevel]); },
    getLastAssistantText() {return "done "+this.reads.length;},
    getAvailableThinkingLevels() {return ["off","low","medium","high"];},
  };
}

test("the owner assigns effort to a unit, not a worker's persistent configuration (including later rounds)", async () => {
  const {room,log} = roomWithMembers();
  const session = fakeSession();
  const writer = new BotRunner({bot:{id:"writer",thinking_level:"medium"}});
  writer.ensureSession = async () => session;
  const tool = assignTool(room,"lead");
  assert.equal(assignTool(room, "writer"), undefined);
  assert.ok(tool.parameters.properties.thinking_level?.enum.includes("max"));
  const assign = (member, task, extras={}) => tool.execute("call", {member,task,...extras});
  let round = 0;
  room.runnerFor = id => id === "writer" ? writer : {run: async () => {
    if (id === "lead" && ++round <= 2) {
      await assign("writer", round === 1 ? "low task" : "unspecified task", {task_id:"one", ...(round === 1 ? {thinking_level:"low"} : {})});
      if (round === 1) await assign("writer","high task",{task_id:"two",depends_on:"one",thinking_level:"high",assigned_by:"forged"});
    }
    return {text:"delegated",ms:1};
  }};
  await room.runRound({instruction:"round A"});
  await room.runRound({instruction:"round B"});
  assert.deepEqual(session.reads.map(([prompt,level])=>[prompt.match(/- (low task|high task|unspecified task)/)?.[1],level]),
    [["low task","low"],["high task","high"],["unspecified task","medium"]]);
  assert.deepEqual(log.filter(e=>e.topic.endsWith(".task_assigned")).map(e=>[e.payload.assigned_by,e.payload.thinking_level]),[["lead","low"],["lead","high"],["lead",undefined]]);
  assert.equal(session.thinkingLevel,"medium");
  assert.equal(writer.bot.thinking_level,"medium");
  assert.ok(session.writes.every(([,o]) => o?.persist === false));
  const {room:invalid} = roomWithMembers();
  const owner = assignTool(invalid,"lead");
  for (const level of ["ultra", true, null, "", {}, 9]) {
    await assert.rejects(owner.execute("call",{member:"writer",task:"x",thinking_level:level}),/thinking_level/);
  }
  assert.deepEqual(invalid.task_plan,[]);
  invalid.owner_id="checker";
  await assert.rejects(owner.execute("call",{member:"writer",task:"x",thinking_level:"high"}),/权限/);
});

test("turn-local effort restores after SDK failure and does not leak to a queued turn", async () => {
  const runner = new BotRunner({bot:{id:"writer"}});
  const session = fakeSession();
  runner.ensureSession = async () => session;
  session.prompt = async function(prompt) {
    this.reads.push([prompt,this.thinkingLevel]);
    if (prompt === "fail") throw new Error("controlled test failure");
  };
  const [first,next] = await Promise.all([runner.run({prompt:"fail", thinkingLevel:"high"}), runner.run({prompt:"default"})]);
  assert.match(first.error,/controlled test failure/);
  assert.equal(next.error,undefined);
  assert.deepEqual(session.reads,[["fail","high"],["default","medium"]]);
});


test("real pi session serializes each official DeepSeek effort on its own HTTP request and restores the default", async () => {
  const modelId = "deepseek-flash", base = "https://api.deepseek.com";
  const engine = await createEngine({
    provider:"deepseek", apiKey:"test-key-not-real", defaultModel:modelId,
    fetchImpl:async () => ({ok:true,status:200,json:async () => ({data:[{id:modelId}]})}),
  });
  const runner = new BotRunner({bot:{id:"wire",model:modelId,thinking_level:"off"},engine,tools:[],readOnly:true});
  const fetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (target, options) => {
    // No traffic leaves the process. Intercept at the SDK's final HTTP boundary.
    assert.equal(new URL(String(target)).origin,base);
    assert.ok(new URL(String(target)).pathname.endsWith("/chat/completions"));
    requests.push(JSON.parse(options.body));
    const chunk = {id:"chatcmpl-test", object:"chat.completion.chunk", created:0, model:modelId};
    const data = (delta, finish_reason) => "data: "+JSON.stringify({...chunk,choices:[{index:0,delta,finish_reason}]})+"\n\n";
    return new Response(data({role:"assistant",content:"OK"},null)+data({},"stop")+"data: [DONE]\n\n",
      {headers:{"content-type":"text/event-stream"}});
  };
  try {
    for (const level of ["low","medium","max","off",undefined]) {
      const out = await runner.run({prompt:"Say OK only",thinkingLevel:level});
      assert.equal(out.error,undefined);
      assert.equal(out.text,"OK");
    }
    assert.deepEqual(requests.map(r=>[r.model,r.thinking?.type,r.reasoning_effort]), [
      [modelId,"enabled","low"],[modelId,"enabled","high"],[modelId,"enabled","max"],
      [modelId,"disabled",undefined],[modelId,"disabled",undefined],
    ]);
    assert.equal(runner.session.thinkingLevel,"off");
  } finally {
    globalThis.fetch=fetch;
    await runner.dispose();
  }
});


test("a skipped unit cannot lend its effort or task text to another unit on the same worker", async () => {
  const {room} = roomWithMembers();
  const session = fakeSession();
  const writer = new BotRunner({bot:{id:"writer",thinking_level:"medium"}});
  writer.ensureSession = async () => session;
  const assign = assignTool(room,"lead");
  room.runnerFor = id => id === "writer" ? writer : {run:async () => {
    if (id === "checker") throw new Error("upstream failure");
    await assign.execute("1",{member:"checker",task:"inspect",task_id:"inspect"});
    await assign.execute("2",{member:"writer",task:"blocked draft",task_id:"blocked",depends_on:"inspect",thinking_level:"max"});
    await assign.execute("3",{member:"writer",task:"independent draft",task_id:"independent",thinking_level:"low"});
    return {text:"dispatched"};
  }};
  await room.runRound({instruction:"two jobs for one worker"});
  assert.equal(session.reads.length,1);
  assert.ok(session.reads[0][0].includes("- independent draft"));
  assert.ok(!session.reads[0][0].includes("- blocked draft"));
  assert.equal(session.reads[0][1],"low");
});

test("declaring an effort cannot bypass a muted prerequisite by falling back to the ordinary speaking queue", async () => {
  const {room} = roomWithMembers();
  room.member_permissions.checker = {can_speak:false};
  const calls = [];
  room.runnerFor = id => ({run:async () => {
    calls.push(id);
    if (id === "lead") {
      await room.assignTask("checker","inspect",{id:"blocked",thinkingLevel:"max"});
      await room.assignTask("writer","draft",{id:"dependent",dependsOn:["blocked"],thinkingLevel:"max"});
    }
    return {text:"ok"};
  }});
  await room.runRound({instruction:"respect the prerequisite"});
  assert.deepEqual(calls,["lead"]);
  assert.equal(room._executionPlan.states.dependent,"skipped");
});

test("a provider without supported control uses the member default and does not claim the override", async () => {
  const r = new BotRunner({bot:{id:"unsupported"}});
  const s = fakeSession();
  s.model = {reasoning:true,api:"openai-completions",compat:{supportsReasoningEffort:false}};
  r.ensureSession = async () => s;
  const out = await r.run({prompt:"plain",thinkingLevel:"max"});
  assert.equal(out.error,undefined);
  assert.deepEqual(s.writes,[]);
  assert.deepEqual(out.task_effort,{requested:"max",status:"unavailable"});
  assert.deepEqual(s.reads,[["plain","medium"]]);
});

test("cancellation during a delegated turn restores the previous level before the next turn", async () => {
  const r = new BotRunner({bot:{id:"cancel"}});
  const s = fakeSession();
  const controller = new AbortController();
  s.isIdle = true;
  s.abort = () => {};
  s.prompt = async function(prompt) {this.reads.push([prompt,this.thinkingLevel]);controller.abort(new Error("cancelled"));};
  r.ensureSession = async () => s;
  const out = await r.run({prompt:"cancel",thinkingLevel:"low",signal:controller.signal});
  assert.equal(out.aborted,true);
  assert.equal(s.thinkingLevel,"medium");
  assert.deepEqual(s.reads,[["cancel","low"]]);
});


test("a coordinator extending a live plan does not lose completed prerequisites or their scoped efforts", async () => {
  const {room} = roomWithMembers();
  const tool = assignTool(room, "lead");
  const steps = [];
  let counter = 0;
  room.runnerFor = id => ({ run:async ({thinkingLevel}) => {
    steps.push([id,thinkingLevel]);
    if (id === "lead" && counter++ === 0) {
      await tool.execute("a",{member:"writer",task:"outline",task_id:"outline",thinking_level:"low"});
      await tool.execute("b",{member:"lead",task:"choose review",task_id:"choose",depends_on:"outline"});
    } else if (id === "lead") {
      await tool.execute("c",{member:"checker",task:"review",task_id:"review",depends_on:"choose",thinking_level:"high"});
    }
    return {text:id+":"+steps.length, toolResults:id === "lead" ? [{name:"room_assign_task",ok:true}] : []};
  }});
  await room.runRound({instruction:"dynamic plan"});
  assert.deepEqual(steps,[["lead",undefined],["writer","low"],["lead",undefined],["checker","high"]]);
  assert.deepEqual(room._executionPlan.states,{outline:"done",choose:"done",review:"done"});
});

test("all requested levels and sparse SDK capability sets preserve the session default", () => {
  const levels = ["off","minimal","low","medium","high","xhigh","max"];
  // Enumerate each nonempty subset: include models whose thinking cannot be switched off.
  for (let mask=1; mask<(1<<levels.length); mask++) {
    const available = levels.filter((_,index)=>mask & (1<<index));
    for (const level of levels) {
      const original = available.at(-1);
      const session = fakeSession(original);
      session.getAvailableThinkingLevels = () => available;
      const applied = scopeTaskEffort(session,level);
      const allowedAtOrBelow = levels.slice(0,levels.indexOf(level)+1).filter(v=>available.includes(v));
      assert.equal(session.thinkingLevel,allowedAtOrBelow.at(-1) ?? original);
      if (!allowedAtOrBelow.length) assert.equal(applied.details.status,"unavailable");
      applied.restore();
      assert.equal(session.thinkingLevel,original);
      assert.ok(session.writes.every(([v,o])=>available.includes(v) && o.persist===false));
    }
  }
});
