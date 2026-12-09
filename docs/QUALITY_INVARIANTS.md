# Update checker: release provenance and request bounds

Scope: `createUpdateChecker` in `src/update_status.js`, as used by the update-status endpoint.
Run `node --test tests/quality_invariants.test.mjs` from the repository root. No
network, real clock, credentials, or installed app is used by this model check.

## Abstract transition system

Fix an installed stable version. An observation is
`(status, stale, latest_version, release_url, checked_at)`. Keep ghost state
`L` (the most recent validated release and its successful check time, or none),
the outcome of the last attempt, elapsed time since that attempt, and whether a
request is pending. A validated release here is a stable published record with
both matching, non-empty uploaded Windows assets; this is a metadata criterion,
not a claim about installer contents.

| Event | Abstract rule |
| --- | --- |
| New check while a request is pending | Join it without fetching again, irrespective of refresh mode. |
| Check without a pending request | On first check, fetch. Otherwise reuse the observation until elapsed time reaches 20 seconds for manual refresh, 5 minutes for automatic retry after failure, or 20 minutes for automatic refresh after success. Equality permits a new request. |
| Validated response | Replace L and its timestamp. Return available iff its version exceeds installed; otherwise current. Stale is false. |
| Failed response, no L | No version or success time may appear. Return unavailable. |
| Failed response with L | Keep the version, release URL and timestamp from L. Return stale available only if L was newer; otherwise return stale unavailable. A failure never establishes that the installed app is current. |

**Inductive claim (abstract specification).** For any finite event history,
if the observation advertises an update, its version and timestamp equal
those of the most recent validated newer release, **and no subsequent
validated equal or older release exists**. Initially there is no L and no
offer. Starting or joining a pending request and returning a cached result
preserve L and its observation. A success replaces both; by the success rule
only a newer L creates an offer. A failure cannot replace L; by the failure
rule only an existing newer L can retain an offer. These are all abstract
transitions, completing the induction. The same cases give the stronger
identity property that a failed refresh cannot invent a new successful
timestamp. This is a proof about the specification, not a machine-checked
refinement proof for the JavaScript implementation.

## Implementation check and limits

The deterministic test calls the actual exported checker through an injected
clock and mock transport. It covers 8 reachable history representatives:
initial; failed with no success; and fresh/stale versions of older, equal
and newer release histories. For each it checks both refresh modes; ages
0, 1 and one millisecond before/at/after each of the three TTLs; and each of
older/equal/newer/network failure/missing checksum. Total: **880 cases**.
Each eligible fetch is deliberately held pending and joined by an opposite-mode
caller before completion. Every comparison includes the complete returned
record and fetch count. This checks concrete outcomes, not a copy of the
production parser. Random seeds are unnecessary.

No counterexample was observed in these cases. Five isolated in-memory mutations
were detected by the suite: equality at TTL treated as too early, equal version
presented as newer, stale available offer dropped, pending request not joined,
and missing checksum accepted. The comparison assumes a monotonic finite test
clock, one installed stable version, representative release versions, and a
controlled async transport. It does not cover arbitrary clock changes, all
version strings, all schedules, future changes to GitHub metadata, or installation.
