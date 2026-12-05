#!/usr/bin/env node
// Unit tests for router.mjs: BM25 metadata + full-body disambiguation,
// calibrated confidence floor (gap detection), negation suppression, and role affinity.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildIndex, getIndex } from "./lib.mjs";
import { routeTask } from "./router.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "skill-router-bm25-test-"));
function addSkill(root, name, fmExtra, body) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\n${fmExtra}\n---\n\n${body}\n`);
}

try {
  const vault = path.join(tmp, ".skill-vault");
  const core = path.join(tmp, ".agents/skills");

  addSkill(
    core,
    "d1-migrations",
    "description: Apply SQLite and Cloudflare D1 schema migrations safely.\nroles: [code]\ntags: [d1, sqlite, migrations]",
    "Run wrangler d1 migrations apply with idempotent DDL checks.",
  );
  addSkill(
    vault,
    "rails-migrations",
    "description: Manage PostgreSQL schema migrations in Ruby on Rails.\nroles: [code]\ntags: [rails, postgres, activerecord]",
    "Use rake db:migrate and ActiveRecord::Migration.",
  );
  addSkill(
    vault,
    "edge-deploy",
    "description: Generic deployment helper for web services.\ntags: [deploy]",
    "Includes cloudflare workers wrangler kv bindings and durable object SQLite storage configuration.",
  );
  addSkill(
    vault,
    "code-review-rigor",
    "description: Perform adversarial code review across diffs.\nroles: [review]\ntags: [review, security]",
    "Rate findings by frequency x impact and inspect explicit state machines.",
  );

  // Outside-root symlink must be excluded by root confinement.
  const outside = path.join(tmp, "outside-secret");
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, "SKILL.md"), "---\nname: evil-escape\ndescription: Secret leak.\n---\nShould not load.\n");
  symlinkSync(outside, path.join(core, "evil-escape"));

  // .trash and synced must be excluded everywhere.
  addSkill(path.join(core, ".trash"), "trash-skill", "description: Deleted trash skill.", "Body text.");
  addSkill(path.join(tmp, ".claude/skills/synced"), "synced-skill", "description: Synced leftover.", "Body text.");

  const counts = await buildIndex({ home: tmp });
  const index = getIndex();
  assert.equal(index.has("evil-escape"), false, "outside-root symlink must be blocked");
  assert.equal(index.has("trash-skill"), false, ".trash must be excluded");
  assert.equal(index.has("synced-skill"), false, "synced must be excluded");
  assert.equal(counts.core, 1, "core count excludes evil-escape and .trash");

  // Exact + metadata domain routing with negation penalty against rails.
  const d1 = routeTask("cloudflare d1 sqlite migrations not rails", index.values(), { kind: "code" });
  assert.equal(d1.decision, "route");
  assert.equal(d1.selected[0]?.id, "d1-migrations", `expected d1-migrations, got ${d1.selected[0]?.id}`);
  const railsCand = d1.candidates.find((c) => c.id === "rails-migrations");
  assert.ok(!railsCand || railsCand.confidence < d1.selected[0].confidence, "negated framework must lose");

  // Full-body retrieval: "durable object bindings" is only inside edge-deploy's body.
  const bodyHit = routeTask("wrangler durable object bindings", index.values());
  assert.equal(bodyHit.selected[0]?.id, "edge-deploy", `expected body match edge-deploy, got ${bodyHit.selected[0]?.id}`);

  // Gibberish / unrelated task must hit calibrated precision floor (`gap: true`).
  const gapRes = routeTask("xyzzy frobnicate quantum toaster pastries", index.values());
  assert.equal(gapRes.decision, "gap");
  assert.equal(gapRes.gap, true);
  assert.equal(gapRes.selected.length, 0);

  // Explicit pin missing -> triggers gap even if other skills match.
  const pinGap = routeTask("cloudflare d1", index.values(), { explicitSkills: ["nonexistent-skill"] });
  assert.equal(pinGap.decision, "gap");
  assert.deepEqual(pinGap.missingPins, ["nonexistent-skill"]);

  // Single incidental keyword inside 4-term query must not pass precision floor even with role/project boosts; maxTokens caps unpinned size.
  const scattered = {
    id: "rare",
    name: "rare",
    description: "rare",
    bodyForScoring: "rare",
    bodyTokens: 10000,
    descriptionTokens: 1,
    source: "project",
    roles: ["code"],
    harnesses: ["pi"],
  };
  const padded = Array.from({ length: 100 }, (_, i) => ({
    ...scattered,
    id: `pad-${i}`,
    name: `pad-${i}`,
    description: "nothing relevant",
    bodyForScoring: "nothing relevant",
    bodyTokens: 20,
    source: "vault",
    roles: [],
    harnesses: [],
  }));
  const noiseRes = routeTask("rare unrelated other words", [scattered, ...padded], { kind: "code", harness: "pi", maxTokens: 500 });
  assert.equal(noiseRes.decision, "gap");
  assert.equal(noiseRes.selected.length, 0);

  // Excluded target via symlink must not leak into index
  const leakSym = path.join(tmp, ".agents/skills/sneaky-trash-link");
  symlinkSync(path.join(core, ".trash/trash-skill"), leakSym);
  await buildIndex({ home: tmp });
  assert.equal(getIndex().has("trash-skill"), false, "symlink into .trash must stay excluded");

  // Subcommand --help and -h must print usage and exit 0 instead of throwing parseArgs error
  const { execFileSync } = await import("node:child_process");
  for (const helpFlag of ["--help", "-h"]) {
    const out = execFileSync(process.execPath, [path.resolve("bin/skill-router.mjs"), "trim", helpFlag], {
      encoding: "utf8",
    });
    assert.ok(out.includes("Usage:"), `trim ${helpFlag} should print usage`);
  }

  console.log("router tests passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
