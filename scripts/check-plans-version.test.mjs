import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-plans-version.mjs", import.meta.url));

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "plans-check-"));
  const git = (...a) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const plans = (version, extra = "") => {
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config/plans.json"), JSON.stringify({ version, plans: [extra] }));
    git("add", "-A");
    git("commit", "-q", "-m", `v${version}${extra}`);
  };
  git("init", "-q", "-b", "main");
  return { dir, git, plans };
}

const check = (dir) => spawnSync("node", [SCRIPT, "main"], { cwd: dir, encoding: "utf8" }).status;

test("a branch that never changed plans.json passes after main bumps it", () => {
  const { dir, git, plans } = repo();
  plans(4);
  git("checkout", "-q", "-b", "pr");
  writeFileSync(join(dir, "other.txt"), "x");
  git("add", "-A"); git("commit", "-q", "-m", "other");
  git("checkout", "-q", "main"); plans(5); git("checkout", "-q", "pr");
  assert.equal(check(dir), 0);
});

test("a branch that changed plans.json without a higher version than main fails", () => {
  const { dir, git, plans } = repo();
  plans(4);
  git("checkout", "-q", "-b", "pr"); plans(5, "pr");
  git("checkout", "-q", "main"); plans(5); git("checkout", "-q", "pr");
  assert.equal(check(dir), 1);
});

test("a branch that bumps past main passes", () => {
  const { dir, git, plans } = repo();
  plans(4);
  git("checkout", "-q", "-b", "pr"); plans(6, "pr");
  git("checkout", "-q", "main"); plans(5); git("checkout", "-q", "pr");
  assert.equal(check(dir), 0);
});
