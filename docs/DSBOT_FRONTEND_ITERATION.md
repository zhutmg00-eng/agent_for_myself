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
