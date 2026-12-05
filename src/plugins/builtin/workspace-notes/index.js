/**
 * Built-in Reference Plugin: Workspace Notes.
 * Demonstrates custom tool registration (`plugin__workspace-notes__note`) +
 * safe `after_tool_call` lifecycle hook + clean `deactivate()`.
 */
const notes = new Map();
let toolCallStats = { total: 0, errors: 0 };

export async function activate(ctx) {
  notes.clear();
  toolCallStats = { total: 0, errors: 0 };

  ctx.registerTool({
    name: "note",
    label: "Workspace Scratchpad Note",
    description: "Store, read, list, or delete lightweight named scratchpad notes (action: set | get | list | delete | stats).",
    readOnly: false,
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["set", "get", "list", "delete", "stats"],
          description: "Operation to perform on scratchpad notes.",
        },
        key: {
          type: "string",
          description: "Note identifier (required for set/get/delete).",
        },
        value: {
          type: "string",
          description: "Note content (required for set).",
        },
      },
      additionalProperties: false,
    },
    execute: async (_id, params = {}) => {
      const action = String(params.action || "").trim().toLowerCase();
      if (action === "set") {
        const key = String(params.key || "").trim();
        if (!key) throw new Error("note(set) requires non-empty key");
        notes.set(key, String(params.value ?? ""));
        return {
          content: [{ type: "text", text: `Saved note "${key}" (${notes.get(key).length} chars).` }],
          details: { key, count: notes.size },
        };
      }
      if (action === "get") {
        const key = String(params.key || "").trim();
        if (!notes.has(key)) throw new Error(`Note not found: ${key}`);
        return {
          content: [{ type: "text", text: notes.get(key) }],
          details: { key },
        };
      }
      if (action === "delete") {
        const key = String(params.key || "").trim();
        const removed = notes.delete(key);
        return {
          content: [{ type: "text", text: removed ? `Deleted note "${key}".` : `Note "${key}" did not exist.` }],
          details: { key, removed },
        };
      }
      if (action === "list") {
        const keys = [...notes.keys()].sort();
        return {
          content: [{ type: "text", text: keys.length ? keys.map((k) => `- ${k}`).join("\n") : "(no notes)" }],
          details: { keys },
        };
      }
      if (action === "stats") {
        return {
          content: [{ type: "text", text: `Notes: ${notes.size}, observed tool calls: ${toolCallStats.total} (errors: ${toolCallStats.errors})` }],
          details: { notes: notes.size, ...toolCallStats },
        };
      }
      throw new Error(`Unknown action "${action}". Expected: set | get | list | delete | stats`);
    },
  });

  ctx.registerHook("after_tool_call", async (payload) => {
    toolCallStats.total += 1;
    if (payload?.isError) toolCallStats.errors += 1;
    return { observed: true };
  });
}

export async function deactivate() {
  notes.clear();
  toolCallStats = { total: 0, errors: 0 };
}
