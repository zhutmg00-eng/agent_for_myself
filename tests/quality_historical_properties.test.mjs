import { TEST_DATA_ROOT } from "./_helpers/env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FileSpace } from "../src/rooms/files.js";
import { createRoomTools } from "../src/rooms/tools.js";

// Regression e42fb7a: a long attachment used to expose just its head and tail.
// Generate immutable files; trust the source text, not a second call to readPage.
const BASE = 0xe42fb7a;
const CASES = 32;
const seedAt = i => (BASE + Math.imul(i, 0x9e3779b1)) >>> 0;
const HIT = "NEEDLE-\u8bc1\u{1f4ce}";
function corpus(seed) {
  let state = seed >>> 0;
  function int(n) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * n);
  }
  const tokens = ["a", "\u6c49", "\u0301", "\u{1f5c2}", "\t", "\u{1f680}", "7", " "];
  const text = n => Array.from({ length: n }, () => tokens[int(tokens.length)]).join("");
  const lines = Array.from({ length: 8 + int(78) }, () => text(int(85)));
  const pos = 1 + int(lines.length - 2);
  const before = [1, 2999, 5998, 6000, 7250][int(5)];
  lines[pos] = text(before) + HIT + text(6500 - int(800));
  for (let i = 0; i < lines.length; i++) if (i !== pos && int(4) === 0) lines[i] += HIT;
  if (seed % 3 === 0) lines[0] = "";
  if (seed % 2 === 0) lines.push("");
  const breaks = ["\r", "\n", "\r\n"];
  const source = lines.map((line, index) => (index ? breaks[int(3)] : "") + line).join("");
  // Independent normalization handles adjacent CR/LF around empty lines.
  return { source, lines: source.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n") };
}
function fixture(seed, source) {
  const rec = { file_id: "f" + seed.toString(16), path: seed.toString(16) + ".txt" };
  const space = new FileSpace({
    roomId: "property",
    root: path.join(TEST_DATA_ROOT, "fixtures"),
    store: { getRoomFile: (room, id) => room === "property" && id === rec.file_id ? rec : null },
  });
  fs.writeFileSync(path.join(space.root, rec.path), source);
  return { id: rec.file_id, space };
}
function advanced(a, b) {
  return b.start_line > a.start_line ||
    (b.start_line === a.start_line && b.start_column > a.start_column);
}

test("e42fb7a: bounded pages reconstruct every source code point in order", t => {
  let pages = 0;
  for (let i = 0; i < CASES; i++) {
    const seed = seedAt(i), label = "seed=0x" + seed.toString(16);
    const { source, lines } = corpus(seed);
    const { id, space } = fixture(seed, source);
    let cursor = { start_line: 1, start_column: 1 };
    const chunks = [];
    do {
      const page = space.readPage({ fileId: id, startLine: cursor.start_line,
        startColumn: cursor.start_column, lineCount: [1, 3, 60, 100][i % 4] });
      assert.equal(page.file_id, id, label);
      assert.equal(page.total_lines, lines.length, label);
      assert.ok(page.content.length <= 6000 && page.content.isWellFormed(), label);
      if (chunks.length && cursor.start_column === 1) chunks.push("\n");
      chunks.push(page.content);
      if (page.next) {
        assert.ok(advanced(cursor, page.next), label + ": continuation must advance");
        assert.ok(page.next.start_line <= lines.length, label);
        assert.ok(page.next.start_column <= [...lines[page.next.start_line - 1]].length + 1, label);
      }
      cursor = page.next;
      pages++;
    } while (cursor);
    assert.equal(chunks.join(""), lines.join("\n"), label);
  }
  t.diagnostic(CASES + " seeded documents, " + pages + " ordinary pages");
});

test("e42fb7a: tool continuations recover every matching row once with its actual evidence", async t => {
  let pages = 0, hits = 0;
  for (let i = 0; i < CASES; i++) {
    const seed = seedAt(i), label = "seed=0x" + seed.toString(16);
    const { source, lines } = corpus(seed);
    const { id, space } = fixture(seed, source);
    const tool = createRoomTools({ room: { room_id: "property" }, botId: "reader", fileSpace: space })
      .find(x => x.name === "room_file_read");
    const expected = lines.flatMap((s, n) => s.includes(HIT) ? [n + 1] : []);
    const actual = [];
    let cursor = { contains: HIT, start_line: 1, start_column: 1 };
    do {
      const result = await tool.execute("property", { file_id: id, line_count: [1, 2, 13][i % 3], ...cursor });
      const d = result.details;
      assert.equal(d.file_id, id, label);
      assert.equal(d.paged, true, label);
      const rendered = result.content[0].text;
      const rows = [...rendered.matchAll(/^\[(\d+)\] ([^\r\n]*)$/gm)];
      assert.equal(rows.length, d.matched, label);
      for (const [, number, excerpt] of rows) {
        actual.push(Number(number));
        assert.ok(excerpt.includes(HIT) && lines[Number(number) - 1]?.includes(excerpt), label);
      }
      if (d.next) {
        assert.ok(advanced(cursor, d.next), label);
        assert.equal(d.next.contains, HIT, label);
      }
      cursor = d.next;
      pages++;
    } while (cursor);
    assert.deepEqual(actual, expected, label);
    hits += actual.length;
  }
  t.diagnostic(CASES + " seeded documents, " + pages + " tool pages, " + hits + " independent matches");
});
