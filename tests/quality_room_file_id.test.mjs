import "./_helpers/env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { FileSpace } from "../src/rooms/files.js";
import { createRoomTools } from "../src/rooms/tools.js";
import { testPath } from "./_helpers/env.mjs";

test("missing room file IDs offer only one room-scoped near match and never read it automatically", async () => {
  const current=["ecd95320","ffffffff"], outside=["deadbeef"];
  const calls=[];
  const store={
    getRoomFile(room,id) { calls.push(["get",room,id]); return null; },
    listRoomFiles(room) { calls.push(["list",room]); return (room==="mine"?current:outside).map(file_id=>({file_id})); },
  };
  const space=new FileSpace({ roomId:"mine", root:testPath("scoped-id-fixture"), store });
  const variants=["ecdd95320","ecd9532","ecd95321","ECD95321"];
  for(const fileId of variants) {
    const before=calls.length;
    assert.throws(()=>space.readPage({fileId}),err=>err.code==="ROOM_FILE_ID_NOT_FOUND" && /file_id=ecd95320/.test(err.message));
    assert.deepEqual(calls.slice(before),[["get","mine",fileId],["list","mine"]]);
  }
  assert.throws(()=>space.readPage({fileId:"deadbee"}),err=>!err.message.includes("deadbeef") && /room_file_list/.test(err.message));
  const readTool=createRoomTools({room:{room_id:"mine"},botId:"librarian",fileSpace:space}).find(t=>t.name==="room_file_read");
  await assert.rejects(readTool.execute("replayed-call",{file_id:"ecdd95320"}), /Verify file_id=ecd95320 and retry/);
  current.push("ecd95322");
  assert.throws(()=>space.readPage({fileId:"ecd95321"}),err=>!/file_id=ecd9532[02]/.test(err.message) && /room_file_list/.test(err.message));
  assert.throws(()=>space.readPage({fileId:"bad/path"}),err=>/room_file_list/.test(err.message));
});
