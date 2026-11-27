#!/usr/bin/env node
// Tests for pack.mjs and vault.mjs (doctor/trim/graduate) across harnesses cleanly in temp HOME.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { packSkills } from "./pack.mjs";
import { graduateSkill, runDoctor, trimDryRun } from "./vault.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "skill-router-pack-test-"));

try {
  const core = path.join(tmp, ".agents/skills");
  const vault = path.join(tmp, ".skill-vault");
  const repo = path.join(tmp, "work-repo");
  mkdirSync(core, { recursive: true });
  mkdirSync(vault, { recursive: true });
  mkdirSync(repo, { recursive: true });
  symlinkSync("../.agents/skills", path.join(tmp, ".claude/skills") ? (() => { mkdirSync(path.join(tmp, ".claude"), { recursive: true }); return path.join(tmp, ".claude/skills"); })() : "");

  // Core skill + vaulted skill
  const rev = path.join(core, "reverie");
  mkdirSync(rev, { recursive: true });
  writeFileSync(path.join(rev, "SKILL.md"), "---\nname: reverie\ndescription: Save durable knowledge to Reverie.\n---\n## Workflow\n\nVerify before saving.\n");

  const cf = path.join(vault, "cloudflare-d1");
  mkdirSync(cf, { recursive: true });
  writeFileSync(
    path.join(cf, "SKILL.md"),
    "---\nname: cloudflare-d1\ndescription: Use when editing Cloudflare Workers and D1 SQLite migrations.\ntags: [cloudflare, d1, workers]\nroles: [code]\n---\n## Workflow\n\nNever bypass parameterized queries; verify with vitest.\n",
  );

  // Managed Claude sync bucket (synced/.bucket-*) should not fail doctor; bare .trash should.
  const bucketDir = path.join(core, "synced");
  mkdirSync(bucketDir, { recursive: true });
  writeFileSync(path.join(bucketDir, ".bucket-test"), "");
  const doc = await runDoctor(tmp);
  assert.equal(doc.alwaysLoadedSkills, 1);
  assert.equal(doc.totalIndexed, 2);
  assert.equal(doc.claudeSkillsState, "symlink");
  assert.equal(doc.issues.length, 0, `unexpected doctor issues: ${doc.issues.join(", ")}`);
  const trashDir = path.join(core, ".trash");
  mkdirSync(trashDir, { recursive: true });
  const docWithTrash = await runDoctor(tmp);
  assert.equal(docWithTrash.ok, false);
  rmSync(trashDir, { recursive: true, force: true });

  // Materialize pi ephemeral pack
  const piPackDir = path.join(tmp, "packs/u1-pi");
  const piManifest = await packSkills({
    home: tmp,
    cwd: repo,
    harness: "pi",
    kind: "code",
    task: "Add Cloudflare D1 SQLite migration cleanly",
    outDir: piPackDir,
    runSecurity: false,
  });
  assert.equal(piManifest.decision, "route");
  assert.equal(piManifest.attached[0]?.id, "cloudflare-d1");
  assert.equal(piManifest.spawnArgs[0], "--no-skills");
  assert.equal(piManifest.spawnArgs[1], "--no-session");
  assert.equal(piManifest.spawnArgs[2], "--skill");
  assert.ok(existsSync(path.join(piPackDir, "manifest.json")));
  assert.ok(existsSync(path.join(piPackDir, "routed-skills.md")));
  assert.equal(lstatSync(path.join(piPackDir, "skills/cloudflare-d1")).isSymbolicLink(), true);

  // Materialize claude ephemeral plugin pack
  const claudePackDir = path.join(tmp, "packs/u2-claude");
  const claudeManifest = await packSkills({
    home: tmp,
    cwd: repo,
    harness: "claude",
    task: "Add Cloudflare D1 migration",
    outDir: claudePackDir,
    runSecurity: false,
  });
  assert.equal(claudeManifest.spawnArgs[0], "--plugin-dir");
  assert.ok(existsSync(path.join(claudeManifest.claudePluginRoot, ".claude-plugin/plugin.json")));
  const pjson = JSON.parse(readFileSync(path.join(claudeManifest.claudePluginRoot, ".claude-plugin/plugin.json"), "utf8"));
  assert.ok(pjson.name);

  // Materialize omp ephemeral pack
  const ompManifest = await packSkills({
    home: tmp,
    cwd: repo,
    harness: "omp",
    task: "Add Cloudflare D1 migration",
    outDir: path.join(tmp, "packs/u3-omp"),
    runSecurity: false,
  });
  assert.equal(ompManifest.spawnArgs[0], "--no-skills");
  assert.match(ompManifest.spawnArgs[2], /^--append-system-prompt=/);

  // Usage telemetry & trimDryRun reflect pack event
  const trim = await trimDryRun(tmp);
  assert.ok(trim.totalUsageEvents >= 3);
  assert.equal(trim.demotionCandidates[0]?.id, "reverie");

  // Unsafe overwrite & missing pin safeguards in packSkills
  const unrelatedDir = path.join(tmp, "unrelated-workspace");
  mkdirSync(unrelatedDir, { recursive: true });
  writeFileSync(path.join(unrelatedDir, "important.txt"), "keep me");
  let blocked = false;
  try {
    await packSkills({ home: tmp, cwd: repo, harness: "pi", task: "Cloudflare D1", outDir: unrelatedDir, runSecurity: false });
  } catch (err) {
    blocked = /Refusing to overwrite non-empty directory/.test(err.message);
  }
  assert.equal(blocked, true, "must refuse wiping non-pack directory");
  assert.equal(existsSync(path.join(unrelatedDir, "important.txt")), true);

  const partialPin = await packSkills({
    home: tmp,
    cwd: repo,
    harness: "pi",
    task: "Cloudflare D1",
    explicitSkills: ["cloudflare-d1", "missing-skill"],
    outDir: path.join(tmp, "packs/u4-pin-gap"),
    runSecurity: false,
  });
  assert.equal(partialPin.decision, "gap");
  assert.equal(partialPin.gap, true);
  assert.deepEqual(partialPin.missingPins, ["missing-skill"]);

  // Graduate vetted synthesized skill without committing unrelated staged files
  const vaultRepo = path.join(tmp, "repos/skill-vault");
  mkdirSync(path.join(vaultRepo, "skills"), { recursive: true });
  execFileSync("git", ["-C", vaultRepo, "init", "-q"]);
  execFileSync("git", ["-C", vaultRepo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", vaultRepo, "config", "user.email", "test@example.com"]);
  writeFileSync(path.join(vaultRepo, "README.md"), "# Vault\n");
  execFileSync("git", ["-C", vaultRepo, "add", "README.md"]);
  execFileSync("git", ["-C", vaultRepo, "commit", "-q", "-m", "init"]);
  writeFileSync(path.join(vaultRepo, "unrelated.txt"), "do not commit me\n");
  execFileSync("git", ["-C", vaultRepo, "add", "unrelated.txt"]);
  const synthDir = path.join(tmp, "synth/custom-vitest");
  mkdirSync(synthDir, { recursive: true });
  writeFileSync(
    path.join(synthDir, "SKILL.md"),
    "---\nname: custom-vitest\ndescription: Use when configuring vitest exclusions for isolated dagr worktrees.\n---\n## Workflow\n\nNever scan `.dagr/**`; run `npx vitest run` to verify.\n",
  );
  const grad = await graduateSkill(synthDir, { home: tmp, commit: true, push: false });
  assert.equal(grad.ok, true, `graduate failed: ${grad.error}`);
  assert.ok(existsSync(path.join(vaultRepo, "skills/custom-vitest/SKILL.md")));
  const stagedAfter = execFileSync("git", ["-C", vaultRepo, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim();
  assert.equal(stagedAfter, "unrelated.txt", "graduate must not commit unrelated staged files");

  console.log("pack tests passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
