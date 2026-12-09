import { testPath } from "../tests/_helpers/env.mjs";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { Store, defaultPermissions } from "../src/store.js";
import { EventBus } from "../src/events.js";
import { Room } from "../src/rooms/room.js";

// Offline, file-backed SQLite. Run: node --test scripts/bench_quality_loop.mjs
// The old path is identical except for the missing partial index (baseline 8062d8a).
const idx = "idx_notices_pending_room";
const parents = 128, batch = 16, pairs = 12;
const sizes = [1000, 10000, 100000];

function fixture(n, side) {
  const file = testPath(`notices-${side}-${n}.db`);
  let db = new Store(file);
  db.db.exec(`DROP INDEX ${idx}`);
  db.tx(() => {
    const insert = db.prepare("INSERT INTO pending_notices(parent_room_id,kind,text,drained_at) VALUES(?,?,?,?)");
    for (let i = 0; i < n; i++) insert.run(String(i % parents), "done", "Previous sub-room report " + i, "2026-01-02");
    for (let i = 0; i < 96; i++) insert.run("other:" + i, "done", "Still pending", null);
  });
  let reopenMs = null;
  if (side === "new") {
    db.close();
    const start = performance.now();
    db = new Store(file); // Uses real app startup to upgrade the old schema.
    reopenMs = performance.now() - start;
  }
  return { db, reopenMs };
}

function sample(store, round, idleOnly = false) {
  const lookups = Array.from({ length: batch }, (_, i) => String((round * batch + i) % parents));
  const expected = lookups.map((id, i) => {
    // 75% of room starts have no fresh notice, 1/8 have one, 1/8 have three.
    const count = idleOnly ? 0 : (i % 8 === 0 ? 1 : i % 8 === 4 ? 3 : 0);
    const labels = Array.from({ length: count }, (_, j) => `round:${round}/${id}/${j}`);
    for (const text of labels) store.addNotice({ parent_room_id: id, text });
    return labels;
  });
  const start = performance.now();
  const output = lookups.map(id => store.drainNotices(id));
  const msPerLookup = (performance.now() - start) / batch;
  assert.deepEqual(output.map(rows => rows.map(r => r.text)), expected);
  return msPerLookup;
}

function stats(ms) {
  ms = [...ms].sort((a,b) => a-b);
  return { medianMs: (ms[5] + ms[6]) / 2, p95Ms: ms[Math.ceil(ms.length * 0.95) - 1] };
}

// Product orchestration path: persist a user message, compose five prompts,
// persist all five replies and events. Replace only inference with fixed answers.
async function measureRoomRounds(ab, history) {
  const reply = id => "### Status report: " + id + "\n- Scope: local queue delivery across independently stored rooms.\n- Result: the worker received its prompt and returned the expected synthetic work product.\n- Next: hand over the transcript for review.";
  const ids = ["chief", "planner", "analyst", "author", "reviewer"];
  const rooms = await Promise.all(ab.map(async (store, i) => {
    const record = store.upsertRoom({ room_id: "bench-" + i, owner_id: ids[0], title: "Quality loop" });
    store.setRoomMembers(record.room_id, ids.map(bot_id => ({ bot_id, permissions: defaultPermissions() })));
    const room = new Room({ record, store, events: new EventBus(store) });
    await room.loadMembers();
    room.runnerFor = id => ({ run: async () => {
      assert.deepEqual(room.fileSpace.list(), []); // real local read, deterministic provider seam
      return { text: reply(id), toolsUsed: ["room_file_list"], toolResults: [{name: "room_file_list", ok: true}], ms: 0 };
    } });
    return room;
  }));
  const results = [[], []];
  try {
    for (let r = -1; r < pairs; r++) for (const i of (r % 2 ? [1, 0] : [0, 1])) {
      const room = rooms[i], store = ab[i];
      store.addNotice({ parent_room_id: room.room_id, text: "Sub-room report " + r });
      const start = performance.now();
      await room.say({ content: "Prepare a status update " + r });
      await room._queue;
      const elapsed = performance.now() - start;
      const tail = store.listRoomMessages(room.room_id).slice(-6);
      assert.deepEqual(tail.map(m => m.speaker), ["user", ...ids]);
      assert.deepEqual(tail.slice(1).map(m => m.content), ids.map(reply));
      assert.equal(store.listNotices(room.room_id).length, 0);
      if (r >= 0) results[i].push(elapsed);
    }
    const [baseline, candidate] = results.map(stats);
    console.log(JSON.stringify({ history, workload: "one full local round; five scripted replies; no network/model",
      pairs, baseline, candidate, medianSpeedup: baseline.medianMs / candidate.medianMs }));
  } finally { for (const room of rooms) room.dispose(); }
}

for (const n of sizes) test(`room round notice lookup with ${n} drained records`, async () => {
  const old = fixture(n, "old"), next = fixture(n, "new");
  try {
    const ab = [old.db, next.db];
    const plans = ab.map(s => s.prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM pending_notices WHERE parent_room_id=? AND drained_at IS NULL ORDER BY id ASC"
    ).all("0").map(r => r.detail).join("; "));
    assert.match(plans[0], /SCAN pending_notices/);
    assert.ok(plans[1].includes(idx));
    for (const db of ab) sample(db, 1000); // prime caches; excluded
    for (const idleOnly of [true, false]) {
      const results = [[], []];
      for (let r=0; r<pairs; r++) {
        for (const i of (r % 2 ? [1,0] : [0,1])) results[i].push(sample(ab[i], r, idleOnly));
      }
      const [baseline, candidate] = results.map(stats);
      console.log(JSON.stringify({ node: process.version, platform: process.platform, history: n,
        rooms: parents, batch, pairs, workload: idleOnly ? "empty queue" : "mixed queue",
        baseline, candidate, medianSpeedup: baseline.medianMs / candidate.medianMs, plans,
        existingDbReopenIncludingIndexMs: next.reopenMs }));
    }
    await measureRoomRounds(ab, n);
  } finally { old.db.close(); next.db.close(); }
});
