import "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { BotRunner } from "../src/engine/bot.js";
import { createEngine } from "../src/engine/runtime.js";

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



test("HTTP carries independent per-turn effort for Chief, DM and a room, rejects invalid levels", async () => {
  const {startServer} = await import("../src/api/server.js");
  const server = await startServer({host:"127.0.0.1",port:0,skipGateway:true});
  try {
    let chief,dm,group;
    const gotChief = new Promise(resolve=>{chief=resolve;});
    const gotDm = new Promise(resolve=>{dm=resolve;});
    const gotRoom = new Promise(resolve=>{group=resolve;});
    server.app.runChief = async input => { chief(input.thinkingLevel); return {text:"done"}; };
    server.app.dm.say = (_id,_text,options) => { dm(options.thinkingLevel); return {status:"accepted"}; };
    const room=await server.app.rooms.create({title:"普通群聊",owner_id:"boss",members:["boss","reviewer"]});
    server.app.rooms.get(room.room_id).runRound=async input => group(input.thinkingLevel);
    const post = (route,body) => fetch(server.url+route,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const routes = [["/api/task",{prompt:"one"},"high"],["/api/dm/reviewer/say",{content:"two"},"max"],
      ["/api/rooms/"+room.room_id+"/say",{content:"three"},"low"]];
    for(const [route,body,level] of routes) {
      assert.equal((await post(route,{...body,thinking_level:{malformed:true}})).status,400);
      assert.ok((await post(route,{...body,thinking_level:level})).ok);
    }
    assert.deepEqual(await Promise.all([gotChief,gotDm,gotRoom]),["high","max","low"]);
  } finally {await server.close();}
});
