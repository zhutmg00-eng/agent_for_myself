import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";

test("task replay shows the newest bounded public records after >2000 raw events, never another room", async t => {
  const s = await startServer({host:"127.0.0.1",port:0,skipGateway:true}); t.after(()=>s.close());
  const id="task-"+"8".repeat(32), other="task-"+"9".repeat(32), thread="room:"+id;
  for(const workbench_id of [id,other]) await s.app.rooms.create({workbench_id,title:"只读测试",owner_id:"boss",members:["boss","coder"],settings:{workbench:{state:"ready"}}});
  const pub=(topic,payload,thread_id=thread)=>s.app.events.publish({topic,thread_id,payload});
  const roomKind=k=>"room."+id+"."+k;
  const old=await pub(roomKind("task_assigned"),{member:"coder",task:"FIRST_PUBLIC"});
  s.app.store.db.exec("BEGIN");
  try {
    for(let i=0;i<2100;i++)await pub("worker.coder.tool_invoked",{args:"PRIVATE_ARG"});
    s.app.store.db.exec("COMMIT");
  }catch(e){s.app.store.db.exec("ROLLBACK");throw e;}
  await pub("room."+other+".turn_completed",{speaker:"coder",content:"PRIVATE_OTHER"});
  await pub(roomKind("turn_completed"),{speaker:"coder",content:"PRIVATE_THREAD"},"room:"+other);
  const recent=await pub(roomKind("member_mentioned"),{speaker:"boss",mentioned:"coder"});
  const newest=await pub(roomKind("turn_completed"),{speaker:"boss",content:"<think>PRIVATE_REASON</think>@coder 核对目录",reasoning:"PRIVATE_FIELD",tools:[{args:"PRIVATE_ARGS"}]});
  const read=async query=>(await fetch(s.url+"/api/thread/"+encodeURIComponent(thread)+"/events?"+query)).json();
  const view=await read("view=timeline&limit=2");
  assert.equal(view.has_earlier,true);assert.deepEqual(view.events.map(x=>x.seq),[recent.seq,newest.seq]);
  assert.equal(view.events.at(-1).payload.content,"@coder 核对目录");assert.doesNotMatch(JSON.stringify(view),/PRIVATE|FIRST_PUBLIC/);
  const page=await read("view=timeline&after_seq="+recent.seq+"&limit=2");
  assert.equal(page.has_earlier,false);assert.deepEqual(page.events.map(x=>x.seq),[newest.seq]);
  const legacy=await read("after_seq="+old.seq+"&limit=2");
  assert.equal(legacy.events[0].topic,"worker.coder.tool_invoked");assert.equal(legacy.limit,undefined);
});
