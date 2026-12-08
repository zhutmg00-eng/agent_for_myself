import assert from "node:assert/strict";
import { test } from "node:test";
import desktopData from "../desktop/data-root.cjs";
const { CONFIG_NAME, decodeInstalledDataRoot, resolveDesktopDataRoot } = desktopData;

test("installer config accepts UTF-8 and Unicode NSIS sidecar without losing Chinese paths", () => {
  const name = "E:\\桌面应用\\调研数据";
  assert.equal(decodeInstalledDataRoot(Buffer.from("\ufeff" + name + "\r\n")), name);
  assert.equal(decodeInstalledDataRoot(Buffer.from("\ufeff" + name + "\r\n", "utf16le")), name);
  for (const bad of ["relative", "D:\\", "\\\\share\\data", "D:\\A\nE:\\B", "E:\\A\\.."]) {
    assert.throws(() => decodeInstalledDataRoot(Buffer.from(bad)));
  }
});

test("desktop honors the existing guard and env override; portable keeps its prior default", () => {
  let reads = 0;
  let configured = "E:\\Research data";
  const fs = {
    statSync(file) {
      assert.ok(file.endsWith(CONFIG_NAME));
      return { isFile: () => true, size: 100 };
    },
    readFileSync() { reads++; return Buffer.from(configured); },
  };
  const verify = (value) => {
    if (/^c:/i.test(value)) throw new Error("protected");
    return value;
  };
  const opts = { override: "", fallback: "D:\\AgentFusion", packaged: true, execPath: "E:\\Program Files\\AgentFusion\\AgentFusion.exe", platform: "win32", fileSystem: fs, verify };
  assert.equal(resolveDesktopDataRoot({ ...opts, override: "F:\\Override" }), "F:\\Override");
  assert.equal(reads, 0);
  assert.equal(resolveDesktopDataRoot(opts), configured);
  assert.equal(resolveDesktopDataRoot({ ...opts, packaged: false }), "D:\\AgentFusion");
  configured = "C:\\No";
  assert.throws(() => resolveDesktopDataRoot(opts), /protected/);
  configured = "E:\\Program Files\\agentfusion\\data";
  assert.throws(() => resolveDesktopDataRoot(opts), /必须分开/);
  configured = "E:\\Program Files";
  assert.throws(() => resolveDesktopDataRoot(opts), /必须分开/);
});
