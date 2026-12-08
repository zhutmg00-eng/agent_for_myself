import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

if (process.platform !== "win32") throw Error("Windows is required.");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const qa = args.has("--qa");
const product = qa ? "AgentFusion Installer Check" : "AgentFusion";
const dist = path.join(root, "dist");
const payload = path.join(dist, "AgentFusion-win64");
const getVersion = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
const version = getVersion(root);
const compiler = process.env.AF_MAKENSIS;
if (!compiler || !path.isAbsolute(compiler) || !fs.existsSync(compiler)) {
  throw Error("Set AF_MAKENSIS to the absolute path of NSIS 3.11 makensis.exe.");
}
const installedVersion = spawnSync(compiler, ["/VERSION"], { encoding: "utf8", windowsHide: true });
if (installedVersion.status || !installedVersion.stdout?.trim().startsWith("v3.11")) throw Error("NSIS 3.11 required.");
if (!args.has("--skip-portable")) {
  const build = spawnSync(process.execPath, ["scripts/build_portable.mjs", "--strict"], { cwd: root, stdio: "inherit", windowsHide: true });
  if (build.status !== 0) throw Error("Portable build failed");
}
if (getVersion(path.join(payload, "resources", "app")) !== version || !fs.existsSync(path.join(payload, "AgentFusion.exe"))) {
  throw Error("Staged portable build is stale or missing.");
}
const scratch = fs.mkdtempSync(path.join(dist, ".installer-"));
const output=path.join(dist, [product.replaceAll(" ", "-"), version, "win-x64-setup.exe"].join("-"));
const filePaths = [], dirPaths = [];
function walk(dir, sub = "") {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
    const rel=path.join(sub, entry.name);
    if (/[\r\n"$]/.test(rel) || entry.isSymbolicLink()) throw Error("Unexpected payload path: "+rel);
    if (entry.isDirectory()) { dirPaths.push(rel); walk(path.join(dir,entry.name),rel); }
    else if (entry.isFile()) filePaths.push(rel);
    else throw Error("Unexpected payload type: "+rel);
  }
}
walk(payload);
if(filePaths.some((f)=>/(^|[\\/])(?:\.env(?:\.|$)|agentfusion-data-root\.txt$|Uninstall\.exe$|[^\\/]+\.db$)/i.test(f))) throw Error("Portable payload contains a local config/database.");
const cleanup = path.join(scratch, "uninstall-files.nsh");
const line = (cmd, rel) => cmd+' "$INSTDIR\\'+rel+'"';
fs.writeFileSync(cleanup, "\ufeff"+filePaths.map(f=>line("Delete", f)).concat(dirPaths.reverse().map(d=>line("RMDir", d))).join("\r\n")+"\r\n","utf8");
const preflight = path.join(scratch, "preflight.nsh");
const check = (prefix, rel) => line("Push", rel) + "\r\nCall " + prefix + "CheckPath\r\nIfErrors 0 +3\r\nSetErrorLevel 1\r\nQuit";
const checkDirs = (prefix) => ["", ...dirPaths].map(d=>check(prefix,d)).join("\r\n")+"\r\n";
fs.writeFileSync(preflight, "\ufeff"+checkDirs(""), "utf8");
const removal = fs.readFileSync(cleanup,"utf8").replace(/^\uFEFF/,"");
fs.writeFileSync(cleanup, "\ufeff"+checkDirs("un.")+removal, "utf8");
const defines={...(args.has("--fast") ? {FAST_COMPRESSION:1} : {}),PREFLIGHT:preflight,PRODUCT:product,VERSION:version, PAYLOAD:payload,ICON:path.join(root,"desktop","assets","icon.ico"), OUTPUT:output, CLEANUP:cleanup};
const cp=spawnSync(compiler,["/INPUTCHARSET","UTF8","/V2",...Object.entries(defines).map(([k,v])=>"/D"+k+"="+v),path.join(root,"scripts","installer","agentfusion.nsi")],{cwd:root,stdio:"inherit",windowsHide:true,env:{...process.env,TEMP:scratch,TMP:scratch}});
if(cp.status !== 0) throw Error("NSIS build failed: "+(cp.error||cp.status));
const digest=createHash("sha256").update(fs.readFileSync(output)).digest("hex");
fs.writeFileSync(output+".sha256",digest+"  "+path.basename(output)+"\n");
console.log(output, digest);
