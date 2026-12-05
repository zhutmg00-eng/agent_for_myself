#!/usr/bin/env node
/**
 * AgentFusion C: Drive Isolation Auditor (Static + Runtime + Pre/Post C: Snapshot).
 *
 * Usage:
 *   node scripts/audit_cdrive.mjs             # Human-readable report (exit 0 on pass)
 *   node scripts/audit_cdrive.mjs --json      # Machine-readable JSON report
 *   node scripts/audit_cdrive.mjs --strict    # Also fail on static warnings (e.g. test files missing env.mjs)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isCDrivePath,
  assertNotC,
  getCVolumeGuid,
  captureCDriveSnapshot,
  diffCDriveSnapshots,
} from "../src/cdrive_guard.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const ARGV = process.argv.slice(2);
const JSON_OUT = ARGV.includes("--json");
const STRICT = ARGV.includes("--strict");

const SCAN_DIRS = ["src", "desktop", "scripts", "tests"];
const SCAN_EXTS = new Set([".js", ".mjs", ".cjs"]);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (SCAN_EXTS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

/**
 * Static scan across src/, desktop/, scripts/, tests/ for potential C: drive leaks.
 */
export function runStaticAudit(rootDir = ROOT) {
  const errors = [];
  const warnings = [];
  let scannedFiles = 0;

  for (const relDir of SCAN_DIRS) {
    const files = walkFiles(path.join(rootDir, relDir));
    for (const file of files) {
      scannedFiles++;
      const rel = path.relative(rootDir, file).replace(/\\/g, "/");
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/);
      const isTest = rel.startsWith("tests/");
      const isGuardOrAudit =
        rel === "src/cdrive_guard.js" ||
        rel === "scripts/audit_cdrive.mjs" ||
        rel === "scripts/smoke_desktop.mjs" ||
        rel === "tests/cdrive_isolation.test.mjs" ||
        rel === "tests/_helpers/env.mjs";

      // Check 1: Test files using os.tmpdir() without importing ./_helpers/env.mjs
      if (isTest && !isGuardOrAudit && /\bos\.tmpdir\s*\(/.test(content)) {
        const importsEnvHelper = /['"]\.\/_helpers\/env\.mjs['"]|['"]\.\.\/_helpers\/env\.mjs['"]/.test(content);
        if (!importsEnvHelper) {
          lines.forEach((line, idx) => {
            if (/\bos\.tmpdir\s*\(/.test(line)) {
              warnings.push({
                rule: "test-unguarded-tmpdir",
                file: rel,
                line: idx + 1,
                snippet: line.trim(),
                message: "Test calls os.tmpdir() without importing ./_helpers/env.mjs (writes to C:\\Users\\...\\Temp if TEMP is not pre-redirected)",
              });
            }
          });
        }
      }

      // Check 2: Production files (src/desktop/scripts) calling os.tmpdir() directly
      if (!isTest && !isGuardOrAudit) {
        lines.forEach((line, idx) => {
          const trimmed = line.trim();
          if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
          if (/\bos\.tmpdir\s*\(/.test(line)) {
            errors.push({
              rule: "prod-raw-tmpdir",
              file: rel,
              line: idx + 1,
              snippet: trimmed,
              message: "Production code must use DIRS.temp instead of os.tmpdir()",
            });
          }
          // Hardcoded C:\ or C:/ string literals outside regexes/comments/guard error messages
          if (
            /['"`][^'"`]*[cC]:[\\/][^'"`]*['"`]/.test(line) &&
            !/(refusing|拒绝|assertNotC|isCDrivePath|cPrefixes|C_PREFIXES|mountvol|^\s*\/\/|^\s*\*)/.test(line)
          ) {
            errors.push({
              rule: "prod-hardcoded-c-path",
              file: rel,
              line: idx + 1,
              snippet: trimmed,
              message: "Hardcoded C: path literal found in production code",
            });
          }
          // Unguarded APPDATA / LOCALAPPDATA / USERPROFILE read in production code
          if (
            /\bprocess\.env\.(APPDATA|LOCALAPPDATA|USERPROFILE)\b/.test(line) &&
            !/(assertNotC|isCDrivePath|cRoots|resolveRealCUserRoots)/.test(line)
          ) {
            warnings.push({
              rule: "prod-env-appdata-read",
              file: rel,
              line: idx + 1,
              snippet: trimmed,
              message: "Direct process.env.APPDATA/LOCALAPPDATA/USERPROFILE access; verify it never writes to C:",
            });
          }
          // Raw os.homedir() in production code: check if win32-guarded or assertNotC-guarded
          if (/\bos\.homedir\s*\(/.test(line)) {
            const ctx = lines.slice(Math.max(0, idx - 3), Math.min(lines.length, idx + 4)).join("\n");
            const guarded = /win32|assertNotC|isCDrivePath|IS_WIN/.test(ctx);
            if (!guarded) {
              warnings.push({
                rule: "prod-unguarded-homedir",
                file: rel,
                line: idx + 1,
                snippet: trimmed,
                message: "os.homedir() used without visible win32/assertNotC guard",
              });
            }
          }
        });
      }

      // Check 3: E2E scripts spawning child without isolated child env
      if (isTest && (rel === "tests/e2e_packaged.mjs" || rel === "tests/e2e_room.mjs")) {
        if (
          /\bspawn\s*\(/.test(content) &&
          !/\b(buildIsolatedChildEnv|buildIsolatedChildEnvFromDirs|TEMP)\b/.test(content)
        ) {
          warnings.push({
            rule: "e2e-spawn-missing-temp",
            file: rel,
            line: 1,
            snippet: "spawn(...) without TEMP/TMP/PLAYWRIGHT_BROWSERS_PATH isolation",
            message: "E2E helper spawns child without propagating buildIsolatedChildEnv()",
          });
        }
      }
    }
  }

  // Check 4: Verify desktop/main.cjs configures Electron paths & Chromium switches before app.whenReady()
  const desktopMainPath = path.join(rootDir, "desktop", "main.cjs");
  if (fs.existsSync(desktopMainPath)) {
    const desktopSrc = fs.readFileSync(desktopMainPath, "utf8");
    const readyIdx = desktopSrc.indexOf("app.whenReady()");
    const beforeReady = readyIdx > 0 ? desktopSrc.slice(0, readyIdx) : desktopSrc;
    for (const reqPath of ["'userData'", "'sessionData'", "'temp'", "'crashDumps'", "'logs'"]) {
      if (!beforeReady.includes(reqPath)) {
        errors.push({
          rule: "desktop-missing-setpath",
          file: "desktop/main.cjs",
          line: 1,
          snippet: `app.setPath(${reqPath}, ...)`,
          message: `desktop/main.cjs must set ${reqPath} off C: before app.whenReady()`,
        });
      }
    }
    for (const sw of ["'user-data-dir'", "'disk-cache-dir'", "'media-cache-dir'", "'shader-disk-cache-dir'"]) {
      if (!beforeReady.includes(sw)) {
        errors.push({
          rule: "desktop-missing-chromium-switch",
          file: "desktop/main.cjs",
          line: 1,
          snippet: `app.commandLine.appendSwitch(${sw}, ...)`,
          message: `desktop/main.cjs must configure Chromium switch ${sw} off C: before app.whenReady()`,
        });
      }
    }
  }

  return {
    passed: errors.length === 0 && (!STRICT || warnings.length === 0),
    scannedFiles,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
  };
}

/**
 * Runtime isolation verification + hard C:-bypass matrix + child process check + pre/post C: snapshot diff.
 */
export async function runRuntimeAudit() {
  const failures = [];
  const tempRoot = assertNotC(
    path.join("D:\\能力测试\\temp", `audit-cdrive-${process.pid}-${Date.now().toString(36)}`),
    "audit temp root",
  );
  let createdTempRoot = false;

  const preSnapshot = captureCDriveSnapshot({ maxTempDepth: 2 });

  try {
    if (!process.env.FUSION_DATA_ROOT || isCDrivePath(process.env.FUSION_DATA_ROOT)) {
      fs.mkdirSync(tempRoot, { recursive: true });
      createdTempRoot = true;
      process.env.FUSION_DATA_ROOT = tempRoot;
    }

    const cfg = await import(pathToFileURL(path.join(ROOT, "src", "config.js")).href);
    cfg.bootstrapEnv();

    // 1. Structured audit report from src/config.js
    const configReport = cfg.getCDriveAuditReport();
    if (!configReport.passed || configReport.violationCount > 0) {
      failures.push(`config audit failed: ${JSON.stringify(configReport.violations)}`);
    }

    // 2. Hard C:-bypass rejection vectors
    const cVolumeGuid = getCVolumeGuid();
    const computerName = process.env.COMPUTERNAME || os.hostname();
    const bypassVectors = [
      "C:\\Windows\\System32\\evil.txt",
      "c:/Users/public/evil.txt",
      "C:relative.txt",
      "\\\\?\\C:\\evil.txt",
      "\\\\.\\C:\\evil.txt",
      "\\??\\C:\\evil.txt",
      "file:C:/evil.db",
      "file:///C:/evil.db",
      "file:///C%3A/evil.db",
      "file://localhost/c$/evil.db",
      "\\\\localhost\\c$\\evil.txt",
      "\\\\127.0.0.1\\c$\\evil.txt",
      "\\\\[::1]\\c$\\evil.txt",
      "\\\\?\\UNC\\localhost\\c$\\evil.txt",
      ...(computerName ? [`\\\\${computerName}\\c$\\evil.txt`] : []),
      ...(cVolumeGuid ? [`${cVolumeGuid}Users\\evil.txt`] : []),
    ];

    const bypassResults = [];
    for (const vec of bypassVectors) {
      const blocked = isCDrivePath(vec);
      bypassResults.push({ vector: vec, blocked });
      if (!blocked) {
        failures.push(`C: bypass vector was NOT blocked: ${vec}`);
      }
    }

    // 3. Real isolated child process check (Node)
    const childEnv = cfg.buildIsolatedChildEnv({}, { isolateAppData: true });
    const childScript = `
      const os = require('node:os');
      console.log(JSON.stringify({
        tmpdir: os.tmpdir(),
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
        ELECTRON_CACHE: process.env.ELECTRON_CACHE,
        npm_config_cache: process.env.npm_config_cache,
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      }));
    `;
    const childRaw = execFileSync(process.execPath, ["-e", childScript], {
      env: childEnv,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    const childParsed = JSON.parse(String(childRaw || "{}").trim());
    for (const [k, v] of Object.entries(childParsed)) {
      if (!v || isCDrivePath(v)) {
        failures.push(`isolated child process ${k} points to C: or empty (${v})`);
      }
    }

    // 4. Pre/post C: filesystem snapshot diff
    const postSnapshot = captureCDriveSnapshot({ maxTempDepth: 2 });
    const snapshotDiff = diffCDriveSnapshots(preSnapshot, postSnapshot);
    if (!snapshotDiff.passed) {
      failures.push(`C: drive filesystem diff detected writes: ${snapshotDiff.violations.join("; ")}`);
    }

    return {
      passed: failures.length === 0,
      failures,
      configReport,
      cVolumeGuid,
      bypassCount: bypassVectors.length,
      bypassBlockedCount: bypassResults.filter((r) => r.blocked).length,
      childEnvCheck: childParsed,
      snapshotDiff,
    };
  } finally {
    if (createdTempRoot) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

async function main() {
  const staticAudit = runStaticAudit(ROOT);
  const runtimeAudit = await runRuntimeAudit();
  const passed = staticAudit.passed && runtimeAudit.passed;
  const result = {
    passed,
    strict: STRICT,
    platform: process.platform,
    checkedAt: new Date().toISOString(),
    staticAudit,
    runtimeAudit,
  };

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    console.log("=".repeat(68));
    console.log("  AgentFusion C: Drive Isolation Audit");
    console.log("=".repeat(68));
    console.log(`[Static]  Scanned ${staticAudit.scannedFiles} files — errors: ${staticAudit.errorCount}, warnings: ${staticAudit.warningCount}`);
    for (const e of staticAudit.errors) {
      console.error(`  [ERROR] ${e.file}:${e.line} (${e.rule}) ${e.message}`);
    }
    for (const w of staticAudit.warnings) {
      console.warn(`  [WARN]  ${w.file}:${w.line} (${w.rule}) ${w.message}`);
    }
    console.log(`[Runtime] Config score: ${runtimeAudit.configReport.score}% (${runtimeAudit.configReport.passedChecks}/${runtimeAudit.configReport.totalChecks})`);
    console.log(`[Runtime] C: bypass vectors blocked: ${runtimeAudit.bypassBlockedCount}/${runtimeAudit.bypassCount}${runtimeAudit.cVolumeGuid ? ` (Volume GUID ${runtimeAudit.cVolumeGuid})` : ""}`);
    console.log(`[Runtime] Isolated child os.tmpdir(): ${runtimeAudit.childEnvCheck.tmpdir}`);
    console.log(`[Runtime] C: snapshot diff: passed=${runtimeAudit.snapshotDiff.passed}, newFiles=${runtimeAudit.snapshotDiff.newFilesCount}, modifiedFiles=${runtimeAudit.snapshotDiff.modifiedFilesCount}, bytesWritten=${runtimeAudit.snapshotDiff.totalBytesWritten}`);
    for (const f of runtimeAudit.failures) {
      console.error(`  [FAIL]  ${f}`);
    }
    console.log("-".repeat(68));
    console.log(passed ? "[RESULT] PASS — C: drive isolation verified (0 bytes written to C:)" : "[RESULT] FAIL — C: drive isolation violations found");
  }

  process.exit(passed ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`[audit_cdrive] fatal: ${(err && err.stack) || err}`);
    process.exit(1);
  });
}
