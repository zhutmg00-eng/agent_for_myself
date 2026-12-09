import { publicText } from "../../web/js/public-text.js";

// Explicit public display fields; never return execution payloads, raw tool calls, or model reasoning.
const fields = {
  turn_completed:["speaker","member","content","seq","timestamp","evidence"],
  task_assigned:["member","bot_id","assignee","assigned_by","task","instruction","thinking_level"],
  member_mentioned:["speaker","mentioned"],
  file_saved:["file_id","fileId","path","description"],
  file_moved:["file_id","fileId","old_path","from","oldPath","new_path","to","newPath"],
  subgroup_report:["sub_room_id","child_room_id","room_id","topic","title","report","summary","content"],
  permission_changed:["member","bot_id"],
  context_policy_changed:["policy"],
  circuit_breaker_tripped:[],
};
export const timelineKinds = Object.freeze(Object.keys(fields));
export function publicTimelineEvent(roomId, row) {
  const kind = row.topic.slice(("room."+roomId+".").length);
  if (row.topic !== "room."+roomId+"."+kind || !Object.hasOwn(fields,kind)) return null;
  const input = row.payload || {}, payload = {};
  for (const key of fields[kind]) {
    if (typeof input[key] === "string") payload[key] = publicText(input[key]);
    else if (key === "seq" && Number.isSafeInteger(input.seq)) payload.seq = input.seq;
  }
  if (kind === "turn_completed" && /^Tool failure\b/i.test(payload.content || "")) payload.content = "工具调用失败。";
  if (kind === "subgroup_report" && Array.isArray(input.members)) payload.members = input.members.filter(x=>typeof x==="string").map(publicText);
  return {seq:row.seq,ts:row.ts,topic:row.topic,payload};
}
