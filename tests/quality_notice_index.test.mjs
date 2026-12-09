import { testPath } from "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.js";

test("a migrated notice queue preserves per-room insertion order, pending/drained state, and history across reopens", () => {
  const file = testPath("notice-property.db");
  let db = new Store(file);
  const expected = new Map(), history = new Map();
  const room = i => "r" + (i % 11);
  let seed = 0x4e4f5449;
  const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0);
  const texts = rows => rows.map(r => r.text);
  try {
    db.db.exec("DROP INDEX idx_notices_pending_room"); // previously installed database
    for (let i=0; i<840; i++) {
      const id = room(rand()), op = rand() % 9;
      if (!expected.has(id)) { expected.set(id, []); history.set(id, []); }
      if (op < 5) {
        const text = "report-" + i;
        db.addNotice({ parent_room_id: id, text });
        expected.get(id).push(text); history.get(id).push(text);
      } else if (op < 7) {
        assert.deepEqual(texts(db.drainNotices(id)), expected.get(id));
        expected.set(id, []);
      } else {
        assert.deepEqual(texts(db.listNotices(id)), expected.get(id));
        assert.deepEqual(texts(db.listNotices(id, { includeDrained: true })), history.get(id));
      }
      if (i % 210 === 209) { db.close(); db = new Store(file); }
    }
    for (const [id, pending] of expected) {
      assert.deepEqual(texts(db.drainNotices(id)), pending);
      assert.deepEqual(db.drainNotices(id), []);
      assert.deepEqual(texts(db.listNotices(id, { includeDrained: true })), history.get(id));
    }
  } finally { db.close(); }
});
