import { assertDesktopForeground, isDesktopForegroundTool } from "./desktop-consent.js";
/**
 * Computer Use runtime & pi ToolDefinition factory (ZCode-inspired ergonomics).
 *
 * Provides window awareness + desktop screenshots + precise mouse/keyboard
 * actions across:
 *   - Windows (`win32`): zero-extra-dependency PowerShell + Win32 user32.dll + System.Drawing
 *   - macOS (`darwin`): screencapture + osascript (and cliclick if available)
 *   - Linux (`linux`): scrot/import + xdotool + wmctrl when X11 DISPLAY is present
 *   - Optional remote/local CUA/MCP HTTP bridge via `FUSION_COMPUTER_USE_URL`
 *
 * Security invariants:
 *   1. OFF by default — requires explicit manual user permission (`can_use_computer`).
 *   2. Global emergency kill switch immediately blocks every action.
 *   3. All mutating desktop actions require approval under `smart` & `ask` modes.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { DATA_ROOT, DIRS, assertNotC, buildIsolatedChildEnv } from "../config.js";
import { createLogger } from "../log.js";

const execFileAsync = promisify(execFile);
const log = createLogger("automation.computer");

export const COMPUTER_TOOL_NAMES = Object.freeze([
  "computer_list_windows",
  "computer_focus_window",
  "computer_screenshot",
  "computer_click",
  "computer_drag",
  "computer_type",
  "computer_uia_list",
  "computer_uia_inspect",
  "computer_uia_set_value",
  "computer_fill_table",
  "computer_hotkey",
  "computer_scroll",
  "computer_wait",
]);

export const COMPUTER_READONLY_TOOLS = Object.freeze([
  "computer_uia_list",
  "computer_uia_inspect",
  "computer_list_windows",
  "computer_screenshot",
  "computer_wait",
]);

const DEFAULT_TIMEOUT_MS = 20_000;
const uiaSource = fileURLToPath(new URL("./windows-uia.ps1", import.meta.url)).replace(/'/g, "''");
const pointerSource = fileURLToPath(new URL("./windows-pointer.cs", import.meta.url)).replace(/'/g, "''");

function windowHandle(target) {
  if (target == null) return 0;
  const match = /^hwnd:([1-9]\d{0,14})$/.exec(target);
  if (!match) fail("请使用窗口列表返回的 hwnd 标识");
  return Number(match[1]);
}

function keyboardGuard(target) {
  return target == null ? "" : `Add-Type -Path '${pointerSource}'\n[FusionPointer]::RequireFocus(${windowHandle(target)})`;
}

export function artifactsDir() {
  const dir = assertNotC(
    DIRS.automationArtifacts || path.join(DATA_ROOT, "automation", "artifacts"),
    "automation artifacts",
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function buildComputerExecOpts(opts = {}) {
  const tempCwd = assertNotC(DIRS.temp || DIRS.tmp || path.join(DATA_ROOT, "temp"), "computer cwd");
  fs.mkdirSync(tempCwd, { recursive: true });
  return {
    timeout: opts.timeout || DEFAULT_TIMEOUT_MS,
    maxBuffer: 12 * 1024 * 1024,
    windowsHide: true,
    cwd: opts.cwd ? assertNotC(opts.cwd, "computer cwd") : tempCwd,
    env: buildIsolatedChildEnv(opts.env || {}, { isolateAppData: true }),
  };
}

function defaultExec(binary, args, opts = {}) {
  return execFileAsync(binary, args, buildComputerExecOpts(opts));
}

function fail(message) {
  const err = new Error(String(message));
  err.isToolError = true;
  throw err;
}

function clampCoord(val, label) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || Math.abs(n) > 32767 || val == null || val === "") {
    fail(`非法坐标 ${label}：${val}（需为有效的桌面像素坐标）`);
  }
  return n;
}

/** Encode text safely for Windows PowerShell -EncodedCommand (UTF-16LE base64). */
export function psEncoded(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

/** Map friendly hotkey string like "Ctrl+Shift+S" to PowerShell SendKeys syntax. */
export function toWindowsSendKeys(combo) {
  const parts = String(combo || "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return "";
  const map = {
    ctrl: "^",
    control: "^",
    alt: "%",
    shift: "+",
    enter: "{ENTER}",
    return: "{ENTER}",
    tab: "{TAB}",
    esc: "{ESC}",
    escape: "{ESC}",
    backspace: "{BACKSPACE}",
    delete: "{DELETE}",
    del: "{DELETE}",
    up: "{UP}",
    down: "{DOWN}",
    left: "{LEFT}",
    right: "{RIGHT}",
    home: "{HOME}",
    end: "{END}",
    pageup: "{PGUP}",
    pagedown: "{PGDN}",
    space: " ",
  };
  let prefix = "";
  let key = "";
  for (const raw of parts) {
    const low = raw.toLowerCase();
    if (["ctrl", "control", "alt", "shift"].includes(low)) {
      prefix += map[low];
    } else if (map[low]) {
      key = map[low];
    } else if (/^f\d{1,2}$/i.test(raw)) {
      key = `{${raw.toUpperCase()}}`;
    } else {
      key = raw.length === 1 ? raw.toLowerCase() : raw;
    }
  }
  return `${prefix}${key}`;
}

/** Escape literal text for Windows SendKeys so special symbols don't trigger shortcuts. */
export function escapeWindowsSendKeysText(text) {
  return String(text ?? "").replace(/([+^%~(){}])/g, "{$1}");
}

/** Map friendly hotkey string like "Ctrl+S" to xdotool key syntax ("ctrl+s"). */
export function toXdotoolKey(combo) {
  const map = {
    ctrl: "ctrl",
    control: "ctrl",
    alt: "alt",
    shift: "shift",
    cmd: "super",
    meta: "super",
    win: "super",
    enter: "Return",
    return: "Return",
    tab: "Tab",
    esc: "Escape",
    escape: "Escape",
    backspace: "BackSpace",
    delete: "Delete",
    space: "space",
    up: "Up",
    down: "Down",
    left: "Left",
    right: "Right",
    pageup: "Page_Up",
    pagedown: "Page_Down",
  };
  return String(combo || "")
    .split("+")
    .map((p) => {
      const clean = p.trim();
      const low = clean.toLowerCase();
      return map[low] || (clean.length === 1 ? clean.toLowerCase() : clean);
    })
    .filter(Boolean)
    .join("+");
}

const obj = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });

// Enumerate windows directly. Process.MainWindowHandle omits secondary windows
// and can be empty when the PowerShell helper runs without a console.
const windowsInventory = `
  Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class DesktopWindows {
  public delegate bool Visitor(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Visitor visit, IntPtr state);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
}
"@
  $windows = [Collections.Generic.List[object]]::new()
  $visit = [DesktopWindows+Visitor]{
    param($hwnd, $state)
    if ([DesktopWindows]::IsWindowVisible($hwnd)) {
      $title = [Text.StringBuilder]::new(1024)
      if ([DesktopWindows]::GetWindowText($hwnd, $title, $title.Capacity) -gt 0) {
        [uint32]$processId = 0
        [void][DesktopWindows]::GetWindowThreadProcessId($hwnd, [ref]$processId)
        $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
        $windows.Add([pscustomobject]@{ Id = $processId; ProcessName = $process.ProcessName; MainWindowTitle = $title.ToString(); MainWindowHandle = $hwnd.ToInt64() })
      }
    }
    return $true
  }
  [void][DesktopWindows]::EnumWindows($visit, [IntPtr]::Zero)
`;

export class ComputerDriver {
  /**
   * @param {{
   *   platform?: string,
   *   execImpl?: Function,
   *   fetchImpl?: Function,
   *   remoteUrl?: string,
   *   artifactsRoot?: string,
   *   env?: object,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.platform = opts.platform || process.platform;
    this.execImpl = typeof opts.execImpl === "function" ? opts.execImpl : defaultExec;
    this.fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
    this.remoteUrl = String(opts.remoteUrl ?? process.env.FUSION_COMPUTER_USE_URL ?? "").trim().replace(/\/+$/, "");
    this.artifactsRoot = opts.artifactsRoot ? assertNotC(opts.artifactsRoot, "computer artifactsRoot") : null;
    this.env = opts.env || process.env;
    this.emergencyStopped = false;
    this._detected = null;
  }

  getArtifactsDir() {
    if (this.artifactsRoot) {
      const safe = assertNotC(this.artifactsRoot, "computer artifactsRoot");
      fs.mkdirSync(safe, { recursive: true });
      return safe;
    }
    return artifactsDir();
  }

  setEmergencyStop(stopped) {
    this.emergencyStopped = Boolean(stopped);
    return this.emergencyStopped;
  }

  _guardActive() {
    if (this.emergencyStopped) {
      fail("桌面自动化急停开关已启用：所有 Computer Use 操作已被拦截，请在设置中恢复。");
    }
  }

  _checkTargetSupport(target) {
    if (target == null) return;
    if (this.platform !== "win32" || this.remoteUrl) fail("窗口标识校验需要本机 Windows 驱动");
    windowHandle(target);
  }

  async detect(force = false) {
    if (this._detected && !force) {
      return { ...this._detected, emergencyStopped: this.emergencyStopped };
    }
    if (this.remoteUrl) {
      this._detected = {
        available: true,
        platform: this.platform,
        driver: "remote-cua-bridge",
        endpoint: this.remoteUrl,
        reason: null,
      };
      return { ...this._detected, emergencyStopped: this.emergencyStopped };
    }
    if (this.platform === "win32") {
      try {
        await this.execImpl(
          "powershell",
          ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"],
          buildComputerExecOpts({ timeout: 5000 }),
        );
        this._detected = {
          available: true,
          platform: "win32",
          driver: "windows-win32-powershell",
          reason: null,
        };
      } catch (err) {
        this._detected = {
          available: false,
          platform: "win32",
          driver: "windows-win32-powershell",
          reason: `PowerShell 不可用：${err?.message || err}`,
        };
      }
      return { ...this._detected, emergencyStopped: this.emergencyStopped };
    }
    if (this.platform === "darwin") {
      this._detected = {
        available: true,
        platform: "darwin",
        driver: "macos-osascript-screencapture",
        reason: null,
      };
      return { ...this._detected, emergencyStopped: this.emergencyStopped };
    }
    // Linux: require active X11 DISPLAY + xdotool / scrot
    const display = this.env?.DISPLAY || "";
    if (!display) {
      this._detected = {
        available: false,
        platform: this.platform,
        driver: "linux-x11",
        reason: "当前为无头 Linux 环境（未检测到桌面 DISPLAY）。在 Windows/macOS 桌面端或配置 FUSION_COMPUTER_USE_URL 后可直接操控本机桌面；网页任务请使用 Browser Use。",
      };
      return { ...this._detected, emergencyStopped: this.emergencyStopped };
    }
    try {
      await this.execImpl("which", ["xdotool"], { timeout: 3000 });
      this._detected = {
        available: true,
        platform: "linux",
        driver: "linux-x11-xdotool",
        reason: null,
      };
    } catch {
      this._detected = {
        available: false,
        platform: "linux",
        driver: "linux-x11-xdotool",
        reason: "Linux 桌面模式需安装 xdotool 与 scrot（或配置 FUSION_COMPUTER_USE_URL 接入 trycua/cua）。",
      };
    }
    return { ...this._detected, emergencyStopped: this.emergencyStopped };
  }

  async _callRemote(action, payload = {}) {
    const res = await this.fetchImpl(`${this.remoteUrl}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...payload }),
    });
    if (!res.ok) fail(`远端 Computer Use 桥接返回 HTTP ${res.status}`);
    return res.json();
  }

  async _runPs(script, env = {}, { sta = false } = {}) {
    this._guardActive();
    const preamble = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n$ProgressPreference = "SilentlyContinue"\n$ErrorActionPreference = "Stop"\n';
    try {
      const command = preamble + "try {\n" + script + "\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }";
      const { stdout } = await this.execImpl(
        "powershell",
        ["-NoProfile", "-NonInteractive", ...(sta ? ["-STA"] : []), "-OutputFormat", "Text", "-EncodedCommand", psEncoded(command)],
        buildComputerExecOpts({ env }),
      );
      return String(stdout || "").trim();
    } catch (err) {
      fail(String(err?.stderr || "Windows 桌面操作执行失败，请检查当前桌面会话").trim().slice(0, 1200));
    }
  }

  async _ensureDesktopReady() {
    this._guardActive();
    const status = await this.detect();
    this._guardActive();
    if (!status.available) fail(status.reason || "当前环境不支持桌面 Computer Use");
  }

  _runPixelOperation(script) {
    return this._runPs(`
      Add-Type -Path '${pointerSource}'
      Add-Type -Namespace AgentFusion -Name Display -MemberDefinition '
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern System.IntPtr SetThreadDpiAwarenessContext(System.IntPtr context);
      '
      [AgentFusion.Display]::SetThreadDpiAwarenessContext([IntPtr](-4)) | Out-Null
      ${script}
    `);
  }

  async listWindows() {
    await this._ensureDesktopReady();
    if (this.remoteUrl) return this._callRemote("list_windows");

    if (this.platform === "win32") {
      const out = await this._runPs(`
        ${windowsInventory}
        ConvertTo-Json -InputObject $windows.ToArray() -Compress
      `);
      const parsed = out ? JSON.parse(out) : [];
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return {
        windows: rows.filter(Boolean).map((r) => ({
          pid: r.Id,
          handle: r.MainWindowHandle ? "hwnd:" + r.MainWindowHandle : undefined,
          process: r.ProcessName,
          title: r.MainWindowTitle,
        })),
      };
    }

    if (this.platform === "darwin") {
      const { stdout } = await this.execImpl("osascript", [
        "-e",
        'tell application "System Events" to get {name, title of every window} of (every process whose background only is false)',
      ]);
      return { windows: [{ title: String(stdout || "").trim() }] };
    }

    const { stdout } = await this.execImpl("wmctrl", ["-lp"]);
    const windows = String(stdout || "")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^(\S+)\s+\S+\s+(\d+)\s+\S+\s+(.*)$/);
        return m ? { id: m[1], pid: Number(m[2]), title: m[3].trim() } : { title: line.trim() };
      });
    return { windows };
  }

  async focusWindow(query) {
    await this._ensureDesktopReady();
    const target = String(query || "").trim();
    if (!target) fail("请提供要切换的窗口标题或进程名关键字");
    if (this.remoteUrl) return this._callRemote("focus_window", { query: target });

    if (this.platform === "win32") {
      const safe = target.replace(/'/g, "''");
      const out = await this._runPixelOperation(`
        Add-Type @"
        using System; using System.Runtime.InteropServices;
        public class WinFocus {
          [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
          [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
          [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
          [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        }
"@
        $query = '${safe}'
        ${windowsInventory}
        if ($query -match '^hwnd:') {
          $matchesFound = @($windows | Where-Object { ("hwnd:" + $_.MainWindowHandle) -eq $query })
        } else {
          $matchesFound = @($windows | Where-Object { [string]$_.Id -eq $query -or $_.MainWindowTitle -eq $query })
        }
        if (!$matchesFound.Count -and $query -notmatch '^hwnd:|^[0-9]+$') {
          $matchesFound = @($windows | Where-Object {
            $_.MainWindowTitle.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $_.ProcessName.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -ge 0
          })
        }
        if (!$matchesFound.Count) { throw "未找到匹配窗口：$query" }
        if ($matchesFound.Count -gt 1) { throw "匹配到多个窗口，请使用 computer_list_windows 中的 hwnd 标识" }
        $p = $matchesFound[0]
        if ([WinFocus]::IsIconic($p.MainWindowHandle)) { [WinFocus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null }
        [WinFocus]::SetForegroundWindow([IntPtr]$p.MainWindowHandle) | Out-Null
        if ([WinFocus]::GetForegroundWindow().ToInt64() -ne $p.MainWindowHandle) {
          [FusionPointer]::ActivateCaption([IntPtr]$p.MainWindowHandle)
        }
        for ($i = 0; $i -lt 10 -and [WinFocus]::GetForegroundWindow().ToInt64() -ne $p.MainWindowHandle; $i++) { Start-Sleep -Milliseconds 30 }
        if ([WinFocus]::GetForegroundWindow().ToInt64() -ne $p.MainWindowHandle) { throw "Windows 未将目标窗口置前，请手动激活后重试" }
        Write-Output "$($p.ProcessName): $($p.MainWindowTitle)"
      `);
      return { focused: out || target };
    }

    if (this.platform === "darwin") {
      const safe = target.replace(/"/g, '\\"');
      await this.execImpl("osascript", ["-e", `tell application "${safe}" to activate`]);
      return { focused: target };
    }

    await this.execImpl("wmctrl", ["-a", target]);
    return { focused: target };
  }

  async screenshot() {
    await this._ensureDesktopReady();
    const dir = this.getArtifactsDir();
    const filename = `desktop_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`;
    const filePath = assertNotC(path.join(dir, filename), "computer screenshot");

    if (this.remoteUrl) {
      const remote = await this._callRemote("screenshot");
      if (remote?.base64) {
        fs.writeFileSync(filePath, Buffer.from(remote.base64, "base64"));
      }
      return {
        filename,
        filePath,
        artifactUrl: `/api/automation/artifacts/${encodeURIComponent(filename)}`,
        base64: remote?.base64 || null,
        width: remote?.width || null,
        height: remote?.height || null,
      };
    }

    let width = null;
    let height = null;
    let origin = null;
    if (this.platform === "win32") {
      const safePath = filePath.replace(/'/g, "''");
      const dims = await this._runPixelOperation(`
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
        $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
        $bmp.Save('${safePath}', [System.Drawing.Imaging.ImageFormat]::Png)
        $g.Dispose(); $bmp.Dispose()
        Write-Output "$($b.Width)x$($b.Height)@$($b.Left),$($b.Top)"
      `);
      const m = dims.match(/(\d+)x(\d+)/);
      if (m) {
        width = Number(m[1]);
        height = Number(m[2]);
      }
      const offset = dims.match(/@(-?\d+),(-?\d+)/);
      if (offset) origin = { x: Number(offset[1]), y: Number(offset[2]) };
    } else if (this.platform === "darwin") {
      await this.execImpl("screencapture", ["-x", filePath]);
    } else {
      await this.execImpl("scrot", [filePath]);
    }

    let base64 = null;
    if (fs.existsSync(filePath)) {
      base64 = fs.readFileSync(filePath).toString("base64");
    }
    return {
      filename,
      filePath,
      artifactUrl: `/api/automation/artifacts/${encodeURIComponent(filename)}`,
      base64,
      width,
      height,
      origin,
    };
  }

  async click({ x, y, button = "left", clicks = 1, target_window } = {}) {
    this._checkTargetSupport(target_window);
    await this._ensureDesktopReady();
    const px = clampCoord(x, "x");
    const py = clampCoord(y, "y");
    const btn = ["left", "right", "middle"].includes(String(button).toLowerCase()) ? String(button).toLowerCase() : "left";
    const count = Math.max(1, Math.min(3, Math.trunc(Number(clicks) || 1)));
    if (this.remoteUrl) return this._callRemote("click", { x: px, y: py, button: btn, clicks: count });

    if (this.platform === "win32") {
      const flags = btn === "right" ? [0x08, 0x10] : btn === "middle" ? [0x20, 0x40] : [0x02, 0x04];
      await this._runPixelOperation(`
        Add-Type @"
        using System; using System.Runtime.InteropServices;
        public class WinMouse {
          [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
        }
"@
        [FusionPointer]::Move(${px}, ${py})
        for ($i = 0; $i -lt ${count}; $i++) {
          [FusionPointer]::RequireTarget(${windowHandle(target_window)}, ${px}, ${py})
          [WinMouse]::mouse_event(${flags[0]}, 0, 0, 0, [UIntPtr]::Zero)
          [WinMouse]::mouse_event(${flags[1]}, 0, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 40
        }
      `);
      return { x: px, y: py, button: btn, clicks: count };
    }

    if (this.platform === "darwin") {
      const action = btn === "right" ? "rc" : count === 2 ? "dc" : "c";
      await this.execImpl("cliclick", [`${action}:${px},${py}`]);
      return { x: px, y: py, button: btn, clicks: count };
    }

    const xBtn = btn === "right" ? "3" : btn === "middle" ? "2" : "1";
    await this.execImpl("xdotool", ["mousemove", String(px), String(py), "click", "--repeat", String(count), xBtn]);
    return { x: px, y: py, button: btn, clicks: count };
  }

  async drag({ from_x, from_y, to_x, to_y, target_window } = {}) {
    this._checkTargetSupport(target_window);
    await this._ensureDesktopReady();
    const x1 = clampCoord(from_x, "from_x");
    const y1 = clampCoord(from_y, "from_y");
    const x2 = clampCoord(to_x, "to_x");
    const y2 = clampCoord(to_y, "to_y");
    if (this.remoteUrl) return this._callRemote("drag", { from_x: x1, from_y: y1, to_x: x2, to_y: y2 });

    if (this.platform === "win32") {
      await this._runPixelOperation(`
        Add-Type @"
        using System; using System.Runtime.InteropServices;
        public class WinDrag {
          [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
        }
"@
        [FusionPointer]::RequireScreen(${x2}, ${y2})
        [FusionPointer]::Move(${x1}, ${y1})
        [FusionPointer]::RequireTarget(${windowHandle(target_window)}, ${x1}, ${y1})
        [WinDrag]::mouse_event(0x02, 0, 0, 0, [UIntPtr]::Zero)
        try {
          Start-Sleep -Milliseconds 60
          [FusionPointer]::Move(${x2}, ${y2})
          Start-Sleep -Milliseconds 60
        } finally {
          [WinDrag]::mouse_event(0x04, 0, 0, 0, [UIntPtr]::Zero)
        }
      `);
      return { from_x: x1, from_y: y1, to_x: x2, to_y: y2 };
    }

    if (this.platform === "darwin") {
      await this.execImpl("cliclick", [`dd:${x1},${y1}`, `du:${x2},${y2}`]);
      return { from_x: x1, from_y: y1, to_x: x2, to_y: y2 };
    }

    await this.execImpl("xdotool", ["mousemove", String(x1), String(y1), "mousedown", "1", "mousemove", String(x2), String(y2), "mouseup", "1"]);
    return { from_x: x1, from_y: y1, to_x: x2, to_y: y2 };
  }

  async type(text, targetWindow) {
    this._checkTargetSupport(targetWindow);
    await this._ensureDesktopReady();
    const value = String(text ?? "");
    if (!value) fail("请提供要输入的文本内容");
    if (this.remoteUrl) return this._callRemote("type", { text: value });

    if (this.platform === "win32") {
      const dir = buildComputerExecOpts().cwd;
      const filename = path.join(dir, `desktop-text-${crypto.randomUUID()}.txt`);
      try {
        fs.writeFileSync(filename, value, { encoding: "utf8", flag: "wx" });
        await this._runPs(`
          Add-Type -Path '${pointerSource}'
          $text = [IO.File]::ReadAllText('${filename.replace(/'/g, "''")}')
          [FusionPointer]::TypeText($text, ${windowHandle(targetWindow)})
        `);
      } finally {
        fs.rmSync(filename, { force: true });
      }
      return { typed: value.length };
    }

    if (this.platform === "darwin") {
      const safe = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      await this.execImpl("osascript", ["-e", `tell application "System Events" to keystroke "${safe}"`]);
      return { typed: value.length };
    }

    await this.execImpl("xdotool", ["type", "--clearmodifiers", "--", value]);
    return { typed: value.length };
  }

  async hotkey(combo, targetWindow) {
    this._checkTargetSupport(targetWindow);
    await this._ensureDesktopReady();
    const clean = String(combo || "").trim();
    if (!clean) fail("请提供快捷键组合（例如 Ctrl+S、Alt+Tab、Enter）");
    if (this.remoteUrl) return this._callRemote("hotkey", { combo: clean });

    if (this.platform === "win32") {
      const keys = toWindowsSendKeys(clean).replace(/'/g, "''");
      await this._runPs(`
        Add-Type -AssemblyName System.Windows.Forms
        ${keyboardGuard(targetWindow)}
        [System.Windows.Forms.SendKeys]::SendWait('${keys}')
      `);
      return { combo: clean };
    }

    if (this.platform === "darwin") {
      await this.execImpl("osascript", ["-e", `tell application "System Events" to keystroke "${clean.replace(/"/g, '\\"')}"`]);
      return { combo: clean };
    }

    await this.execImpl("xdotool", ["key", "--clearmodifiers", toXdotoolKey(clean)]);
    return { combo: clean };
  }

  async backgroundControl(action, options = {}) {
    if (!["list", "inspect", "set_value"].includes(action)) fail("不支持此后台控件操作");
    this._guardActive();
    if (this.platform !== "win32" || this.remoteUrl) fail("后台控件操作仅支持本机 Windows");
    const {target_window, pid, automation_id, control_type, value, expected_token} = options;
    if (!target_window || !windowHandle(target_window) || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) {
      fail("请选择窗口列表中的 hwnd 和 PID");
    }
    const args = {action,target_window,pid};
    if (action !== "list") {
      if (typeof automation_id !== "string" || !automation_id.trim() || automation_id.length > 128 || /[\x00-\x1f\x7f]/.test(automation_id) || control_type !== "Edit") {
        fail("请选择后台控件列表中的 AutomationId 与 Edit 类型");
      }
      Object.assign(args,{automation_id,control_type});
    }
    if (action === "set_value") {
      if (typeof value !== "string" || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value) ||
          typeof expected_token !== "string" || !/^[0-9a-f]{64}$/.test(expected_token)) {
        fail("请输入合法文本和本次检查返回的 token");
      }
      Object.assign(args,{value,expected_token});
    }
    await this._ensureDesktopReady();
    let output;
    try {
      output = await this._runPs(`& '${uiaSource}'`, { FUSION_UIA_INPUT: JSON.stringify(args) }, { sta: true });
    } catch (e) {
      const code = String(e?.message || "").match(/(?:AF_UIA:|UIA:\s*)([a-z_]+)/)?.[1];
      const details = {
        stale_window: "目标窗口已经关闭或改变", wrong_process: "窗口与指定进程不符",
        not_found: "窗口内没有这个控件", ambiguous_selector: "窗口内有多个同名控件",
        stale_token: "控件已变化；请先重新核对", readback_mismatch: "已尝试写入，但读回不一致", write_outcome_unknown: "无法确认写入结果，请先核对控件",
      };
      if (!code) throw e;
      fail((details[code] || "此控件目前无法安全地在后台操作") + "（" + code + "）。未切换到鼠标或键盘操作。");
    }
    let result;
    try { result = JSON.parse(output); } catch { fail("Windows 后台控件未返回有效结果；没有切换到前台操作"); }
    if (result?.ok !== true) fail("Windows 后台控件未确认操作；没有切换到前台操作");
    return result;
  }

  async fillTable({ workbook, sheet, target_window, start_cell = "A1", rows, save = false } = {}) {
    if (this.platform !== "win32" || this.remoteUrl) fail("按单元格录入仅支持本机 Windows 驱动");
    if (typeof workbook !== "string" || !/^[^\\/:*?"<>|\x00-\x1f]{1,250}\.xlsx$/i.test(workbook) ||
        typeof sheet !== "string" || !sheet.trim() || sheet.length > 31 || !target_window) {
      fail("请提供已打开的 .xlsx 工作簿名、确切工作表名和 hwnd 标识");
    }
    this._checkTargetSupport(target_window);
    const address = typeof start_cell === "string" && /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(start_cell);
    if (!address) fail("起始位置须为单个单元格地址");
    if (!Array.isArray(rows) || !rows.length || !Array.isArray(rows[0]) || !rows[0].length ||
        rows.length * rows[0].length > 500 || rows.some(row => !Array.isArray(row) ||
          row.length !== rows[0].length || row.some(cell => typeof cell === "string" ? !cell.length || cell.includes("\0") : !Number.isFinite(cell)))) {
      fail("请提供矩形行数据，最多 500 个文本或数值单元格");
    }
    const col = [...address[1].toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    if (col + rows[0].length - 1 > 16384 || Number(address[2]) + rows.length - 1 > 1048576) fail("录入范围超出工作表边界");
    const payload = JSON.stringify({ workbook, sheet, start_cell: start_cell.toUpperCase(), rows, save: save === true });
    if (payload.length > 16000) fail("单次录入内容过长，请分批填写");
    await this._ensureDesktopReady();
    const result = await this._runPs(`
      Add-Type -Path '${pointerSource}'
      $data = ConvertFrom-Json -InputObject $env:FUSION_TABLE_INPUT
      $handle = ${windowHandle(target_window)}
      function Find-MatchingBook($app, [bool]$fromExactWindow = $false) {
        $active = $app.ActiveWorkbook
        if (($fromExactWindow -or $app.Visible -or [FusionPointer]::IsMinimized($handle)) -and
            $active -and $active.Name -ceq $data.workbook -and
            [FusionPointer]::RootWindow([long]$app.Hwnd) -eq $handle) { return ,$active }
      }
      $book = $null
      try {
        foreach ($native in [FusionPointer]::SpreadsheetWindowObjects($handle)) {
          try { $book = Find-MatchingBook $native.Application $true } catch { continue }
          if ($book) { break }
        }
      } catch { }
      if (!$book) {
        foreach ($progId in @("Excel.Application", "KET.Application")) {
          try { $book = Find-MatchingBook ([Runtime.InteropServices.Marshal]::GetActiveObject($progId)) } catch { continue }
          if ($book) { break }
        }
      }
      if (!$book) { throw "无法核验指定工作簿和窗口；未写入任何内容" }
      if ($book.ReadOnly -or ($data.save -and (!$book.Path -or !$book.Saved))) {
        throw "需要可写、已命名且无未保存改动的工作簿；未写入任何内容"
      }
      try { $sheet = $book.Worksheets.Item([string]$data.sheet) } catch { throw "找不到指定工作表；未写入任何内容" }
      if ($sheet.Name -cne $data.sheet -or $sheet.Visible -ne -1 -or $sheet.ProtectContents) {
        throw "工作表名称必须完全匹配，且可见、未受保护；未写入任何内容"
      }
      $range = $sheet.Range($data.start_cell).Resize($data.rows.Count, $data.rows[0].Count)
      $values = [object[,]]::new($data.rows.Count, $data.rows[0].Count)
      for ($r=0; $r -lt $data.rows.Count; $r++) {
        for ($c=0; $c -lt $data.rows[0].Count; $c++) {
          $current = $range.Cells.Item(($r+1), ($c+1))
          if ($current.MergeCells -or $current.HasFormula -or $null -ne $current.Value2) {
            throw "目标范围含合并格、公式或已有数据；未写入任何内容"
          }
          $v = $data.rows[$r][$c]
          if ($v -is [string]) { $values[$r,$c] = "'" + $v } else { $values[$r,$c] = [double]$v }
        }
      }
      try {
        if ($data.rows.Count -eq 1 -and $data.rows[0].Count -eq 1) { $range.Value2 = $values[0,0] }
        else { $range.Value2 = $values }
        for ($r=0; $r -lt $data.rows.Count; $r++) {
          for ($c=0; $c -lt $data.rows[0].Count; $c++) {
            $current = $range.Cells.Item(($r+1), ($c+1))
            $actual = $current.Value2
            $expected = $data.rows[$r][$c]
            $ok = if ($expected -is [string]) { $actual -is [string] -and $actual -ceq $expected }
                  else { $null -ne $actual -and $actual -isnot [string] -and [double]$actual -eq [double]$expected }
            if (!$ok -or $current.HasFormula) { throw "单元格读回值或类型不一致" }
          }
        }
      } catch {
        $reason = $_.Exception.Message
        try { [void]$range.ClearContents() } catch { throw "$reason；未保存，但无法确认已清除本次录入" }
        throw "$reason；本次范围已清空，未保存"
      }
      if ($data.save) {
        try { $book.Save() } catch { throw "录入已读回核对，但保存失败；请检查工作簿的保存状态" }
        if (!$book.Saved) { throw "录入已读回核对，但应用未确认保存" }
      }
      @{workbook=$book.Name;sheet=$sheet.Name;range=$range.Address();saved=$data.save} | ConvertTo-Json -Compress
    `, { FUSION_TABLE_INPUT: payload });
    return JSON.parse(result);
  }

  async scroll({ x = null, y = null, delta_y = -3, target_window } = {}) {
    this._checkTargetSupport(target_window);
    await this._ensureDesktopReady();
    const dy = Math.trunc(Number(delta_y) || -3);
    if (this.remoteUrl) return this._callRemote("scroll", { x, y, delta_y: dy });

    if (this.platform === "win32") {
      if (target_window != null && (x == null || y == null)) fail("指定窗口滚动需要明确坐标");
      const px = x == null ? null : clampCoord(x, "x");
      const py = y == null ? null : clampCoord(y, "y");
      const h = windowHandle(target_window);
      const moveCode = px === null || py === null ? "" : [
        `[FusionPointer]::RequireTarget(${h}, ${px}, ${py})`,
        `[FusionPointer]::Move(${px}, ${py})`,
        `[FusionPointer]::RequireTarget(${h}, ${px}, ${py})`,
      ].join("\n");
      const wheel = dy * 120;
      await this._runPixelOperation(`
        Add-Type @"
        using System; using System.Runtime.InteropServices;
        public class WinScroll {
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
          [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
        }
"@
        ${moveCode}
        [WinScroll]::mouse_event(0x0800, 0, 0, ${wheel}, [UIntPtr]::Zero)
      `);
      return { delta_y: dy };
    }

    if (this.platform === "linux") {
      const args = [];
      if (x !== null && y !== null) args.push("mousemove", String(clampCoord(x, "x")), String(clampCoord(y, "y")));
      const btn = dy < 0 ? "5" : "4";
      args.push("click", "--repeat", String(Math.max(1, Math.min(20, Math.abs(dy)))), btn);
      await this.execImpl("xdotool", args);
      return { delta_y: dy };
    }

    return { delta_y: dy, note: "macOS scroll requires remote CUA bridge or cliclick extension" };
  }

  async wait(ms = 1000) {
    this._guardActive();
    const clamped = Math.max(100, Math.min(10_000, Math.trunc(Number(ms) || 1000)));
    await new Promise((r) => setTimeout(r, clamped));
    return { waited_ms: clamped };
  }
}

/**
 * Build pi ToolDefinition[] for Computer Use bound to one member.
 * Every execute() double-checks live manual permission (`canUse()`).
 */
export function createComputerTools({ driver, canUse, botId } = {}) {
  if (!driver) return [];
  const guard = () => {
    if (typeof canUse === "function" && !canUse()) {
      fail(`权限不足：成员 ${botId || ""} 尚未获得 Computer Use 手动授权，请在右侧「群信息 → 成员」点击开启。`);
    }
  };
  const ok = (text, details = {}, imageBase64 = null) => {
    const content = [{ type: "text", text: String(text) }];
    if (imageBase64) {
      content.push({ type: "image", data: imageBase64, mimeType: "image/png" });
    }
    return { content, details };
  };

  const tools = [
    {
      name: "computer_list_windows",
      label: "列举桌面窗口",
      description: "列出当前本机桌面上全部可见应用窗口（标题、进程名、PID），对齐 ZCode 窗口感知能力。",
      parameters: obj({}),
      execute: async () => {
        guard();
        const res = await driver.listWindows();
        const lines = (res.windows || []).map((w) => `- ${w.process ? `[${w.process}] ` : ""}${w.title || "(无标题)"}${w.pid ? ` (PID ${w.pid})` : ""}${w.handle ? ` ${w.handle}` : ""}`);
        return ok(lines.length ? lines.join("\n") : "（当前未检测到可见窗口）", res);
      },
    },
    {
      name: "computer_focus_window",
      label: "切换桌面窗口",
      description: "按窗口标题或进程名关键字将目标应用窗口置顶并获取焦点。",
      parameters: obj({ query: str("窗口标题或进程名关键字。Windows 窗口标识请原样传入，例如 hwnd:12345。纯数字表示 PID。") }, ["query"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.focusWindow(params.query);
        return ok(`已将窗口置顶：${res.focused || params.query}`, res);
      },
    },
    {
      name: "computer_screenshot",
      label: "截取桌面屏幕",
      description: "截取本机当前桌面高清 PNG 画面（多模态模型可直接观察界面与坐标，同时返回预览链接）。",
      parameters: obj({}),
      execute: async () => {
        guard();
        const res = await driver.screenshot();
        const dims = res.width && res.height ? ` (${res.width}x${res.height})` : "";
        const coords = res.origin ? `\n桌面坐标 = 截图像素坐标 + 原点 (${res.origin.x}, ${res.origin.y})。` : "";
        return ok(
          `桌面截图已保存${dims}：${res.artifactUrl}\n本地文件：${res.filePath}${coords}`,
          { artifact_url: res.artifactUrl, filename: res.filename, width: res.width, height: res.height, origin: res.origin },
          res.base64,
        );
      },
    },
    {
      name: "computer_click",
      label: "桌面鼠标点击",
      description: "移动鼠标至桌面坐标 (x, y) 并执行单击/双击/右键点击。操作前应先调用 computer_screenshot 确认坐标。",
      parameters: obj(
        {
          x: num("屏幕横坐标 x（像素）"),
          y: num("屏幕纵坐标 y（像素）"),
          button: str("鼠标按键：left（默认）、right、middle"),
          clicks: num("点击次数：1（单击，默认）或 2（双击）"),
          target_window: str("本机 Windows 可选：仅点击属于此 hwnd 的位置"),
        },
        ["x", "y"],
      ),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.click(params);
        return ok(`已在 (${res.x}, ${res.y}) 执行 ${res.button} 键点击 ×${res.clicks}`, res);
      },
    },
    {
      name: "computer_drag",
      label: "桌面鼠标拖拽",
      description: "按住鼠标左键从 (from_x, from_y) 拖拽至 (to_x, to_y)。",
      parameters: obj(
        {
          from_x: num("起点 x"),
          from_y: num("起点 y"),
          to_x: num("终点 x"),
          to_y: num("终点 y"),
          target_window: str("本机 Windows 可选：校验拖拽起点所属 hwnd"),
        },
        ["from_x", "from_y", "to_x", "to_y"],
      ),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.drag(params);
        return ok(`已从 (${res.from_x}, ${res.from_y}) 拖拽至 (${res.to_x}, ${res.to_y})`, res);
      },
    },
    {
      name: "computer_type",
      label: "桌面键盘输入",
      description: "向当前聚焦的桌面应用窗口输入文本内容。",
      parameters: obj({ text: str("要输入的文本"), target_window: str("本机 Windows 可选：输入前核验前台 hwnd") }, ["text"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.type(params.text, params.target_window);
        return ok(`已向当前桌面窗口输入 ${res.typed} 个字符`, res);
      },
    },
    {
      name: "computer_uia_list",
      label: "查找后台可操作控件",
      description: "只在指定的本机 Windows 窗口找支持后台录入的控件，不读取它们的文本、不切换焦点。使用 computer_list_windows 返回的 HWND 和 PID。找不到时不要尝试用坐标兜底。",
      parameters: obj({target_window: str("目标 hwnd"),pid:num("窗口 PID")}, ["target_window","pid"]),
      execute: async (_id, params = {}) => { guard(); const r = await driver.backgroundControl("list", params); return ok(JSON.stringify(r),r); },
    },
    {
      name: "computer_uia_inspect",
      label: "核对后台控件",
      description: "核对唯一、受支持的 Windows 编辑控件，返回当前 token；不读取正文，不占用桌面。",
      parameters: obj({target_window:str("目标 hwnd"),pid:num("窗口 PID"),automation_id:str("原样使用列表的 AutomationId"),control_type:str("列表返回的控件类型 Edit")}, ["target_window","pid","automation_id","control_type"]),
      execute: async (_id, params = {}) => { guard(); const r = await driver.backgroundControl("inspect", params); return ok(JSON.stringify(r),r); },
    },
    {
      name: "computer_uia_set_value",
      label: "后台填写原生编辑控件",
      description: "用 Windows 控件自身的能力设置文本并回读核对，不接管鼠标、键盘或焦点。目标变化或不支持则报错，不改用坐标。",
      parameters: obj({target_window:str("目标 hwnd"),pid:num("窗口 PID"),automation_id:str("核对过的 AutomationId"),control_type:str("控件类型 Edit"),value:str("新文本（不要传密码）"),expected_token:str("computer_uia_inspect 返回的当前 token")}, ["target_window","pid","automation_id","control_type","value","expected_token"]),
      execute: async (_id, params = {}) => { guard(); const r = await driver.backgroundControl("set_value", params); return ok(JSON.stringify(r),r); },
    },
    {
      name: "computer_fill_table",
      label: "按单元格录入表格",
      description: "本机 Windows：写入已打开的 .xlsx 工作簿的指定工作表和空白单元格，免用截图坐标。只写文字或数值，不执行公式；读回一致后可保存。",
      parameters: obj({
        workbook: str("准确的 .xlsx 工作簿名（不是文件路径）"),
        sheet: str("确切工作表名称"),
        target_window: str("computer_list_windows 返回的 hwnd 标识"),
        start_cell: str("左上角单元格，如 A1"),
        rows: { type: "array", items: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } }, description: "二维矩形数据，最多 500 个单元格" },
        save: { type: "boolean", description: "必须明确选择：已获保存授权时传 true，若只录入不保存则传 false" },
      }, ["workbook", "sheet", "target_window", "rows", "save"]),
      execute: async (_id, params = {}) => {
        guard();
        if (typeof params.save !== "boolean") fail("请明确传入 save：true 表示读回一致后保存，false 表示不保存");
        const res = await driver.fillTable(params);
        return ok([res.workbook, res.sheet, res.range, res.saved ? "已读回并保存" : "已读回，尚未保存"].join(" / "), res);
      },
    },
    {
      name: "computer_hotkey",
      label: "桌面快捷键",
      description: "发送组合快捷键（例如 Ctrl+S、Ctrl+C、Alt+Tab、Enter、Escape）。",
      parameters: obj({ combo: str("组合键，例如 Ctrl+S 或 Alt+Tab"), target_window: str("本机 Windows 可选：发送前核验前台 hwnd") }, ["combo"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.hotkey(params.combo, params.target_window);
        return ok(`已发送桌面快捷键：${res.combo}`, res);
      },
    },
    {
      name: "computer_scroll",
      label: "桌面滚轮滚动",
      description: "在指定坐标（或当前鼠标位置）滚动鼠标滚轮，delta_y 为负数向下滚、正数向上滚。",
      parameters: obj({
        x: num("可选：目标横坐标 x"),
        y: num("可选：目标纵坐标 y"),
        delta_y: num("滚动格数：负数为向下（如 -5），正数为向上（如 5）"),
        target_window: str("本机 Windows：目标 hwnd，需要同时提供 x 和 y"),
      }),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.scroll(params);
        return ok(`已执行桌面滚轮滚动（delta_y=${res.delta_y}）`, res);
      },
    },
    {
      name: "computer_wait",
      label: "等待界面响应",
      description: "暂停等待桌面应用加载或动画完成（100–10000ms），常用于操作后重新截图前。",
      parameters: obj({ ms: num("等待毫秒数（100–10000，默认 1000）") }),
      execute: async (_id, params = {}) => {
        guard();
        const res = await driver.wait(params.ms);
        return ok(`已等待 ${res.waited_ms}ms`, res);
      },
    },
  ];
  return tools.map(tool => {
    if (!isDesktopForegroundTool(tool.name)) return tool;
    return {
      ...tool,
      description: tool.description + " 会占用桌面输入或焦点。优先使用后台工具；确有必要时，只能在人工批准本次后执行。",
      execute: async (toolCallId, input = {}, ...rest) => {
        guard();
        driver._guardActive?.();
        assertDesktopForeground(toolCallId, tool.name, input);
        if (driver.platform === "win32" && !driver.remoteUrl) {
          const target = tool.name === "computer_focus_window" ? input.query : input.target_window;
          if (!target) fail("本机桌面接管需要明确的目标窗口 hwnd");
          windowHandle(target);
        }
        return tool.execute(toolCallId, input, ...rest);
      },
    };
  });
}

export default ComputerDriver;
