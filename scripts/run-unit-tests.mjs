// `npm test`: runs every unit test in the repo with Node's built-in runner (type stripping, no framework).
// It finds the files itself so that adding a test never touches package.json: a single long list there
// made every pair of open PRs that added a test conflict on the same line.
//
// A unit test is any *.test.ts, *.test.js or *.test.mjs outside node_modules and dot-folders, except:
//   - *.db.test.ts: they need a database, and CI runs each against one in its own step (test:*-db scripts);
//   - SEPARATE below: tests CI already runs in a step of their own.
//
//   node scripts/run-unit-tests.mjs            run them all (TZ fixed, as the tests expect)
//   node scripts/run-unit-tests.mjs --list     print the files it would run, one per line
//   node scripts/run-unit-tests.mjs <file>...  run only these (flags such as --test-name-pattern=x pass to node)
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEPARATE = new Set(["lib/groupChecks.test.ts"]); // npm run test:group-checks
const SKIP_DIRS = new Set(["node_modules", "coverage", "dist", "build"]);

export function isUnitTest(rel) {
  return /\.test\.(ts|js|mjs)$/.test(rel) && !/\.db\.test\.ts$/.test(rel) && !SEPARATE.has(rel);
}

export function findUnitTests(root = ROOT) {
  const found = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const rel = relative(root, p).split(sep).join("/");
        if (isUnitTest(rel)) found.push(rel);
      }
    }
  };
  walk(root);
  return found.sort();
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  if (args[0] === "--list") {
    process.stdout.write(findUnitTests().join("\n") + "\n");
    process.exit(0);
  }
  const flags = args.filter((a) => a.startsWith("-"));
  const named = args.filter((a) => !a.startsWith("-"));
  const files = named.length ? named : findUnitTests();
  if (!files.length) {
    console.error("run-unit-tests: no test files found");
    process.exit(1);
  }
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...flags, ...files], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, TZ: "America/Los_Angeles" },
  });
  process.exit(r.status ?? 1);
}
