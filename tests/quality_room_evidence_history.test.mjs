import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";

test("room-history reads evidence from the requested page even outside the latest 500", async t => {
  const server = await startServer({ host:"127.0.0.1",port:0,skipGateway:true });
  t.after(() => server.close());
  const make = async title => (await server.app.rooms.create({ title,members:["boss","reviewer"] })).room_id;
  const room=await make("Archive"), other=await make("Other");
  const store=server.app.store;
  assert.ok(server.app.rooms.get(room).evidenceStore);
  const stamp="2026-01-01T00:00:00.000Z";
  const addMessage=store.prepare("INSERT INTO room_messages(room_id,seq,speaker,content,kind,ts) VALUES(?,?,?,?,?,?)");
  const addEvidence=store.prepare("INSERT INTO ev_records(room_id,message_seq,bot_id,status,claims_json,ts) VALUES(?,?,?,?,?,?)");
  const add = (id,seq,status) => addEvidence.run(id,seq,"boss",status,'{"claims":[],"reasons":[]}',stamp);
  store.tx(() => {
    for(let i=1;i<=630;i++) {
      addMessage.run(room,i,"boss","msg-"+i,"assistant",stamp);
      if(i!==2 && i!==622) add(room,i,i<100?"prepared":"observed");
    }
    addMessage.run(other,2,"boss","other room","assistant",stamp);
    add(other,2,"mismatch");
  });
  const get = async (id,query) => {
    const response=await fetch(server.url+"/api/rooms/"+id+"/messages"+query);
    assert.equal(response.status,200);
    return (await response.json()).messages.map(m=>[m.seq,m.evidence]);
  };
  assert.deepEqual(await get(room,"?limit=3"),[[1,"prepared"],[2,null],[3,"prepared"]]);
  assert.deepEqual(await get(room,"?after_seq=620&limit=3"),[[621,"observed"],[622,null],[623,"observed"]]);
  assert.deepEqual(await get(other,"?limit=1"),[[2,"mismatch"]]);
  assert.deepEqual(await get(room,"?limit=0"),[]);
});
