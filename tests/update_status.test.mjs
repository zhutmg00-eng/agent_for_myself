import "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createUpdateChecker, LATEST_RELEASE_API, RELEASES_URL } from "../src/update_status.js";
import { startServer } from "../src/api/server.js";

const data = (version = "0.3.10", extras = {}) => ({
  tag_name: "v" + version, draft: false, prerelease: false, published_at: "2026-12-08T01:00:00Z",
  html_url: "https://other.invalid/", assets: [
    {name: "AgentFusion-" + version + "-win-x64-setup.exe", size: 1234, state: "uploaded", browser_download_url: "https://other.invalid/not-used.exe"},
    {name: "AgentFusion-" + version + "-win-x64-setup.exe.sha256", size: 90, state: "uploaded"},
  ], ...extras,
});
const ok = (payload) => ({ok: true, json: async () => payload});

test("GitHub update check uses a fixed metadata URL, numeric version order and a canonical release link", async () => {
  const checker = createUpdateChecker({currentVersion: "0.3.9", fetchImpl: async (url, opts) => {
    assert.equal(url, LATEST_RELEASE_API);
    assert.equal(opts.redirect, "error");
    assert.ok(opts.signal);
    assert.equal(Object.keys(opts.headers).sort().join(","), "accept,user-agent");
    return ok(data());
  }});
  const status = await checker.check();
  assert.equal(status.status, "available");
  assert.equal(status.latest_version, "0.3.10");
  assert.equal(status.release_url, RELEASES_URL + "/tag/v0.3.10");
  assert.ok(status.checked_at);
  for (const currentVersion of ["0.3.10", "0.4.0", "9.0.0"]) {
    const checker = createUpdateChecker({currentVersion,fetchImpl: async () => ok(data())});
    assert.equal((await checker.check()).status, "current");
  }
});

test("drafts, prereleases, suspicious tags, or missing assets never become update offers", async () => {
  for (const extras of [
    {draft: true}, {prerelease: true}, {published_at: null}, {assets: []},
    {tag_name: "v1.0.0/nonsense"}, {tag_name: "v1.0.0-rc.1"},
    {assets: [{name:"AgentFusion-0.3.10-win-x64-setup.exe",size:1024,state:"uploaded"}]},
  ]) {
    const result = await createUpdateChecker({currentVersion:"0.3.5",fetchImpl:async () => ok(data("0.3.10", extras))}).check();
    assert.equal(result.status, "unavailable");
    assert.equal(result.release_url, RELEASES_URL);
  }
  const checker = createUpdateChecker({currentVersion:"not-an-installer-version",fetchImpl:async () => assert.fail("unsupported version must not check")});
  assert.equal((await checker.check()).status, "unsupported");
});

test("concurrent users coalesce, refresh requests cool down, and network errors don't imply up to date", async () => {
  let clock = 1000, calls = 0, offline = false, completeFirst;
  const checker = createUpdateChecker({currentVersion:"0.3.10",now:()=>clock,fetchImpl:async () => {
    calls++;
    if (calls===1) await new Promise(resolve => { completeFirst = resolve; });
    if (offline) throw Error("timeout");
    return ok(data());
  }});
  const one = checker.check(), two = checker.check({refresh:true});
  completeFirst();
  assert.equal((await one).status, "current");
  assert.equal((await two).status, "current");
  assert.equal(calls, 1);
  clock += 19000;
  await checker.check({refresh:true});
  assert.equal(calls, 1);
  clock += 2000;
  offline = true;
  const result = await checker.check({refresh:true});
  assert.equal(result.status, "unavailable");
  assert.equal(result.stale, true);
  assert.equal(result.latest_version, "0.3.10");
  clock += 60_000;
  await checker.check();
  assert.equal(calls, 2);
});

test("workbench HTTP update endpoint reports the actual app version without browser caching", async (t) => {
  let called = 0;
  const svc = await startServer({host:"127.0.0.1",port:0,skipGateway:true,updateFetch:async () => {called++;return ok(data("0.3.10"));}});
  t.after(()=>svc.close());
  assert.equal(called,0);
  const prefsUrl = svc.url + "/api/update/preferences";
  const put = body => fetch(prefsUrl, {method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  assert.deepEqual(await (await fetch(prefsUrl)).json(), {enabled:true,dismissed_version:null});
  assert.equal((await put({enabled:"not a boolean"})).status,400);
  assert.equal((await put({dismissed_version:"v/../../"})).status,400);
  assert.deepEqual(await (await put({enabled:false})).json(), {enabled:false,dismissed_version:null});
  assert.deepEqual(await (await put({dismissed_version:"0.3.10"})).json(), {enabled:false,dismissed_version:"0.3.10"});
  assert.deepEqual(await (await fetch(prefsUrl)).json(), {enabled:false,dismissed_version:"0.3.10"});
  assert.equal(called,0);
  const res = await fetch(svc.url + "/api/update/status");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const answer = await res.json();
  assert.equal(answer.status, "available");
  assert.equal(answer.current_version, svc.app.version);
  await fetch(svc.url + "/api/update/status?refresh=1");
  assert.equal(called,1);
});

test("public update metadata is pinned to the repository ID rather than a renamed slug", () => {
  assert.equal(LATEST_RELEASE_API, "https://api.github.com/repositories/1448093091/releases/latest");
  assert.equal(RELEASES_URL, "https://github.com/zhutmg00-eng/AgentFusion/releases");
});
