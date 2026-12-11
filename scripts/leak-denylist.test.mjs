import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256, tokens, findLeaks } from "./leak-denylist.mjs";

const SCRIPT = fileURLToPath(new URL("./leak-denylist.mjs", import.meta.url));
const denylist = ["192.0.2.10", "example", "jane example"].map(sha256).join("\n") + "\n\n";

const diff = [
  "diff --git a/README.md b/README.md",
  "--- a/README.md",
  "+++ b/README.md",
  "@@ -1,0 +5,2 @@",
  "+host is 192.0.2.10 today",
  "+Thanks, Jane Example!",
  "diff --git a/package-lock.json b/package-lock.json",
  "--- a/package-lock.json",
  "+++ b/package-lock.json",
  "@@ -1,0 +1,1 @@",
  "+192.0.2.10",
].join("\n");

test("tokens: words, trailing dots, ips and adjacent pairs", () => {
  const t = tokens("See Jane Example. at 192.0.2.10.");
  for (const x of ["jane", "example", "jane example", "192.0.2.10"]) assert.ok(t.has(x), x);
});

test("a denylisted ip, word and two-word name are caught with file:line", () => {
  assert.deepEqual(findLeaks(diff, denylist), [
    "README.md:5: matches private denylist entry #1",
    "README.md:6: matches private denylist entry #2",
    "README.md:6: matches private denylist entry #3",
  ]);
});

test("package-lock.json is skipped", () => {
  assert.ok(!findLeaks(diff, denylist).some((h) => h.startsWith("package-lock.json")));
});

function runCli(env) {
  const dir = mkdtempSync(join(tmpdir(), "leak-"));
  const git = (...a) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "clean\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "b.txt"), "x\nreach me at 192.0.2.10\n");
  git("add", "."); git("commit", "-qm", "add");
  return spawnSync("node", [SCRIPT], { cwd: dir, encoding: "utf8", env: { ...process.env, BASE_REF: "main", ...env } });
}

test("cli: reports file:line, exits 1, never prints the token or hash", () => {
  const r = runCli({ LEAK_DENYLIST: denylist });
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), "sub/b.txt:2: matches private denylist entry #1");
  assert.ok(!(r.stdout + r.stderr).includes("192.0.2.10"));
  assert.ok(!(r.stdout + r.stderr).includes(sha256("192.0.2.10")));
});

test("cli: empty denylist exits 0", () => {
  assert.equal(runCli({ LEAK_DENYLIST: "" }).status, 0);
});
