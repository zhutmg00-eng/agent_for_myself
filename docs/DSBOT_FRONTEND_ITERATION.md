# DS Bot front-end iteration

Baseline: the actual collaboration workspace from the linked Windows session, including its pending local changes. The separate quality-loop branch and the installed desktop app were not overwritten.

Reference: [DS Bot desktop navigation](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/screenshots/responsive-layout/desktop-original-vs-fixed.png) and [compact composer](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/screenshots/responsive-layout/phone-navigation-states-accepted.png). These are visual and interaction references, not copied assets or runtime dependencies.

1. Verify navigation: restore recent tasks on workspace home, make the existing Chief destination easier to reach, and keep project/file/group shortcuts and the task queue. Test with Edge before the next change.
2. Verify editing: launch an inline composer from the desktop workspace, keep the focused dialog for compact windows and Ctrl+N, preserve draft and attachment state. The screenshot pass exposed a translucent modal during entry and an over-tall desktop form; remove the opacity transition and compress the desktop secondary column. Re-run the same tests, including duplicate template insertion.
3. Verify handoffs: record the authenticated assigning member when provided, show a sender-to-recipient arrow only for recorded attribution, and label older entries with no sender. Test real event replay and live SSE in a local fixture; validate keyboard dismissal. The narrow preview exposed a strip of disabled background; fill the viewport width below 600px.

The browser runner is `node scripts/smoke_dsbot_frontend.mjs`, using isolated SQLite data with no provider traffic. `AF_SMOKE_OUT` can be set to a local screenshot folder. The desktop check launches the actual Windows package separately with isolated data.

## Windows folder picker and effort in chat

The prior trial split off before the native folder picker was integrated. In the desktop project dialog, “选择文件夹…” now invokes Electron's native open-directory picker through the local top-frame bridge. A cancelled selection leaves the existing input unchanged. After confirming the binding, the dialog closes and the project remains selected after restart. The browser keeps its in-app directory picker.

Chief, direct chat, and group/task replies now expose “思考强度” next to the composer. The selected value travels with the new turn rather than changing the persistent model setting; it is restored after success, failure, or abort. Unsupported explicit levels report an error instead of being silently ignored. DeepSeek remains the default model.

Validation: run `node --test tests/chat_effort.test.mjs` for scoped effort, real SDK serialization against an intercepted DeepSeek HTTP request, and the three local HTTP paths. After building the Windows portable package, `node --test tests/chat_desktop_smoke.mjs` checks the Electron bridge with supplied cancel/selection results and the rendered controls. It does not exercise selection inside a visible operating-system dialog.

### Cohesive chat pickers

The DM model picker moved from its native header dropdown into the composer alongside the effort picker. Both use the same app-surface menu, placement logic, selected and focused treatments; the member's “follow global model” choice is preserved. At narrow widths the conversation header no longer compresses names into a vertical column. See `scripts/smoke_chat_pickers.mjs` for desktop, compact, dark, and reduced-motion checks with screenshot support.

### App-wide choice controls

Nine standard single-select sites on the workspace, direct chat, group inspector, member profile, and settings use the same surface, focus, selected and open states as the searchable toolbar picker. Forms are styled at the app root so new single-select settings inherit the treatment. Chromium's customizable select retains native form state, keyboard, option groups and change events. Unsupported engines retain standard controls. The Windows folder picker intentionally still calls the OS. Group shortcuts and mentions share those menu tokens; shortcuts support arrow navigation and Escape.

Run `node scripts/smoke_choice_surfaces.mjs` for the nine actual UI locations, including opening, closing, viewport bounds, directory selection, dark theme and reduced motion. `node scripts/smoke_chat_pickers.mjs` covers the searchable and effort variants.

## Quality integration, UI polish, and packaged Windows verification — 2026-12-09

Selective integration from `agentfusion/quality-loop` into `agentfusion/dsbot-review`, combined with a design-craft pass guided by Hallmark (`modern-minimal`, app-screen scope) and UI UX Pro Max checklists (used strictly as development references, not shipped dependencies). Public release version remains `0.3.5`; no push, release, desktop shortcut, or `D:\AgentFusion` changes were made.

### Backend, collaboration, and storage improvements

- **Indexed notice queue & paginated room history**: ported `idx_notices_pending_room`, SQL range pagination (`listRoomMessagePage`), and range-filtered archived evidence (`listStatuses`). Local Node 24.16.0 / Windows benchmarks:
  - `node --test scripts/bench_quality_loop.mjs` (100,000 drained notices, 12 alternating pairs): empty queue median `19.94 ms → 0.0051 ms` (3,877×), mixed queue median `19.62 ms → 0.0248 ms` (793×), full local 5-reply round median `23.13 ms → 4.50 ms` (5.14×).
  - `AF_ROOM_HISTORY_BENCH=1 node --test tests/quality_room_history.test.mjs` (100,000 rows, 12 alternating pairs): legacy median `336.49 ms → 0.785 ms` (428.6×), P95 `362.00 ms → 1.157 ms`.
- **Execution correctness & diagnostics**: ported forward-progress oracle history fix (compare against prior turns before pushing current fingerprint), one-edit room `file_id` recovery hint without auto-read, bounded 12-item room-scoped tool failure diagnostics (`<details class="task-tool-issues">`), and bounded recent public task timeline (`view=timeline`) with SSE protection.
- **Dual effort semantics & multi-provider contract matrix**:
  - User-explicit chat effort (Chief, DM, group composer) remains strict (`strictThinkingLevel: true`) and surfaces actionable Chinese guidance (`formatUnsupportedEffortError`) listing supported levels or reminding users that 「默认」 always sends cleanly.
  - Coordinator-delegated `room_assign_task(thinking_level=...)` scopes effort per unit (`strictThinkingLevel: false`), gracefully falls back without failing multi-agent rounds on unsupported providers, restores defaults on completion/error/abort, and displays `思考强度：...` on handoff cards.
  - `tests/provider_effort_matrix.test.mjs` verifies OpenAI, DeepSeek, OpenRouter, Groq, Gemini, GLM, Z.AI, Qwen, Kimi, Ollama, LM Studio, OpenCode-Go (`openai-responses`), custom HTTPS gateways, and loopback Anthropic (`anthropic-messages`) gateways at the real pi SDK / intercepted HTTP boundary (zero outbound traffic).
- **Independent workspace creation & modal/settings hygiene**: unified project modal supports both opening existing directories (default, preserving native Windows folder picker compatibility) and creating independent workspaces (`mode: "create"`) with symlink-safe path hardening and safe unbind (never deletes local disk files); fixed `confirmDialog` promise resolution order, modal backdrop stacking during fast reopen (`openModal` clears stale inert backdrops), Settings offline Memory retry loop (single fetch + explicit retry), and moved technical diagnostics behind `关于`.

### Visual craft & interaction polish

- Removed stray dark-mode blue (`#2563eb` / `#3b82f6`) button overrides in `web/app.css`, aligned `--accent-ink` and `--accent-ring` to the warm neutral/sage palette in `web/workspace.css`, and added `prefers-reduced-motion: reduce` fallbacks for infinite animations.
- Fixed Chromium `appearance: base-select` chevron overlap on long model labels (`web/choices.css` opaque right-edge `::picker-icon` cap with fade shadow and non-Chromium fallback).
- Fixed 390px narrow DM header clipping and upgraded coarse-pointer touch targets (`min-height: 40px` across `.head-btn`, `.btn`, `.tb-btn`, `.send-btn`, and pickers).
- Hallmark `sloplint web/interaction.css web/choices.css web/workspace.css --scope app --genre modern-minimal`: **0 FAIL, 0 REFLEX**.

### Verification boundary (honest scope)

- **Automated offline & local Edge / Electron checks (all executed and verified)**:
  - Unit & property tests: `npm test` (including `tests/provider_effort_matrix.test.mjs`, `tests/quality_historical_matrix.test.mjs`, `tests/quality_invariants.test.mjs`, `tests/quality_historical_properties.test.mjs`, `tests/delegated_effort.test.mjs`, `tests/workspace_flow.test.mjs`, `tests/task_timeline_api.test.mjs`).
  - Edge UX smokes: `npm run test:choices`, `node scripts/smoke_dsbot_frontend.mjs`, `node scripts/smoke_tool_diagnostics.mjs`, and `node scripts/smoke_full_e2e_ux.mjs` (create Chinese+spaces workspace → Ctrl+N task + attachment → live approval gate → delegated effort cards → preview/download deliverable → accept & reload → empty search recovery → offline Memory single-retry & About→Diagnostics → ultra-long model name → confirmDialog unbind without deleting disk files → offline indicator → 125%/150% DPI & 390px coarse-touch reduced-motion).
  - Packaged Windows Electron (`dist/AgentFusion-win64`, built with `node scripts/build_portable.mjs --strict`):
    - `node --test tests/chat_desktop_smoke.mjs` (programmatically supplied OS dialog selection/cancellation, not a live mouse click in Windows Explorer dialog).
    - `node scripts/verify_upgrade_and_rollback.mjs` (isolated temp copy only: boots actual previous release `AgentFusion-协作版-20261209` → seeds Chinese+spaces project, room, messages, room deliverable, DM history, bot overrides → snapshots backup → upgrades directly with rebuilt portable `dist/AgentFusion-win64` → verifies 100% data retention, SQLite `idx_notices_pending_room` migration, new workspace creation, safe unbind, restart persistence → verifies backup rollback under previous release).
    - `node scripts/verify_packaged_browser_use.mjs` (imports strictly from `dist/AgentFusion-win64/resources/app` with stripped `PATH` and zero global `playwright-cli`: verifies bundled `@playwright/cli` + Edge channel, deny fail-closed, live local-HTTP DOM navigation/snapshot/form submit, off-C PNG screenshot, and `killAll` emergency stop).
- **Still requires manual human sign-off before public release (`0.3.6` / desktop shortcut swap)**:
  - Real interactive OS file-picker dialog clicking by hand in the visible Windows desktop window.
  - Real billed direct-API verification with user-supplied provider accounts (DeepSeek, OpenAI, Gemini, Anthropic, GLM, OpenCode) if live upstream parity is required beyond the intercepted SDK boundary tests.
  - Deciding whether to bump version beyond `0.3.5`, replace the installed desktop directory/shortcut, merge branches, and publish a GitHub Release.

### Release 0.3.6 — 2026-12-09

- Added pure-Node offline `grep` / `find` fallbacks (`src/engine/local_search.js`), graceful `read` (directory/EOF) and `ls` (file) fallbacks, and expanded room/memory/skill argument repairs (`src/engine/tool_accuracy.js`, `tests/tool_resilience.test.mjs`) so built-in search tools work on Windows under `PI_OFFLINE=1` without external `rg`/`fd` binaries.
- Bumped package version to `0.3.6` for Windows desktop deployment and GitHub Release `v0.3.6`.
