// PR leak check: fails when a line the PR adds contains a token from the private denylist.
// LEAK_DENYLIST is a repo secret: newline-separated sha256 hex of lowercased tokens (a word, an IPv4, or two adjacent
// words joined by one space). Only hashes are stored, so this public repo never holds the private values.
// Output is `file:line: matches private denylist entry #n` and never the token, the line or the hash.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

export function tokens(line) {
  const out = new Set();
  const words = line
    .toLowerCase()
    .split(/[^a-z0-9._@-]+/)
    .map((w) => w.replace(/\.+$/, ""))
    .filter(Boolean);
  for (const w of words) out.add(w);
  for (let i = 0; i + 1 < words.length; i++) out.add(`${words[i]} ${words[i + 1]}`);
  for (const ip of line.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) out.add(ip);
  return out;
}

// Added lines of a unified=0 diff as {file, line, text}; lock files and binary files are skipped.
export function addedLines(diff) {
  const res = [];
  let file = null;
  let n = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      const p = l.slice(4);
      file = p === "/dev/null" || p.endsWith("package-lock.json") ? null : p.replace(/^b\//, "");
    } else if (l.startsWith("@@")) {
      n = Number(/\+(\d+)/.exec(l)?.[1] ?? 0) - 1;
    } else if (l.startsWith("+")) {
      n++;
      if (file) res.push({ file, line: n, text: l.slice(1) });
    }
  }
  return res;
}

export function findLeaks(diff, denylist) {
  const set = new Map();
  denylist.split("\n").map((s) => s.trim().toLowerCase()).filter(Boolean).forEach((h, i) => {
    if (!set.has(h)) set.set(h, i + 1);
  });
  const hits = [];
  for (const { file, line, text } of addedLines(diff)) {
    for (const t of tokens(text)) {
      const idx = set.get(sha256(t));
      if (idx) hits.push(`${file}:${line}: matches private denylist entry #${idx}`);
    }
  }
  return [...new Set(hits)];
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const denylist = process.env.LEAK_DENYLIST ?? "";
  if (!denylist.trim()) {
    console.log("leak-denylist: LEAK_DENYLIST is empty (fork PR or secret not set); skipping.");
    process.exit(0);
  }
  const base = process.env.BASE_REF || "main";
  // --binary off: binary files show as "Binary files differ" with no +lines.
  const diff = execFileSync("git", ["diff", "-U0", "--no-color", "--no-ext-diff", `origin/${base}...HEAD`], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const hits = findLeaks(diff, denylist);
  for (const h of hits) console.log(h);
  process.exit(hits.length ? 1 : 0);
}
