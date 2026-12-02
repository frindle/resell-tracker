// Signs config/plans.json with the Ed25519 key in env PLANS_SIGNING_KEY (PEM PKCS8). Never prints the key.
//
//   node scripts/sign-plans.mjs --out <dir>
//     What the Sign plans workflow runs on main: validates the file (lib/stepPlan.ts, the same validator the
//     tracker and the extension use), signs it, and writes <dir>/plans.json (the exact bytes that were signed)
//     and <dir>/plans.json.sig (one line, base64). The pair is checked against config/plans.pub before it is
//     written, so a bad pair is never published.
//   node scripts/sign-plans.mjs
//     Writes config/plans.json.sig next to the file, only when it changed (the copy built into the image).
//   --config <dir>   read plans.json and plans.pub from another folder (the tests use it).
//
// Refuses without plans.pub, or when the key's public half does not match it.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const die = (m) => { console.error(`sign-plans: ${m}`); process.exit(1); };

const args = process.argv.slice(2);
function opt(name) {
  const i = args.indexOf(name);
  if (i < 0) return null;
  if (!args[i + 1] || args[i + 1].startsWith('--')) die(`${name} needs a folder`);
  return args[i + 1];
}
const configArg = opt('--config');
const outArg = opt('--out');
const dir = configArg ? pathToFileURL(`${path.resolve(configArg)}/`) : new URL('../config/', import.meta.url);

const pubFile = new URL('plans.pub', dir);
if (!existsSync(pubFile)) die('plans.pub is missing');
const pem = process.env.PLANS_SIGNING_KEY;
if (!pem) die('PLANS_SIGNING_KEY is not set');

let priv;
try { priv = createPrivateKey(pem); } catch { die('PLANS_SIGNING_KEY is not a valid PEM private key'); }
if (priv.asymmetricKeyType !== 'ed25519') die('PLANS_SIGNING_KEY is not an Ed25519 key');

const wantX = Buffer.from(readFileSync(pubFile, 'utf8').trim(), 'base64').toString('base64url');
const gotX = createPublicKey(priv).export({ format: 'jwk' }).x;
if (wantX !== gotX) die('the signing key does not match plans.pub');

const data = readFileSync(new URL('plans.json', dir));
const signature = sign(null, data, priv);
const line = `${signature.toString('base64')}\n`;

if (outArg) {
  // The validator is TypeScript: run this with a Node that strips types (22.18 or newer, or --experimental-strip-types).
  const { validatePlanFile } = await import('../lib/stepPlan.ts');
  const text = data.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(data)) die('plans.json is not UTF-8 text');
  let parsed;
  try { parsed = JSON.parse(text); } catch { die('plans.json is not valid JSON'); }
  const check = validatePlanFile(parsed);
  if (!check.ok) die(`plans.json is not valid, not signed: ${check.reason}`);
  const pub = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: wantX }, format: 'jwk' });
  if (!verify(null, data, pub, signature)) die('the new signature does not verify against plans.pub');
  const out = path.resolve(outArg);
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'plans.json'), data);
  writeFileSync(path.join(out, 'plans.json.sig'), line);
  console.log(`sign-plans: signed plans version ${check.file.version}`);
} else {
  const sigFile = new URL('plans.json.sig', dir);
  if (existsSync(sigFile) && readFileSync(sigFile, 'utf8') === line) {
    console.log('sign-plans: signature unchanged');
  } else {
    writeFileSync(sigFile, line);
    console.log('sign-plans: wrote plans.json.sig');
  }
}
