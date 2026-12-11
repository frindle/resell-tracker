// The npm test runner finds the unit tests itself (scripts/run-unit-tests.mjs); these pin what it picks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnitTest, findUnitTests } from "./run-unit-tests.mjs";

test("a unit test is a .test.ts or .test.js file", () => {
  assert.equal(isUnitTest("lib/dateWindow.test.ts"), true);
  assert.equal(isUnitTest("workers/order-inbox/src/handlers.test.js"), true);
  assert.equal(isUnitTest("lib/dateWindow.ts"), false);
  assert.equal(isUnitTest("lib/fixtures/test.ts"), false);
});

test("database tests and tests CI runs on their own are left out", () => {
  assert.equal(isUnitTest("lib/books/bank/bank.db.test.ts"), false);
  assert.equal(isUnitTest("lib/groupChecks.test.ts"), false);
});

test("it finds the repo's unit tests, including this one, and nothing under node_modules", () => {
  const files = findUnitTests();
  for (const f of ["lib/dateWindow.test.ts", "app/api/sidecar/info/route.test.ts",
                   "workers/order-inbox/src/handlers.test.js", "scripts/runUnitTests.test.ts"]) {
    assert.ok(files.includes(f), f);
  }
  assert.ok(files.length > 250, `only ${files.length} found`);
  assert.equal(files.some((f) => f.includes("node_modules/") || f.endsWith(".db.test.ts")), false);
  assert.deepEqual(files, [...files].sort());
});
