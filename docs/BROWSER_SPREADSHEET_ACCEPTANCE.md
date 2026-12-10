# Browser → Windows spreadsheet acceptance, 2026-12-10

This is an isolated candidate based on the existing Windows 0.3.6 trial worktree. It does not change the official installer, default provider, or the regular desktop data directory.

## Behavior and limits

- Browser Use can look up rows by the text of their first column. The tool uses a fixed DOM function, not model-supplied JavaScript. Results include the current URL. Raw browser JavaScript still requires approval in Smart mode.
- Computer Use can fill a rectangular, blank range in an already open local Windows .xlsx workbook. The window handle, workbook name and worksheet name all have to match. It refuses occupied, merged, protected, invalid or unsupported targets, keeps formula-looking strings as text, and compares values and types before requesting a save. An already modified workbook is not automatically saved. The driver looks up the automation object from the specified window first, including the WPS frame and its spreadsheet child, rather than trusting the system-wide registered instance. It does not fall back to blind clicks.
- Search of a small, direct AgentFusion tool-output log starts in the existing local Node implementation, avoiding the SDK's external-search download wait. Searches of other paths retain the prior implementation.

## Evidence tiers

1. npm test: tests schemas, permissions, emergency stop, approval type, bounded browser extraction, and generated-log routing. These tests do not establish Office app compatibility.
2. scripts/verify_spreadsheet_computer_use.mjs: makes an isolated fixture and calls the product tool. Tests safe rejection and closes and reopens the saved file before comparing values, plus an untouched control sheet. Excel.Application is registered to WPS on the tested Windows machine; that run verifies WPS, not a separate Microsoft Excel install.
3. scripts/verify_iana_workbook.py --self-test: independent oracle self-test. Give the verifier the saved workbook with --sheet and optionally --baseline/--guard-sheet. The verifier never writes or supplies source values to the Agent.
4. A model-driven acceptance run is separate: submit the natural-language task through the AgentFusion UI, scope consent to the official IANA address and disposable workbook, inspect the actual tool events, and validate the saved file with the independent oracle. Do not substitute scripted cell entry or report model text as saved evidence.


Final recorded run: from the packaged Windows task composer, DeepSeek Flash called the official IANA page, retrieved 404 and 503 with the table lookup tool, and saved the 3×2 WPS result with the spreadsheet tool. The independent file check passed all 6 cells, rejected extra values/formulas, and confirmed the Guard sheet was unchanged. Before this pass, separate attempts exposed an upstream grep download wait, an omitted save option, and a stale system-wide spreadsheet object. The final package passed the strict build and 725 regression tests. No GitHub release or change to the regular installation.
