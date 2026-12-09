# DS Bot front-end iteration

Baseline: the actual collaboration workspace from the linked Windows session, including its pending local changes. The separate quality-loop branch and the installed desktop app were not overwritten.

Reference: [DS Bot desktop navigation](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/screenshots/responsive-layout/desktop-original-vs-fixed.png) and [compact composer](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/screenshots/responsive-layout/phone-navigation-states-accepted.png). These are visual and interaction references, not copied assets or runtime dependencies.

1. Verify navigation: restore recent tasks on workspace home, make the existing Chief destination easier to reach, and keep project/file/group shortcuts and the task queue. Test with Edge before the next change.
2. Verify editing: launch an inline composer from the desktop workspace, keep the focused dialog for compact windows and Ctrl+N, preserve draft and attachment state. The screenshot pass exposed a translucent modal during entry and an over-tall desktop form; remove the opacity transition and compress the desktop secondary column. Re-run the same tests, including duplicate template insertion.
3. Verify handoffs: record the authenticated assigning member when provided, show a sender-to-recipient arrow only for recorded attribution, and label older entries with no sender. Test real event replay and live SSE in a local fixture; validate keyboard dismissal. The narrow preview exposed a strip of disabled background; fill the viewport width below 600px.

The browser runner is `node scripts/smoke_dsbot_frontend.mjs`, using isolated SQLite data with no provider traffic. `AF_SMOKE_OUT` can be set to a local screenshot folder. The desktop check launches the actual Windows package separately with isolated data.
