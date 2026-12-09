import { testPath } from "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.js";

test("sparse room pages compose for unequal widths; context-tail reads retain their own boundary", () => {
  const store = new Store(testPath("page-invariants.db"));
  try {
    // Every subset is a different room; shared seq values must never bleed between rooms.
    const slots = [1, 4, 7, 12], rows = new Map();
    const put = store.prepare("INSERT INTO room_messages(room_id,seq,content) VALUES(?,?,?)");
    store.tx(() => {
      for (let mask = 0; mask < 1 << slots.length; mask++) {
        const room = "mask-" + mask;
        const model = slots.filter((_, i) => mask & (1 << i)).map(n => [n, room + ":" + n]);
        rows.set(room, model);
        for (const [seq, text] of [...model].reverse()) put.run(room, seq, text);
      }
    });
    const pairs = messages => messages.map(m => [m.seq, m.content]);
    for (const [room, model] of rows) {
      const page = (afterSeq, limit) => pairs(store.listRoomMessagePage(room, {afterSeq, limit}));
      // A zero-sized *page* is empty; the legacy context method uses zero for *all* messages.
      assert.deepEqual(page(0, 0), []);
      assert.deepEqual(pairs(store.listRoomMessages(room, 0)), model);
      for (let width = 1; width <= 5; width++) {
        const cut = Math.max(0, model.length - width);
        const boundary = model[cut - 1]?.[0] ?? 0;
        assert.deepEqual(pairs(store.listRoomMessages(room, width)), model.slice(cut));
        assert.deepEqual(page(boundary, width), model.slice(cut));
      }
      for (let cursor = 0; cursor <= 13; cursor++) {
        const suffix = model.filter(([seq]) => seq > cursor);
        for (let a = 0; a <= 3; a++) {
          const first = page(cursor, a);
          assert.deepEqual(first, suffix.slice(0, a));
          for (let b = 0; b <= 3; b++) {
            const next = first.at(-1)?.[0] ?? cursor;
            const oracle = suffix.slice(0, a + b);
            assert.deepEqual([...first, ...page(next, b)], oracle, JSON.stringify({room, cursor, a, b}));
            assert.deepEqual(page(cursor, a + b), oracle);
          }
        }
      }
    }
  } finally { store.close(); }
});
