// Dedicated CLI child only: Commander needs Node-style argv under Electron's run-as-node.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const children = require("node:child_process");
const cli = require.resolve("@playwright/cli/playwright-cli.js");
const daemon = path.join(path.dirname(require.resolve("playwright-core/package.json")), "lib", "entry", "cliDaemon.js");
const entry = process.argv[2];
if (entry !== cli && entry !== daemon) throw new Error("Invalid Playwright subprocess");
Object.defineProperty(process, "defaultApp", { value: true, configurable: true });
if (entry === cli) {
  const spawn = children.spawn;
  children.spawn = function (command, args, options) {
    if (command === process.execPath && Array.isArray(args) && args[0] === daemon) {
      return spawn.call(this, command, [__filename, ...args], options);
    }
    return spawn.apply(this, arguments);
  };
}
if (!fs.existsSync(entry)) throw new Error("Missing Playwright runtime");
process.argv.splice(1, 1);
require(entry);
