/**
 * Comprehensive C: Drive Isolation & Storage Guard Test Suite.
 *
 * Verifies:
 *  1. Hard C:-bypass path rejection (drive letters, extended/NT namespaces,
 *     Volume GUIDs, UNC admin shares, file: URIs, and NTFS junctions).
 *  2. src/config.js DIRS completeness, bootstrapEnv(), buildIsolatedChildEnv(),
 *     and getCDriveAuditReport().
 *  3. Real isolated child processes (Node + Windows PowerShell) resolve temp
 *     and cache directories strictly off C:.
 *  4. src/automation/browser.js and src/automation/computer.js fix DIRS.dataRoot,
 *     enforce assertNotC, and propagate isolated child environments.
 *  5. desktop/main.cjs configures all Electron paths & Chromium switches under
 *     DATA_ROOT/electron before app.whenReady().
 *  6. Pre/post C: drive filesystem snapshot diff asserts 0 bytes written to C:.
 *  7. scripts/audit_cdrive.mjs --json runs end-to-end and passes.
 */
import { TEST_DATA_ROOT, onCleanup } from "./_helpers/env.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  isCDrivePath,
  assertNotC,
  getCVolumeGuid,
  captureCDriveSnapshot,
  diffCDriveSnapshots,
  getVulnerableCPaths,
} from "../src/cdrive_guard.js";
import {
  DATA_ROOT,
  DIRS,
  ISOLATED_ENV_KEYS,
  bootstrapEnv,
  buildIsolatedChildEnv,
  getCDriveAuditReport,
} from "../src/config.js";
import {
  BrowserManager,
  artifactsDir as browserArtifactsDir,
  playwrightProfileDir,
} from "../src/automation/browser.js";
import {
  ComputerDriver,
  artifactsDir as computerArtifactsDir,
} from "../src/automation/computer.js";

describe("1. Hard C:-drive bypass path rejection", () => {
  it("rejects all Windows C: path forms (standard, extended, NT, UNC, file URI, Volume GUID)", () => {
    const computerName = process.env.COMPUTERNAME || os.hostname();
    const cVolumeGuid = getCVolumeGuid();
    const vectors = [
      "C:\\Users\\test\\file.txt",
      "c:/temp/file.txt",
      "C:relative.txt",
      "\\\\?\\C:\\Users\\test\\file.txt",
      "\\\\.\\C:\\Users\\test\\file.txt",
      "\\??\\C:\\Users\\test\\file.txt",
      "file:C:/test.db",
      "file:///C:/test.db",
      "file:///C%3A/test.db",
      "file://localhost/c$/test.db",
      "file://localhost/C%24/test.db",
      "\\\\localhost\\c$\\evil.txt",
      "\\\\localhost\\C\\evil.txt",
      "\\\\127.0.0.1\\c$\\evil.txt",
      "\\\\127.0.0.2\\c$\\evil.txt",
      "\\\\[::1]\\c$\\evil.txt",
      "\\\\?\\UNC\\localhost\\c$\\evil.txt",
      "\\\\.\\UNC\\127.0.0.1\\c$\\evil.txt",
      "\\??\\UNC\\localhost\\c$\\evil.txt",
      ...(computerName ? [`\\\\${computerName}\\c$\\evil.txt`] : []),
      ...(cVolumeGuid ? [`${cVolumeGuid}Users\\evil.txt`, `${cVolumeGuid.replace(/^\\\\\?\\/, "\\\\.\\")}temp\\a.txt`] : []),
    ];

    for (const vec of vectors) {
      assert.equal(isCDrivePath(vec), true, `Expected C: bypass to be detected: ${vec}`);
      assert.throws(() => assertNotC(vec, "test"), /refusing to write to C:/i, `assertNotC must reject: ${vec}`);
    }
  });

  it("allows legitimate non-C: paths without false positives", () => {
    const safePaths = [
      "D:\\AgentFusion\\data\\fusion.db",
      "D:\\c_project\\notes.md",
      "D:/workspace/c_drive_guard/index.js",
      "E:\\cache\\playwright",
      TEST_DATA_ROOT,
    ];
    for (const p of safePaths) {
      assert.equal(isCDrivePath(p), false, `Safe non-C: path falsely flagged: ${p}`);
      assert.ok(assertNotC(p, "safe").length > 0);
    }
  });

  it("blocks NTFS directory junctions on D: pointing into C: (existing target & non-existent leaf)", (t) => {
    if (process.platform !== "win32" || !fs.existsSync("C:\\Windows\\System32")) {
      t.skip("Windows NTFS junction test requires win32 with C:\\Windows\\System32");
      return;
    }
    const junctionDir = path.join(TEST_DATA_ROOT, "junction-to-c");
    try {
      fs.symlinkSync("C:\\Windows\\System32", junctionDir, "junction");
    } catch (err) {
      t.skip(`Unable to create NTFS junction in this environment: ${err?.message}`);
      return;
    }
    onCleanup(() => {
      try {
        fs.rmSync(junctionDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    assert.equal(isCDrivePath(junctionDir), true, "Junction pointing to C: must be detected");
    assert.throws(() => assertNotC(junctionDir, "junction"), /refusing to write to C:/i);

    // Non-existent child under the junction must ALSO be caught via ancestor realpath walk!
    const nonExistentLeaf = path.join(junctionDir, "subdir", "brand-new-file.txt");
    assert.equal(isCDrivePath(nonExistentLeaf), true, "Non-existent leaf under C: junction must be detected");
    assert.throws(() => assertNotC(nonExistentLeaf, "junction leaf"), /refusing to write to C:/i);
  });
});

describe("2. src/config.js DIRS, bootstrapEnv(), buildIsolatedChildEnv() & audit report", () => {
  it("defines all required isolated DIRS strictly under DATA_ROOT off C:", () => {
    bootstrapEnv();
    const requiredKeys = [
      "plugins",
      "mcp",
      "playwright",
      "playwrightProfiles",
      "electron",
      "electronUserData",
      "npmCache",
      "xdgConfig",
      "xdgState",
      "appData",
      "localAppData",
      "temp",
      "tmp",
      "automationArtifacts",
    ];
    for (const key of requiredKeys) {
      assert.ok(DIRS[key], `DIRS.${key} must be defined`);
      assert.equal(isCDrivePath(DIRS[key]), false, `DIRS.${key} must not be on C: (${DIRS[key]})`);
      assert.ok(
        path.resolve(DIRS[key]).toLowerCase().startsWith(path.resolve(DATA_ROOT).toLowerCase()),
        `DIRS.${key} (${DIRS[key]}) must reside under DATA_ROOT (${DATA_ROOT})`,
      );
      assert.equal(fs.existsSync(DIRS[key]), true, `DIRS.${key} should be created by bootstrapEnv()`);
    }
  });

  it("getCDriveAuditReport() reports 100% pass after bootstrapEnv() and catches C: violations on polluted env", () => {
    bootstrapEnv();
    const clean = getCDriveAuditReport();
    assert.equal(clean.ok, true);
    assert.equal(clean.passed, true);
    assert.equal(clean.score, 100);
    assert.equal(clean.violationCount, 0);
    assert.equal(clean.dataRootOnC, false);

    // Polluted mock env should immediately trigger violations & drop score < 100
    const polluted = getCDriveAuditReport({
      env: {
        ...process.env,
        TEMP: "C:\\Users\\evil\\AppData\\Local\\Temp",
        PLAYWRIGHT_BROWSERS_PATH: "C:\\Users\\evil\\AppData\\Local\\ms-playwright",
      },
    });
    assert.equal(polluted.passed, false);
    assert.ok(polluted.violationCount >= 2);
    assert.ok(polluted.score < 100);
  });

  it("buildIsolatedChildEnv() isolates every cache/temp/runtime env var and runs real Node & PowerShell children off C:", () => {
    bootstrapEnv();
    const childEnv = buildIsolatedChildEnv(
      { CUSTOM_FLAG: "1" },
      { isolateAppData: true, stripElectronRunAsNode: true },
    );

    assert.equal(childEnv.CUSTOM_FLAG, "1");
    assert.equal("ELECTRON_RUN_AS_NODE" in childEnv, false);
    for (const key of [...ISOLATED_ENV_KEYS, "APPDATA", "LOCALAPPDATA"]) {
      assert.ok(childEnv[key], `childEnv.${key} must be populated`);
      assert.equal(isCDrivePath(childEnv[key]), false, `childEnv.${key} must not point to C: (${childEnv[key]})`);
    }

    // Real Node child process
    const nodeOut = execFileSync(
      process.execPath,
      [
        "-e",
        "const os=require('node:os'); console.log(JSON.stringify({tmpdir:os.tmpdir(),pw:process.env.PLAYWRIGHT_BROWSERS_PATH,ad:process.env.APPDATA,lad:process.env.LOCALAPPDATA}));",
      ],
      { env: childEnv, encoding: "utf8", windowsHide: true, timeout: 10000 },
    );
    const parsed = JSON.parse(nodeOut.trim());
    assert.equal(isCDrivePath(parsed.tmpdir), false, `Node child os.tmpdir() leaked to C: ${parsed.tmpdir}`);
    assert.equal(isCDrivePath(parsed.pw), false);
    assert.equal(isCDrivePath(parsed.ad), false);
    assert.equal(isCDrivePath(parsed.lad), false);

    // Real PowerShell child process on Windows
    if (process.platform === "win32") {
      const psOut = execFileSync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", "Write-Output ([System.IO.Path]::GetTempPath())"],
        { env: childEnv, encoding: "utf8", windowsHide: true, timeout: 10000 },
      ).trim();
      assert.ok(psOut.length > 0);
      assert.equal(isCDrivePath(psOut), false, `PowerShell temp path leaked to C: ${psOut}`);
    }
  });
});

describe("3. Browser Use & Computer Use C:-drive fixes", () => {
  it("browser.js & computer.js artifactsDir() resolve cleanly under DATA_ROOT (no DIRS.dataRoot crash)", () => {
    const bDir = browserArtifactsDir();
    const cDir = computerArtifactsDir();
    const pDir = playwrightProfileDir("room1-coder");
    assert.equal(isCDrivePath(bDir), false);
    assert.equal(isCDrivePath(cDir), false);
    assert.equal(isCDrivePath(pDir), false);
    assert.equal(bDir, cDir);
    assert.equal(fs.existsSync(bDir), true);
    assert.equal(fs.existsSync(pDir), true);
  });

  it("BrowserManager & ComputerDriver reject C: artifactsRoot and pass isolated env/cwd to execImpl", async () => {
    assert.throws(() => new BrowserManager({ artifactsRoot: "C:\\temp\\bad" }), /refusing to write to C:/i);
    assert.throws(() => new ComputerDriver({ artifactsRoot: "\\\\localhost\\c$\\bad" }), /refusing to write to C:/i);

    let capturedBrowserOpts = null;
    const bm = new BrowserManager({
      execImpl: async (_bin, _args, opts) => {
        capturedBrowserOpts = opts;
        return { stdout: "ok", stderr: "" };
      },
    });
    await bm.open("sess-iso", "https://example.com");
    assert.ok(capturedBrowserOpts?.env, "BrowserManager must pass isolated env");
    assert.equal(isCDrivePath(capturedBrowserOpts.cwd), false);
    assert.equal(isCDrivePath(capturedBrowserOpts.env.TEMP), false);
    assert.equal(isCDrivePath(capturedBrowserOpts.env.PLAYWRIGHT_BROWSERS_PATH), false);
    assert.equal(isCDrivePath(capturedBrowserOpts.env.APPDATA), false);
    assert.equal(isCDrivePath(capturedBrowserOpts.env.LOCALAPPDATA), false);
    assert.equal(isCDrivePath(capturedBrowserOpts.env.FUSION_PLAYWRIGHT_PROFILE_DIR), false);

    let capturedComputerOpts = null;
    const cd = new ComputerDriver({
      platform: "win32",
      remoteUrl: "",
      execImpl: async (_bin, _args, opts) => {
        capturedComputerOpts = opts;
        return { stdout: "5.1.19041", stderr: "" };
      },
    });
    await cd.detect(true);
    assert.ok(capturedComputerOpts?.env, "ComputerDriver must pass isolated env");
    assert.equal(isCDrivePath(capturedComputerOpts.cwd), false);
    assert.equal(isCDrivePath(capturedComputerOpts.env.TEMP), false);
    assert.equal(isCDrivePath(capturedComputerOpts.env.TMP), false);
    assert.equal(isCDrivePath(capturedComputerOpts.env.APPDATA), false);
    assert.equal(isCDrivePath(capturedComputerOpts.env.LOCALAPPDATA), false);
  });
});

describe("4. desktop/main.cjs Electron & Chromium switch hardening", () => {
  it("sets all Electron app paths and Chromium cache switches under DATA_ROOT/electron before app.whenReady()", () => {
    const src = fs.readFileSync(path.resolve("desktop/main.cjs"), "utf8");
    const readyIdx = src.indexOf("app.whenReady()");
    assert.ok(readyIdx > 0, "desktop/main.cjs must contain app.whenReady()");
    const beforeReady = src.slice(0, readyIdx);

    for (const p of ["'userData'", "'sessionData'", "'temp'", "'crashDumps'", "'logs'", "'cache'"]) {
      assert.ok(beforeReady.includes(p), `Missing app.setPath(${p}) before app.whenReady()`);
    }
    for (const sw of ["'user-data-dir'", "'disk-cache-dir'", "'media-cache-dir'", "'shader-disk-cache-dir'"]) {
      assert.ok(beforeReady.includes(sw), `Missing Chromium switch ${sw} before app.whenReady()`);
    }
    assert.ok(beforeReady.includes("path.join(root, 'electron')"), "Electron dirs should live under DATA_ROOT/electron");
  });
});

describe("5. Pre/post C: filesystem snapshot diff & audit script e2e", () => {
  it("writes 0 bytes and creates 0 new/modified files on C: during runtime bootstrap & isolated child execution", () => {
    const pre = captureCDriveSnapshot({ maxTempDepth: 2 });
    bootstrapEnv();
    browserArtifactsDir();
    computerArtifactsDir();
    playwrightProfileDir("snapshot-check");

    const env = buildIsolatedChildEnv({}, { isolateAppData: true });
    execFileSync(
      process.execPath,
      ["-e", "const fs=require('node:fs'),os=require('node:os'),path=require('node:path'); const f=path.join(os.tmpdir(),'iso-probe.txt'); fs.writeFileSync(f,'ok'); fs.unlinkSync(f);"],
      { env, windowsHide: true, timeout: 10000 },
    );

    const post = captureCDriveSnapshot({ maxTempDepth: 2 });
    const diff = diffCDriveSnapshots(pre, post);
    assert.equal(diff.passed, true, `Unexpected C: writes: ${diff.violations.join("; ")}`);
    assert.equal(diff.newFilesCount, 0);
    assert.equal(diff.modifiedFilesCount, 0);
    assert.equal(diff.newDirectoriesCount, 0);
    assert.equal(diff.totalBytesWritten, 0);
    if (process.platform === "win32") {
      assert.ok(getVulnerableCPaths().length > 0);
    }
  });

  it("scripts/audit_cdrive.mjs --json passes end-to-end with 0 static errors and 0 C: bytes written", () => {
    const raw = execFileSync(process.execPath, [path.resolve("scripts/audit_cdrive.mjs"), "--json"], {
      env: buildIsolatedChildEnv(),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    const report = JSON.parse(raw);
    assert.equal(report.passed, true);
    assert.equal(report.staticAudit.errorCount, 0);
    assert.equal(report.runtimeAudit.passed, true);
    assert.equal(report.runtimeAudit.configReport.score, 100);
    assert.equal(report.runtimeAudit.snapshotDiff.totalBytesWritten, 0);
  });
});
