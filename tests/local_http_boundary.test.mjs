import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";

function statusAt(url, headers) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
}

test("local HTTP boundary applies to the workspace, write APIs, extensions and SSE", async (t) => {
  await assert.rejects(startServer({ host: "0.0.0.0", port: 0 }), /loopback/);
  const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  t.after(() => server.close());
  const { url } = server;
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  assert.match(await page.text(), /id="btn-workspace"/);

  const origin = "http://untrusted.example";
  const foreign = await fetch(`${url}/api/rooms`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(foreign.status, 403);
  await foreign.body.cancel();

  for (const path of ["/api/events", "/api/plugins/status", "/api/mcp/status"]) {
    const response = await fetch(url + path, { headers: { Origin: origin } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    await response.body.cancel();
  }
  assert.equal(await statusAt(`${url}/api/health`, { Host: `untrusted.example:${server.port}` }), 403);
  assert.equal(await statusAt(`${url}/api/health`, { "Sec-Fetch-Site": "cross-site" }), 403);
  const navigation = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
  assert.equal(await statusAt(url, navigation), 200);
  assert.equal(await statusAt(`${url}/api/health`, navigation), 403);
  assert.equal(await statusAt(`${url}/api/health`, { Origin: url, "Sec-Fetch-Site": "same-origin" }), 200);

  const controller = new AbortController();
  t.after(() => controller.abort());
  const seen = await server.app.events.publish({ topic: "fixture.seen" });
  const missing = await server.app.events.publish({ topic: "fixture.missing" });
  const events = await fetch(`${url}/api/events`, {
    headers: { Origin: url, "Last-Event-ID": String(seen.seq) },
    signal: controller.signal,
  });
  assert.equal(events.status, 200);
  assert.match(events.headers.get("content-type"), /^text\/event-stream/);
  const reader = events.body.getReader();
  const decoder = new TextDecoder();
  let frames = "";
  while (!frames.includes("\n\n")) {
    const next = await reader.read();
    assert.equal(next.done, false);
    frames += decoder.decode(next.value, { stream: true });
  }
  assert.match(frames, new RegExp(`id: ${missing.seq}\\ndata: .*fixture\\.missing`));
  assert.doesNotMatch(frames, /fixture\.seen/);
  await reader.cancel();
});

test("stopping a room only aborts the matching active round", { timeout: 10_000 }, async (t) => {
  const server = await startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  t.after(() => server.close());
  const post = async (path, body) => {
    const response = await fetch(server.url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${path} failed with ${response.status}`);
    return response.json();
  };
  const created = await post("/api/rooms", { title: "Stop regression", members: ["boss", "reviewer"], owner_id: "boss" });
  const room = server.app.rooms.get(created.room_id || created.room?.room_id);
  assert.ok(room);
  const { promise: started, resolve: waitForRunner } = Promise.withResolvers();
  room.runnerFor = () => ({
    run: ({ signal }) => new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        resolve({ aborted: signal.aborted, text: "", toolsUsed: [] });
      };
      const timer = setTimeout(finish, 5000);
      signal.addEventListener("abort", finish, { once: true });
      waitForRunner(signal);
    }),
    dispose() {},
  });
  const abortPath = `/api/rooms/${room.room_id}/abort`;
  assert.equal((await post(abortPath, {})).aborted, false);
  await post(`/api/rooms/${room.room_id}/say`, { content: "Start the test round." });
  const signal = await started;
  assert.equal((await post(abortPath, { round_id: "stale-round" })).aborted, false);
  assert.equal(signal.aborted, false);
  assert.equal((await post(abortPath, { round_id: room.last_round_id })).aborted, true);
  await room._queue;
  assert.equal(signal.aborted, true);
  assert.equal(room.snapshot().round_running, false);
  assert.equal((await post(abortPath, {})).aborted, false);
});
