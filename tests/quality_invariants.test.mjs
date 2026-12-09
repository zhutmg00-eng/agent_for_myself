import test from "node:test";
import assert from "node:assert/strict";
import { createUpdateChecker, RELEASES_URL } from "../src/update_status.js";

// Independent executable specification. The fixtures never contact GitHub or touch user data.
const installed = "3.0.0";
const epoch = Date.UTC(2026, 0, 1);
const releases = { older: "2.99.99", equal: installed, newer: "3.0.1" };
const outcomes = [...Object.keys(releases), "offline", "missingChecksum"];
const manual = 20_000, retry = 300_000, normal = 1_200_000;
const ages = [...new Set([0, 1, ...[manual, retry, normal].flatMap(t => [t - 1, t, t + 1])])];
const url = version => RELEASES_URL + "/tag/v" + version;
const baseline = {current_version: installed, status: "unavailable", stale: false, latest_version: null, release_url: RELEASES_URL, checked_at: null};

function fixture(outcome) {
  if (outcome === "offline") throw Error("offline (fixture)");
  const version = releases[outcome] ?? releases.newer;
  const name = "AgentFusion-" + version + "-win-x64-setup.exe";
  const names = outcome === "missingChecksum" ? [name] : [name, name + ".sha256"];
  return {ok: true, json: async () => ({
    tag_name: "v" + version, draft: false, prerelease: false, published_at: "2026-01-01T00:00:00Z",
    assets: names.map(name => ({name, state: "uploaded", size: 1})),
  })};
}

function observe(history, outcome, time) {
  if (Object.hasOwn(releases, outcome)) return {
    ...baseline, latest_version: releases[outcome], status: outcome === "newer" ? "available" : "current",
    release_url: url(releases[outcome]), checked_at: new Date(time).toISOString(),
  };
  if (history.latest_version === null) return {...baseline};
  return {...history, status: history.status === "available" ? "available" : "unavailable", stale: true};
}

// Fresh initial state, failure with no prior result, and fresh/stale variants of each successful result.
const prefixes = [[], ["offline"], ...Object.keys(releases).flatMap(x => [[x], [x, "offline"]])];
test("bounded updater model: freshness, last-known release, cooldown boundaries and in-flight coalescing", async () => {
  let cases = 0;
  for (const prefix of prefixes) for (const refresh of [false, true]) for (const age of ages) for (const outcome of outcomes) {
    let clock = epoch, next = "offline", requests = 0, barrier;
    const checker = createUpdateChecker({currentVersion: installed, now: () => clock, fetchImpl: async () => {
      requests++;
      if (barrier) await barrier;
      return fixture(next);
    }});
    let expected = {...baseline};
    for (const step of prefix) {
      clock += normal + 1; next = step;
      expected = observe(expected, step, clock);
      assert.deepEqual(await checker.check(), expected, "setup: " + prefix.join(","));
    }
    const callsBefore = requests;
    clock += age; next = outcome;
    const lastFailed = prefix.at(-1) === "offline";
    const shouldFetch = prefix.length === 0 || age >= (refresh ? manual : lastFailed ? retry : normal);
    const trace = JSON.stringify({prefix, refresh, age, outcome});
    let release;
    barrier = new Promise(resolve => { release = resolve; });
    const first = checker.check({refresh});
    // A follower in the opposite mode must join a real pending fetch, even when its own TTL differs.
    const follower = shouldFetch ? checker.check({refresh: !refresh}) : null;
    release();
    const got = await first;
    assert.equal(requests - callsBefore, Number(shouldFetch), trace);
    if (shouldFetch) expected = observe(expected, outcome, clock);
    assert.deepEqual(got, expected, trace);
    if (follower) assert.deepEqual(await follower, expected, trace);
    cases++;
  }
  assert.equal(cases, 880);
});
