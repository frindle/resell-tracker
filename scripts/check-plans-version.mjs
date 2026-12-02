// CI check: if config/plans.json differs from the base branch, its "version" must be strictly greater,
// so an older file with the same version cannot be replayed. Passes when the file is unchanged.
// Usage: node scripts/check-plans-version.mjs [baseRef]   (default origin/main)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const base = process.argv[2] || 'origin/main';
const file = 'config/plans.json';
const cur = readFileSync(file, 'utf8');
let old;
try {
  old = execFileSync('git', ['show', `${base}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
} catch {
  console.log(`${file} not on ${base}; nothing to compare`);
  process.exit(0);
}
if (cur === old) {
  console.log(`${file} unchanged from ${base}`);
  process.exit(0);
}
const nv = JSON.parse(cur).version;
const ov = JSON.parse(old).version;
if (!(typeof nv === 'number' && typeof ov === 'number' && nv > ov)) {
  console.error(`${file} changed but version ${nv} is not greater than ${base} version ${ov}. Bump it.`);
  process.exit(1);
}
console.log(`${file} version ${ov} -> ${nv}`);
