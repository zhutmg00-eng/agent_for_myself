'use strict';
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_NAME = 'agentfusion-data-root.txt';
const MAX_BYTES = 4096;

function decodeInstalledDataRoot(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) throw new Error('安装数据目录配置为空或过长。');
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  let text;
  try {
    text = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('安装数据目录配置必须使用 UTF-8 或带 BOM 的 UTF-16LE。');
  }
  const raw = text.trim();
  if (!/^[a-z]:[\\/][^\r\n\x00]+$/i.test(raw)) throw new Error('安装数据目录必须是绝对的本地磁盘目录。');
  const normalized = path.win32.normalize(raw);
  if (normalized === path.win32.parse(normalized).root || /^[a-z]:[\\/]$/i.test(normalized)) {
    throw new Error('安装数据目录不能是磁盘根目录。');
  }
  return normalized;
}

function resolveDesktopDataRoot({
  override = process.env.FUSION_DATA_ROOT,
  packaged = false,
  platform = process.platform,
  execPath = process.execPath,
  fallback,
  fileSystem = fs,
  verify,
} = {}) {
  let selected = String(override || '').trim();
  if (!selected && packaged && platform === 'win32') {
    const file = path.win32.join(path.win32.dirname(execPath), CONFIG_NAME);
    let stat;
    try { stat = fileSystem.statSync(file); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (stat) {
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) throw new Error('安装数据目录配置无效。请重新运行安装程序。');
      selected = decodeInstalledDataRoot(fileSystem.readFileSync(file));
      const installedDir = path.win32.dirname(execPath);
      const contains = (parent, child) => {
        const rel = path.win32.relative(parent, child);
        return !rel || (!path.win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\'));
      };
      if (contains(installedDir, selected) || contains(selected, installedDir)) {
        throw new Error('安装目录和数据目录必须分开，不能互相包含。');
      }
    }
  }
  return verify(selected || fallback, 'FUSION_DATA_ROOT');
}

module.exports = { CONFIG_NAME, decodeInstalledDataRoot, resolveDesktopDataRoot };
