#!/usr/bin/env node
// Self-check for audit.mjs: build a fixture skill tree in a temp HOME that trips
// every detector (malformed, dangling symlink, shadowed, near-duplicate) plus a
// symlink cycle, run the audit against it, assert on the report. The cycle is
// the load-bearing case: without the seen/realpath guard the walk never returns
// and this test times out.
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import os from "node:os";

import { overlappingPairs } from "./overlap.mjs";

// Empty, singleton, repeated and disjoint sets. Scan order matters.
assert.deepEqual([...overlappingPairs([
  new Set(["x", "y"]), new Set(), new Set(["z", "y"]),
  new Set(["x", "y"]), new Set(["solo"]),
])], [[0, 2, 1 / 3], [0, 3, 1], [2, 3, 1 / 3]]);

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureHome = mkdtempSync(path.join(os.tmpdir(), "skill-router-audit-test-"));
const skills = path.join(fixtureHome, ".claude/skills");
const vault = path.join(fixtureHome, ".claude/skill-vault");

// long enough that 8-word shingling produces a real set, not the 1-shingle fallback
const SHARED_BODY = Array.from(
  { length: 12 },
  (_, i) => `Step ${i} rotate the archived log files and verify checksums before pruning old segments.`,
).join("\n");

function skill(dir, name, description, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`,
  );
}

// near-duplicates: distinct names (so they survive dedupe) with the same body
skill(path.join(skills, "logs-one"), "logs-one", "Rotate and prune log files.", SHARED_BODY);
skill(path.join(skills, "logs-two"), "logs-two", "Rotate and prune log files.", SHARED_BODY);
// shadowed: same frontmatter name in active and vault; active wins
skill(path.join(skills, "shadow-me"), "shadow-me", "Active copy.", "Active body with plenty of distinct words in it.");
skill(path.join(vault, "shadow-me"), "shadow-me", "Vault copy.", "Vault body with plenty of distinct words in it.");
// malformed: no frontmatter at all
mkdirSync(path.join(skills, "broken-fm"), { recursive: true });
writeFileSync(path.join(skills, "broken-fm", "SKILL.md"), "# no frontmatter here\n\nSome unrelated prose.\n");
// dangling symlink
symlinkSync(path.join(fixtureHome, "nowhere"), path.join(skills, "gone"));
// symlink CYCLE: a directory symlink pointing back at its own parent
symlinkSync(skills, path.join(skills, "loop"));

const run = spawnSync(process.execPath, [path.join(here, "audit.mjs")], {
  env: { ...process.env, HOME: fixtureHome },
  encoding: "utf8",
  timeout: 30_000,
});

try {
  assert.equal(run.signal, null, `audit.mjs did not terminate (${run.signal}) — symlink cycle guard regressed`);
  const out = run.stdout ?? "";
  assert.match(out, /broken-fm\/SKILL\.md — no frontmatter/, "malformed SKILL.md should be reported");
  assert.match(out, /DANGLING SYMLINKS\n\s+\S*skills\/gone/, "dangling symlink should be reported");
  assert.match(out, /shadow-me: .*skills\/shadow-me\/SKILL\.md \(active\) shadows .*skill-vault/, "vault copy should be shadowed by active");
  assert.match(out, /DUPLICATE \d+%: logs-(one|two) <-> logs-(one|two)/, "identical bodies should trip the near-duplicate detector");
  assert.equal(run.status, 1, "audit should exit non-zero when it finds issues");
  console.log("audit tests passed");
} catch (err) {
  console.error("FAIL:", err.message);
  console.error("--- audit output ---\n" + (run.stdout ?? "") + (run.stderr ?? ""));
  process.exitCode = 1;
} finally {
  rmSync(fixtureHome, { recursive: true, force: true });
}
