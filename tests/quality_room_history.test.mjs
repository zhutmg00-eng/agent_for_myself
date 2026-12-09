import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";

const stamp = "2026-01-01T00:00:00.000Z";
test("room-history HTTP page parity, search frontier and cost", { timeout: 60000 }, async t => {
  const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  t.after(() => server.close());
  const make = async title => (await server.app.rooms.create({ title, members: ["boss","reviewer"], owner_id:"boss" })).room_id;
  const room = await make("History"), other = await make("Other");
  const store = server.app.store;
  const page = store.listRoomMessagePage;
  const count = process.env.AF_ROOM_HISTORY_BENCH ? 100000 : 5301;
  const seed = 0x61a713f;
  const body = i => "Entry " + i + " " + "\u6587\u4ef6\u{1f4cc}".repeat(18);
  const writer = store.prepare("INSERT INTO room_messages(room_id,seq,speaker,content,kind,ts) VALUES(?,?,?,?,?,?)");
  store.tx(() => {
    for (let i=1; i<=count; i++) {
      writer.run(room, i*2, "boss", body(i), i%3 ? "message" : null, stamp);
    }
    writer.run(other, 2, "reviewer", "This must never appear in History", "message", stamp);
  });
  const evidenceRecord = server.app.rooms.get(room).evidenceStore;
  const evidenceBySeq = new Map([[2,"observed"], [(count-5)*2,"prepared"], [count*2,"mismatch"]]);
  assert.ok(evidenceRecord);
  const insertEvidence = store.prepare("INSERT INTO ev_records(room_id,message_seq,status,ts) VALUES(?,?,?,?)");
  for (const [seq,status] of evidenceBySeq) insertEvidence.run(room,seq,status,stamp);
  t.after(() => { delete store.listRoomMessagePage; });
  const get = async (roomId, search) => {
    const response = await fetch(server.url+"/api/rooms/"+roomId+"/messages"+search);
    assert.equal(response.status, 200);
    return response.json();
  };
  const expected = (roomId,start,n) => ({room_id:roomId, messages:Array.from(
    { length: Math.max(0, Math.min(n,count-start+1)) }, (_,offset) => {
      const i=start+offset, seq=i*2;
      return {seq,speaker:"boss",content:body(i),kind:"message",ts:stamp,evidence:evidenceBySeq.get(seq)??null};
    })});
  const check = async (search,start,n) => assert.deepEqual(await get(room, search), expected(room,start,n), search);
  // The oracle does not call any Store read or reuse the implementation's pagination.
  const wants = [["",1,500],["?limit=0",1,0],["?limit=-1",1,0],["?limit=100000",1,5000],
    ["?after_seq=3.8&limit=3.4",2,3],["?after_seq=-5&limit=1",1,1],["?after_seq=not-a-number&limit=2",1,2],
    ["?after_seq=9007199254740992&limit=1",count+1,0],["?after_seq="+(count*2-13)+"&limit=25",count-6,25]];
  let rand = seed;
  for(let i=0;i<12;i++) {
    rand = (Math.imul(rand,1664525)+1013904223)>>>0;
    const after=rand%(count*2+100), n=rand%51;
    wants.push(["?after_seq="+after+"&limit="+n,Math.floor(after/2)+1,n]);
  }
  for (const row of wants) await check(...row);
  assert.deepEqual((await get(other,"")).messages.map(m=>[m.seq,m.content,m.evidence]), [[2,"This must never appear in History",null]]);

  const legacy = store.listRoomMessages;
  let allReads=0;
  store.listRoomMessages = (...args) => { if (args[1]===0) allReads++; return legacy.apply(store,args); };
  if (typeof page === "function") {
    await check("?after_seq=3&limit=4",2,4);
    assert.equal(allReads, 0, "Indexed page must not request unbounded history");
    store.listRoomMessagePage = () => { throw new Error("simulated storage failure"); };
    assert.deepEqual(await get(room,"?limit=1"), {room_id:room, messages:[]});
    assert.equal(allReads, 0, "Storage failure must not trigger an unbounded retry");
    store.listRoomMessagePage = undefined;
    await check("?after_seq=3&limit=4",2,4);
    assert.equal(allReads, 1, "Compatibility fallback still reads legacy stores");
    store.listRoomMessagePage = page;
  } else {
    await check("?after_seq=3&limit=4",2,4);
    assert.equal(allReads,1, "Starting baseline reads all messages");
  }
  if (!process.env.AF_ROOM_HISTORY_BENCH) return;
  const timed = async (fast, i) => {
    store.listRoomMessagePage=fast?page:undefined;
    const start=count-10-(i%7), query="?after_seq="+((start-1)*2)+"&limit=6";
    const begin=performance.now();
    const data=await get(room,query);
    const took=performance.now()-begin;
    assert.deepEqual(data,expected(room,start,6));
    return took;
  };
  const measurements=[[],[]];
  const modes=page?[0,1]:[0];
  for(const k of modes) await timed(k,0);
  for(let i=0;i<12;i++) for(const k of (i%2 ? [...modes].reverse() : modes)) {
    measurements[k].push(await timed(k,i));
  }
  const stats=(xs)=>{
    const sorted=[...xs].sort((a,b)=>a-b);
    return {median:(sorted[5]+sorted[6])/2,p95:sorted.at(-1)};
  };
  t.diagnostic(JSON.stringify({rows:count,pairedRuns:12,seed,legacy:stats(measurements[0]),indexed:page?stats(measurements[1]):null}));
});
