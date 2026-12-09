import { spawnSync } from 'node:child_process';

const revision = process.argv[2] ?? 'HEAD';
function git(args, input) {
  const result = spawnSync('git', args, { input, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.toString('utf8').trim());
  return result.stdout;
}

const commit = git(['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])
  .toString('utf8').trim();
const rows = git(['ls-tree', '-r', '-z', commit, '--', 'src', 'desktop', 'web', 'scripts'])
  .toString('utf8').split('\0').filter(Boolean)
  .map(entry => {
    const tab = entry.indexOf('\t');
    const [, kind, oid] = entry.slice(0, tab).split(' ');
    return { kind, oid, path: entry.slice(tab + 1) };
  })
  .filter(row => row.kind === 'blob' && /\.(?:js|cjs|mjs|jsx|css|html|svg|nsi)$/i.test(row.path));
const bytes = rows.length === 0 ? Buffer.alloc(0) : git(['cat-file', '--batch'], rows.map(row => row.oid).join('\n') + '\n');
const counts = { production: {}, tooling: {}, generated: {} };
let offset = 0;
for (const { oid, path } of rows) {
  const nl = bytes.indexOf(10, offset);
  if (nl < 0) throw new Error('Missing blob header: ' + path);
  const [actual, kind, size] = bytes.toString('utf8', offset, nl).split(' ');
  const length = Number(size);
  if (actual !== oid || kind !== 'blob' || !Number.isSafeInteger(length) || length < 0 ||
      bytes[nl + length + 1] !== 10) throw new Error('Invalid blob response: ' + path);
  const content = bytes.subarray(nl + 1, nl + 1 + length).toString('utf8');
  offset = nl + length + 2;
  const group = /\.bundle\.js$/i.test(path) ? 'generated' : path.startsWith('scripts/') ? 'tooling' : 'production';
  const dir = path.split('/')[0];
  const counter = counts[group][dir] ??= { files: 0, physicalLines: 0, nonblankLines: 0 };
  const lines = content === '' ? [] : content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  counter.files++;
  counter.physicalLines += lines.length;
  counter.nonblankLines += lines.filter(line => line.trim().length > 0).length;
}
if (offset !== bytes.length) throw new Error('Unexpected trailing git output');
const totals = Object.fromEntries(Object.entries(counts).map(([group, dirs]) => [
  group, Object.values(dirs).reduce((acc, dir) => {
    for (const key of Object.keys(acc)) acc[key] += dir[key];
    return acc;
  }, { files: 0, physicalLines: 0, nonblankLines: 0 }),
]));
console.log(JSON.stringify({ commit, totals, counts }, null, 2));