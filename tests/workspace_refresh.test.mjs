import test from "node:test";
import assert from "node:assert/strict";
import { setupHeadlessDOM } from "./_helpers/headless_dom.mjs";

setupHeadlessDOM();
const { refreshRooms, state } = await import("../web/js/store.js");
const { api } = await import("../web/js/api.js");

test("a late room list or network error cannot replace a newer successful refresh", async (t) => {
  for (const fail of [false, true]) {
    const old = Promise.withResolvers();
    const apiRooms = t.mock.method(api, "rooms", () => old.promise);
    const first = refreshRooms({ showSkeleton: true });
    apiRooms.mock.mockImplementation(async () => ({ rooms: [{ room_id: "current" }] }));
    await refreshRooms();
    if (fail) {
      old.reject(new Error("offline"));
      await assert.rejects(first, /offline/);
    } else {
      old.resolve({ rooms: [{ room_id: "stale" }] });
      await first;
    }
    assert.deepEqual(state.rooms.map((room) => room.room_id), ["current"]);
    assert.equal(state.roomsError, "");
    assert.equal(state.roomsLoading, false);
    apiRooms.mock.restore();
  }
});
