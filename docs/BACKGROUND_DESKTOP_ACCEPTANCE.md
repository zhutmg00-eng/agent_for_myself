# Background-first Windows desktop acceptance

## Product behavior

- Ordinary member authorization enables Browser Use and Computer Use. It is not authorization to take over the user's input. A built-in click, drag, scroll, typing, hotkey or window activation requires a fresh decision for that action, even in Yolo mode. The settings view only offers an approval for the one request. Pending approvals are distinct even for identical simultaneous calls; a grant is consumed against the exact call ID, tool and arguments and expires.
- Local Windows foreground operations need an exact HWND. Focus-free work uses a separate browser session, an exact workbook/sheet/range, or a Windows UI Automation edit control selected by HWND, PID and exact permitted AutomationId. Unsupported, password, ambiguous or stale controls fail rather than switching to the mouse. The first UIA pilot only supports single-line classic Windows Edit controls and does not automate all Windows applications.
- Filling a named workbook does not require it to be the foreground window. A genuine minimized spreadsheet window may legitimately have a false application-level Visible flag. Only a window-bound native object or an independently verified exact minimized handle may skip that flag; exact workbook, worksheet and write/readback checks still apply. The app does not open a different workbook as a fallback.

## Verification commands

- npm test — input gates, approval storage, cancellation and replay cases, and Pi's real tool dispatch with a simulated model response. This is not live-model accuracy.
- node scripts/verify_desktop_consent_ui.mjs — actual headless Edge, focused on the real approval UI and API on desktop and narrow layouts; does not perform real pointer actions.
- node scripts/verify_background_workflow.mjs "D:\...qa root" — repeatable source-to-workbook benchmark. The browser, workbook and OS observation are real; the workload steps are scripted and the source data are synthetic. The saved OOXML verifier is independent of the writer.



## Results

- Warmed the system's installed UIA provider on Windows after reproducing a misclassified stock Edit control, and reduced control discovery to one bounded traversal before candidate inspection. Native fixture: 8 controls with 2 eligible results and a separate 47-control window with a 40-control cap; duplicate, password, unsupported and stale controls were refused. Independent native readback and neighboring fields checked.
- Two source-tool runs and one packaged-tool run used real headless Edge, two generated HTML sources, a 48-order CSV, and real minimized WPS. Independent OOXML validation checked 374 cells per run across three sheets. Wrong-sheet, occupied-range, duplicate and read-only save attempts were refused. In the packaged run, a read-only attempt left the target empty and the SHA-256 unchanged.
- The packaged run recorded 864 foreground/cursor/clipboard samples without changes; WPS never became foreground. In another run unrelated foreground and cursor motion were observed while WPS remained in the background. These are measured samples, not proof for all third-party apps or modalities.
- 728 repository tests passed. Headless Edge exercised the approval UI at 1440 and 390 px: the real approval route exposed one-shot only and the approved action could not be replayed.
- The stress workbook is scripted against real product tools, not a large natural-language/model accuracy benchmark. Read-only refusal was tested before mutation; a post-write disk I/O failure was deliberately not forced in the interactive Windows installation.
