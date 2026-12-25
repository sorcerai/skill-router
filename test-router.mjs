#!/usr/bin/env node
// Unit tests for router.mjs: BM25 metadata + full-body disambiguation,
// calibrated confidence floor (gap detection), negation suppression, role affinity,
// plus Bellwether outcome telemetry (usage.mjs) blended as a lift-per-token prior.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildIndex, getIndex, parseFrontmatter } from "./lib.mjs";
import { routeTask } from "./router.mjs";
import { outcomesLogPath, recentFailureSignals, recordOutcome, summarizeOutcomes } from "./usage.mjs";

test("CRLF headers retain quoted scalars, folded descriptions and lists", () => {
  const raw = ["---", "name: 'sqlite-tools'", "version: 1.2", "description: >-",
    "  Use when", "  migrating databases.", "roles: [code]", "author: Ada", "---", "Body"].join("\r\n");
  assert.deepEqual(parseFrontmatter(raw), {
    name: "sqlite-tools", version: "1.2", description: "Use when migrating databases.", roles: ["code"], author: "Ada",
  });
});

test("pins beyond the route count limit are missing even when indexed", () => {
  const items = ["first", "second"].map((id) => ({ id, name: id }));
  const result = routeTask("first", items, { explicitSkills: ["First", "SECOND", "unknown"], maxSkills: 1 });
  assert.deepEqual(result.selected.map((item) => item.id), ["first"]);
  assert.deepEqual(result.missingPins, ["second", "unknown"]);
  assert.equal(result.gap, true);
  assert.equal(result.decision, "gap");
});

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
  for (const helpFlag of ["--help", "-h"]) {
    const out = execFileSync(process.execPath, [path.resolve("bin/skill-router.mjs"), "trim", helpFlag], {
      encoding: "utf8",
    });
    assert.ok(out.includes("Usage:"), `trim ${helpFlag} should print usage`);
  }

  // --- Bellwether outcome telemetry (usage.mjs) -------------------------------------------
  const near = (actual, expected, msg) => assert.ok(Math.abs(actual - expected) < 1e-9, `${msg}: expected ${expected}, got ${actual}`);

  await test("outcomesLogPath resolves to <home>/.local/state/skill-router/outcomes.jsonl", () => {
    assert.equal(outcomesLogPath("/h"), path.join("/h", ".local", "state", "skill-router", "outcomes.jsonl"));
  });

  await test("recordOutcome appends { ts, ...entry } rows and fails open on I/O errors", async () => {
    const home = path.join(tmp, "home-record");
    assert.equal(await recordOutcome({ unitId: "u1", runId: "r1", passed: true, tokensUsed: 10 }, home), true);
    assert.equal(await recordOutcome({ unitId: "u1", runId: "r2", passed: false, tokensUsed: 20 }, home), true);
    const rows = readFileSync(outcomesLogPath(home), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => Object.keys(r)), [["ts", "unitId", "runId", "passed", "tokensUsed"], ["ts", "unitId", "runId", "passed", "tokensUsed"]]);
    assert.ok(rows[0].ts.endsWith("Z") && !Number.isNaN(Date.parse(rows[0].ts)), "ts must be ISO-8601 UTC");
    assert.deepEqual(rows.map((r) => r.passed), [true, false]);
    // A home that is a regular file makes mkdir fail; telemetry must swallow it and report failure.
    const notDir = path.join(tmp, "not-a-dir");
    writeFileSync(notDir, "x");
    assert.equal(await recordOutcome({ passed: true }, notDir), false);
  });

  await test("summarizeOutcomes applies Laplace smoothing, lift, and lift-per-kilotoken", async () => {
    const home = path.join(tmp, "home-summary");
    let n = 0;
    const run = (attachedIds, synthesizedIds, passed, tokensUsed, reworkRounds = 0) =>
      recordOutcome({ unitId: "u", runId: `r${++n}`, attachedIds, synthesizedIds, passed, tokensUsed, reworkRounds }, home);
    await run(["a", "b"], [], true, 1000);
    await run(["a"], ["synth-x"], true, 3000, 1);
    await run(["b"], [], false, 8000, 2);
    await run(["c"], ["c"], false, 1000); // same id in both lists counts once per run
    await run(["d"], [], true, 100); // tiny token count hits the 0.25k floor
    await run(["e"], [], false, 5000);
    appendFileSync(outcomesLogPath(home), "not json\n"); // malformed lines are skipped
    const s = await summarizeOutcomes(home);
    assert.equal(s.totalRuns, 6);
    near(s.baselinePassRate, 0.5, "baseline"); // (3 passes + 1) / (6 runs + 2)
    const a = s.bySkill.get("a");
    assert.deepEqual([a.uses, a.passes, a.fails, a.reworkTotal, a.avgTokens], [2, 2, 0, 1, 2000]);
    near(a.passRate, 0.75, "a.passRate (Laplace (2+1)/(2+2): a perfect record is never 1.0)");
    near(a.lift, 0.25, "a.lift");
    near(a.liftPerKTok, 0.125, "a.liftPerKTok");
    const c = s.bySkill.get("c");
    assert.deepEqual([c.uses, c.passes, c.fails], [1, 0, 1]);
    near(c.passRate, 1 / 3, "c.passRate (Laplace (0+1)/(1+2): an all-fail record is never 0)");
    near(c.lift, -1 / 6, "c.lift");
    near(c.liftPerKTok, -1 / 6, "c.liftPerKTok");
    near(s.bySkill.get("d").liftPerKTok, (1 / 6) / 0.25, "d.liftPerKTok floors avgTokens/1000 at 0.25");
    near(s.bySkill.get("e").liftPerKTok, (-1 / 6) / 5, "e.liftPerKTok");
    near(s.bySkill.get("synth-x").liftPerKTok, (1 / 6) / 3, "synthesized skills count as uses");
  });

  await test("run/unit repeats do not manufacture extra skill credit, and recoveries stay visible", async () => {
    const home = path.join(tmp, "repeated-outcomes");
    for (const [unitId, passed, id] of [["a", false, "alpha"], ["a", false, "alpha"], ["a", true, "beta"],
      ["b", true, "beta"], ["b", false, "alpha"], ["c", true, "gamma"]]) {
      await recordOutcome({ runId: "r1", unitId, passed, attachedIds: [id] }, home);
    }
    const stats = await summarizeOutcomes(home);
    assert.deepEqual([stats.totalRuns, stats.loggedRows, stats.repeatedRows, stats.mixedUnits, stats.recoveredUnits], [3, 6, 3, 2, 1]);
    assert.deepEqual([stats.bySkill.get("alpha").uses, stats.bySkill.get("alpha").passes], [1, 0]);
    assert.deepEqual([stats.bySkill.get("beta").uses, stats.bySkill.get("beta").passes], [1, 1]);
    near(stats.baselinePassRate, 3 / 5, "first observation for each unit");
    assert.deepEqual([stats.firstPasses, stats.everPassed], [2, 3]);
    assert.equal((await recentFailureSignals(home)).totalFailures, 2, "same failure on one unit counts once");
    await recordOutcome({ runId: "r1", unitId: "a", passed: false, failureCode: "new-code" }, home);
    assert.equal((await recentFailureSignals(home)).totalFailures, 3, "preserve a different failure on the same unit");
  });

  await test("summarizeOutcomes degrades cleanly with no log, id-less runs, or malformed fields", async () => {
    const empty = await summarizeOutcomes(path.join(tmp, "no-such-home"));
    assert.deepEqual([empty.totalRuns, empty.baselinePassRate, empty.bySkill.size], [0, 0.5, 0]);
    const home = path.join(tmp, "home-idless");
    await recordOutcome({ unitId: "u", runId: "r", passed: false, tokensUsed: 5, attachedIds: "not-an-array" }, home);
    const s = await summarizeOutcomes(home);
    assert.deepEqual([s.totalRuns, s.bySkill.size], [1, 0]);
    near(s.baselinePassRate, 1 / 3, "baseline still counts id-less runs");
  });

  // --- Bellwether outcome prior in routeTask ----------------------------------------------
  // Lexically identical twins tie on confidence; padding docs raise BM25 IDF above the 0.35 floor.
  const twin = (id) => ({
    id,
    name: id,
    description: "Apply schema migrations safely",
    bodyForScoring: "Run migrate with idempotent DDL checks",
    bodyTokens: 400,
    descriptionTokens: 20,
    source: "vault",
    roles: [],
    harnesses: [],
  });
  const twins = [
    twin("alpha-migrations"),
    twin("beta-migrations"),
    ...Array.from({ length: 20 }, (_, i) => ({ ...twin(`pad-${i}`), description: "nothing relevant", bodyForScoring: "nothing relevant" })),
  ];
  const stat = (uses, liftPerKTok) => ({ uses, liftPerKTok });
  const order = (res) => res.selected.map((s) => s.id);
  const delta = (res, id) => res.selected.find((s) => s.id === id).breakdown.outcome;

  await test("routeTask without outcomeStats is unchanged, deterministic, and reports outcome=0", () => {
    const base = routeTask("schema migrations", twins);
    assert.equal(base.selected[0].confidence, base.selected[1].confidence, "twins must tie lexically");
    assert.deepEqual(order(base), ["alpha-migrations", "beta-migrations"], "ties keep stable corpus order");
    assert.deepEqual(base.selected.map((s) => s.breakdown.outcome), [0, 0]);
    assert.equal(JSON.stringify(routeTask("schema migrations", twins)), JSON.stringify(base));
  });

  await test("routeTask boosts a high-lift skill; outcomeStats takes a Map or a summarizeOutcomes() object, outcomesMap is an alias", () => {
    const stats = new Map([["beta-migrations", stat(5, 0.5)]]);
    const boosted = routeTask("schema migrations", twins, { outcomeStats: stats });
    assert.deepEqual(order(boosted), ["beta-migrations", "alpha-migrations"]);
    near(delta(boosted, "beta-migrations"), 0.1, "boost = 0.5 lift/ktok x 4 points x min(1, 5/5) x 0.05");
    near(delta(boosted, "alpha-migrations"), 0, "skills without data are untouched");
    near(boosted.selected[0].confidence, boosted.selected[1].confidence, "confidence stays the calibrated lexical score");
    assert.deepEqual(order(routeTask("schema migrations", twins, { outcomeStats: { bySkill: stats } })), order(boosted));
    assert.deepEqual(order(routeTask("schema migrations", twins, { outcomesMap: stats })), order(boosted));
    assert.deepEqual(order(routeTask("schema migrations", twins, { outcomeStats: new Map() })), ["alpha-migrations", "beta-migrations"]);
  });

  await test("routeTask dampens a low-lift skill below an untouched twin", () => {
    const dampened = routeTask("schema migrations", twins, { outcomeStats: new Map([["alpha-migrations", stat(5, -0.25)]]) });
    assert.deepEqual(order(dampened), ["beta-migrations", "alpha-migrations"]);
    near(delta(dampened, "alpha-migrations"), -0.05, "penalty");
  });

  await test("end-to-end: recorded outcomes rank the lean of two equal-lift skills first", async () => {
    const home = path.join(tmp, "home-e2e");
    let n = 0;
    const run = (attachedIds, passed, tokensUsed) =>
      recordOutcome({ unitId: "u", runId: `r${++n}`, attachedIds, passed, tokensUsed }, home);
    for (let i = 0; i < 3; i++) await run(["alpha-migrations"], true, 8000); // bloated
    for (let i = 0; i < 3; i++) await run(["beta-migrations"], true, 1000); // lean
    for (let i = 0; i < 6; i++) await run(["other"], false, 1000); // baseline failures
    const stats = await summarizeOutcomes(home);
    near(stats.bySkill.get("alpha-migrations").lift, stats.bySkill.get("beta-migrations").lift, "equal lift");
    const res = routeTask("schema migrations", twins, { outcomeStats: stats });
    assert.deepEqual(order(res), ["beta-migrations", "alpha-migrations"]);
    near(delta(res, "alpha-migrations"), 0.0045, "bloated: 0.3 lift / 8k tok, x4 points, x0.6 confidence (3 uses), x0.05");
    near(delta(res, "beta-migrations"), 0.036, "lean: 0.3 lift / 1k tok");
  });

  await test("routeTask scales the prior by sample confidence min(1, uses/5) and clamps it to [-3, +4] points", () => {
    const d = (uses, liftPerKTok) =>
      delta(routeTask("schema migrations", twins, { outcomeStats: new Map([["beta-migrations", stat(uses, liftPerKTok)]]) }), "beta-migrations");
    near(d(1, 0.5), 0.02, "uses=1 -> confidence 0.2");
    near(d(3, 0.5), 0.06, "uses=3 -> confidence 0.6");
    near(d(5, 0.5), 0.1, "uses=5 -> confidence 1");
    near(d(50, 0.5), 0.1, "confidence capped at 1");
    near(d(5, 10), 0.2, "+4 points max");
    near(d(5, -10), -0.15, "-3 points floor");
    near(d(0, 10), 0, "uses=0 is ignored (no starvation of new skills)");
  });

  await test("routeTask never lets the outcome prior override pinned skills", () => {
    const stats = new Map([
      ["alpha-migrations", stat(5, -10)],
      ["beta-migrations", stat(5, 10)],
    ]);
    const pinned = routeTask("schema migrations", twins, { explicitSkills: ["alpha-migrations"], outcomeStats: stats });
    assert.deepEqual(order(pinned), ["alpha-migrations", "beta-migrations"], "pinned stays on top");
    assert.equal(delta(pinned, "alpha-migrations"), 0, "pinned skills carry no penalty");
    near(delta(pinned, "beta-migrations"), 0.2, "unpinned skill is still boosted but stays below the pin");
    const bothPinned = routeTask("quantum toaster", twins, { explicitSkills: ["beta-migrations", "alpha-migrations"], outcomeStats: stats });
    assert.deepEqual(order(bothPinned), ["alpha-migrations", "beta-migrations"], "pinned order follows confidence + stable order, not outcomes");
    assert.equal(bothPinned.selected[0].breakdown.outcome, 0);
  });

  await test("routeTask gates on lexical confidence: outcomes neither rescue a sub-floor skill nor push a skill into gap", () => {
    const floor = routeTask("schema migrations", twins).selected[0].confidence;
    const rescued = routeTask("schema migrations", twins, { minConfidence: floor + 0.05, outcomeStats: new Map([["beta-migrations", stat(5, 10)]]) });
    assert.deepEqual([rescued.decision, rescued.selected.length], ["gap", 0]);
    const kept = routeTask("schema migrations", twins, {
      minConfidence: floor - 0.05,
      outcomeStats: new Map([
        ["alpha-migrations", stat(5, -10)],
        ["beta-migrations", stat(5, -10)],
      ]),
    });
    assert.deepEqual([kept.decision, kept.selected.length], ["route", 2]);
  });

  await test("skill-router outcome records a run from flags or --payload, validates input, and is listed in help", () => {
    const home = path.join(tmp, "home-cli");
    const bin = path.resolve("bin/skill-router.mjs");
    const env = { ...process.env, HOME: home };
    const out = JSON.parse(
      execFileSync(
        process.execPath,
        [
          bin, "outcome", "--unit", "u1", "--run", "r1", "--harness", "codex", "--model", "glm", "--difficulty", "hard",
          "--attached", "a,b", "--synthesized", "s", "--passed", "true", "--rework", "1", "--tokens", "1234",
          "--duration-ms", "5678", "--json",
        ],
        { encoding: "utf8", env },
      ),
    );
    assert.equal(out.ok, true);
    // Flags override --payload; omitted fields default (harness is not silently recorded as "pi").
    execFileSync(
      process.execPath,
      [bin, "outcome", "--payload", JSON.stringify({ passed: false, attachedIds: ["x"], unitId: "from-payload", failureCode: "timeout" }), "--unit", "u2"],
      { encoding: "utf8", env },
    );
    const [row, row2] = readFileSync(outcomesLogPath(home), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(row, {
      ts: row.ts, unitId: "u1", runId: "r1", harness: "codex", model: "glm", difficulty: "hard", attachedIds: ["a", "b"], synthesizedIds: ["s"],
      passed: true, reworkRounds: 1, tokensUsed: 1234, durationMs: 5678, failureCode: null,
    });
    assert.deepEqual(row2, {
      ts: row2.ts, unitId: "u2", runId: null, harness: null, model: null, difficulty: null, attachedIds: ["x"], synthesizedIds: [],
      passed: false, reworkRounds: 0, tokensUsed: 0, durationMs: 0, failureCode: "timeout",
    });
    const bad = (args) => spawnSync(process.execPath, [bin, "outcome", ...args], { encoding: "utf8", env }).status;
    assert.equal(bad(["--passed", "maybe"]), 2, "--passed must be true|false");
    assert.equal(bad(["--passed", "true", "--tokens=-1"]), 2, "--tokens must be a nonnegative integer");
    assert.equal(bad(["--passed", "true", "--rework", "1.5"]), 2, "--rework must be an integer");
    assert.equal(bad(["--payload", "{bad"]), 2, "--payload must be JSON");
    assert.ok(execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8" }).includes("skill-router outcome"));
  });

  console.log("router tests passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
