#!/usr/bin/env node
// Unified CLI for SkillRouter v2: route, context, pack, validate, synthesize, evolve, graduate, audit, audit-docs, doctor, trim, sync, outcome, mcp.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { matchConditionalContext } from "../conditional.mjs";
import { buildIndex, getIndex } from "../lib.mjs";
import { packSkills } from "../pack.mjs";
import { auditDocs } from "../reachability.mjs";
import { routeTask } from "../router.mjs";
import { SYNTH_BACKEND_CHOICES, evolveSkill, synthesizeSkill } from "../synthesize.mjs";
import { validateSkillDir } from "../validate.mjs";
import { graduateSkill, runDoctor, syncVault, trimDryRun } from "../vault.mjs";
import { outcomesLogPath, recordOutcome, summarizeOutcomes } from "../usage.mjs";

const USAGE = `skill-router v0.2.0 — modular skill routing and ephemeral pane packing

Usage:
  skill-router route "<task>" [--kind K] [--harness H] [--cwd DIR] [--k N] [--min-confidence F] [--json]
  skill-router context [--cwd DIR] [--files a,b] [--task "..."] [--max-bytes N] [--json]
  skill-router pack "<task>" --harness H --out DIR [--kind K] [--cwd DIR] [--skills a,b] [--max-skills N] [--max-tokens N] [--context-window N] [--quota-tier tight|normal|abundant] [--difficulty trivial|easy|moderate|hard|very_hard] [--stack-profile TEXT] [--use-outcomes] [--allow-remote] [--allow-synthesize] [--no-security] [--synth-backend auto|claude-sdk|codex|pi] [--json]
  skill-router validate <skill-dir> [--tool-inventory a,b] [--security] [--strict-security] [--allow-missing-scanner] [--json]
  skill-router synthesize "<task>" --out DIR [--slug NAME] [--kind K] [--cwd DIR] [--backend auto|claude-sdk|codex|pi] [--no-security] [--allow-missing-scanner] [--json]
  skill-router evolve "<task>" --out DIR [--lessons-json JSON | --lessons-file PATH] [--slug NAME] [--backend auto|claude-sdk|codex|pi] [--max-tokens N] [--home DIR] [--allow-missing-scanner] [--json]
  skill-router graduate <skill-dir> [--no-commit] [--push] [--allow-missing-scanner] [--json]
  skill-router audit-docs [dir] [--entry FILE]... [--scope DIR]... [--exclude GLOB]... [--why FILE] [--today YYYY-MM] [--receipts] [--json]
  skill-router doctor [--json]
  skill-router trim [--json]
  skill-router sync [--push] [--json]
  skill-router outcome --passed true|false [--unit ID] [--run ID] [--harness H] [--model M] [--difficulty D] [--attached a,b] [--synthesized a,b] [--rework N] [--tokens N] [--duration-ms N] [--failure-code CODE] [--payload JSON] [--json]
  skill-router audit
  skill-router mcp
`;

function emit(data, jsonMode, humanLines) {
  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(humanLines.join("\n"));
  }
}

function usageError(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

// Absent -> undefined (so callers' defaults and legacy behavior are untouched); present-but-bad -> exit 2.
// Blank input is rejected instead of coerced (Number("") === 0).
function parseChoice(raw, choices, flag) {
  if (raw === undefined) return undefined;
  if (!choices.includes(raw)) usageError(`${flag} must be one of ${choices.join("|")}`);
  return raw;
}

function parsePositiveInt(raw, flag) {
  if (raw === undefined) return undefined;
  const n = raw.trim() ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n <= 0) usageError(`${flag} must be a positive integer`);
  return n;
}

// --lessons-json must be a JSON array of strings; --lessons-file may also be one lesson per line.
function parseLessons(raw, { strictJson }) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (strictJson) usageError("--lessons-json must be a JSON array of strings");
    return raw.split("\n").map((l) => l.trim()).filter(Boolean);
  }
  if (!Array.isArray(parsed) || !parsed.every((l) => typeof l === "string")) usageError("lessons must be a JSON array of strings");
  return parsed;
}

async function runScript(relPath) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(here, "..", relPath);
  const child = spawn(process.execPath, [script], { stdio: "inherit" });
  const code = await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
  process.exit(code);
}

const rawArgs = process.argv.slice(2);
const cmd = rawArgs[0];
if (!cmd || cmd === "-h" || cmd === "--help") {
  console.log(USAGE);
  process.exit(0);
}

if (cmd === "audit") {
  await runScript("audit.mjs");
} else if (cmd === "mcp") {
  await runScript("server.mjs");
}

const { values, positionals } = parseArgs({
  args: rawArgs.slice(1),
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h", default: false },
    json: { type: "boolean", default: false },
    kind: { type: "string" },
    harness: cmd === "outcome" ? { type: "string" } : { type: "string", default: "pi" },
    cwd: { type: "string" },
    out: { type: "string" },
    skills: { type: "string" },
    slug: { type: "string" },
    k: { type: "string" },
    "max-skills": { type: "string" },
    "max-tokens": { type: "string" },
    "min-confidence": { type: "string" },
    "allow-remote": { type: "boolean", default: false },
    "allow-synthesize": { type: "boolean", default: false },
    "no-security": { type: "boolean", default: false },
    security: { type: "boolean", default: false },
    "strict-security": { type: "boolean", default: false },
    "allow-missing-scanner": { type: "boolean", default: false },
    "synth-backend": { type: "string", default: "auto" },
    backend: { type: "string", default: "auto" },
    "no-commit": { type: "boolean", default: false },
    push: { type: "boolean", default: false },
    entry: { type: "string", multiple: true },
    scope: { type: "string", multiple: true },
    exclude: { type: "string", multiple: true },
    why: { type: "string" },
    today: { type: "string" },
    receipts: { type: "boolean", default: false },
    // Scoped to `context` only so legacy commands keep rejecting unknown flags.
    ...(cmd === "context" ? { files: { type: "string" }, task: { type: "string" }, "max-bytes": { type: "string" } } : {}),
    ...(cmd === "validate" ? { "tool-inventory": { type: "string" } } : {}),
    // Scoped like `context` above so other commands keep rejecting these flags.
    ...(cmd === "pack"
      ? {
          "context-window": { type: "string" },
          "quota-tier": { type: "string" },
          "stack-profile": { type: "string" },
          "use-outcomes": { type: "boolean", default: false },
        }
      : {}),
    ...(cmd === "pack" || cmd === "outcome" ? { difficulty: { type: "string" } } : {}),
    ...(cmd === "evolve"
      ? { "lessons-json": { type: "string" }, "lessons-file": { type: "string" }, home: { type: "string" } }
      : {}),
    ...(cmd === "outcome"
      ? {
          unit: { type: "string" },
          run: { type: "string" },
          model: { type: "string" },
          attached: { type: "string" },
          synthesized: { type: "string" },
          passed: { type: "string" },
          rework: { type: "string" },
          tokens: { type: "string" },
          "duration-ms": { type: "string" },
          "failure-code": { type: "string" },
          payload: { type: "string" },
        }
      : {}),
  },
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

if (cmd === "route") {
  const query = positionals.join(" ").trim();
  if (!query) {
    console.error("error: route requires a task description");
    process.exit(2);
  }
  await buildIndex({ cwd: values.cwd ? path.resolve(values.cwd) : null });
  const res = routeTask(query, getIndex().values(), {
    kind: values.kind || null,
    harness: values.harness || null,
    explicitSkills: values.skills ? values.skills.split(",").map((s) => s.trim()).filter(Boolean) : [],
    maxSkills: values.k ? Number(values.k) : 4,
    minConfidence: values["min-confidence"] ? Number(values["min-confidence"]) : 0.35,
  });
  emit(res, values.json, [
    `decision=${res.decision} confidence=${res.confidence} gap=${res.gap} est_tokens=${res.estimatedTokens}`,
    ...res.selected.map((s) => `  - ${s.id} (${s.confidence}, ${s.source}) :: ${s.path}`),
  ]);
} else if (cmd === "pack") {
  const task = positionals.join(" ").trim();
  if (!task || !values.out) {
    console.error("error: pack requires `<task>` and `--out DIR`");
    process.exit(2);
  }
  const explicitSkills = values.skills
    ? values.skills.split(",").map((s) => s.trim()).filter((s) => s && s !== "auto")
    : [];
  const quotaTier = parseChoice(values["quota-tier"], ["tight", "normal", "abundant"], "--quota-tier");
  const difficulty = parseChoice(values.difficulty, ["trivial", "easy", "moderate", "hard", "very_hard"], "--difficulty");
  const contextWindowTokens = parsePositiveInt(values["context-window"], "--context-window");
  const outcomeStats = values["use-outcomes"] ? await summarizeOutcomes() : undefined;
  const manifest = await packSkills({
    task,
    harness: values.harness,
    kind: values.kind || null,
    cwd: values.cwd ? path.resolve(values.cwd) : null,
    outDir: values.out,
    explicitSkills,
    maxSkills: values["max-skills"] ? Number(values["max-skills"]) : 4,
    maxTokens: parsePositiveInt(values["max-tokens"], "--max-tokens") ?? 8000,
    minConfidence: values["min-confidence"] ? Number(values["min-confidence"]) : 0.35,
    allowRemote: values["allow-remote"],
    allowSynthesize: values["allow-synthesize"],
    runSecurity: !values["no-security"],
    synthBackend: values["synth-backend"],
    quotaTier,
    difficulty,
    contextWindowTokens,
    stackProfile: values["stack-profile"],
    outcomeStats,
  });
  emit(manifest, values.json, [
    `packDir=${manifest.packDir} decision=${manifest.decision} confidence=${manifest.confidence}`,
    `attached=${manifest.attached.map((a) => a.id).join(",") || "none"}`,
    `spawnArgs=${JSON.stringify(manifest.spawnArgs)}`,
    ...(manifest.warnings || []).map((w) => `warn: ${w}`),
  ]);
} else if (cmd === "validate") {
  const dir = positionals[0];
  if (!dir) {
    console.error("error: validate requires `<skill-dir>`");
    process.exit(2);
  }
  const res = await validateSkillDir(dir, {
    toolInventory: values["tool-inventory"]?.split(",").map((s) => s.trim()).filter(Boolean),
    runSecurity: values.security || values["strict-security"],
    strictSecurity: Boolean(values["strict-security"] || (values.security && !values["allow-missing-scanner"])),
  });
  emit(res, values.json, [
    `${res.ok ? "PASS" : "FAIL"} ${res.name} (quality=${res.qualityScore}/100, desc=${res.descriptionTokens} tok)`,
    ...res.errors.map((e) => `  error: ${e}`),
    ...res.warnings.map((w) => `  warn: ${w}`),
  ]);
  if (!res.ok) process.exit(1);
} else if (cmd === "synthesize") {
  const task = positionals.join(" ").trim();
  const outDir = values.out || path.join(os.tmpdir(), `skill-synth-${Date.now()}`);
  if (!task) {
    console.error("error: synthesize requires `<task>`");
    process.exit(2);
  }
  const res = await synthesizeSkill({
    task,
    slug: values.slug || null,
    kind: values.kind || "code",
    cwd: values.cwd ? path.resolve(values.cwd) : null,
    outDir,
    backend: values.backend,
    runSecurity: !values["no-security"],
    strictSecurity: !values["allow-missing-scanner"],
  });
  emit(res, values.json, [
    res.ok ? `SYNTHESIZED ${res.slug} -> ${res.skillFile} (${res.backend})` : `FAILED: ${res.error}`,
  ]);
  if (!res.ok) process.exit(1);
} else if (cmd === "evolve") {
  const task = positionals.join(" ").trim();
  if (!task || !values.out) usageError("evolve requires `<task>` and `--out DIR`");
  if (values["lessons-json"] !== undefined && values["lessons-file"] !== undefined) {
    usageError("pass only one of --lessons-json / --lessons-file");
  }
  if (!SYNTH_BACKEND_CHOICES.includes(values.backend)) usageError(`--backend must be one of ${SYNTH_BACKEND_CHOICES.join("|")}`);
  const maxTokens = parsePositiveInt(values["max-tokens"], "--max-tokens");
  let failureLessons = [];
  if (values["lessons-json"] !== undefined) {
    failureLessons = parseLessons(values["lessons-json"], { strictJson: true });
  } else if (values["lessons-file"] !== undefined) {
    let raw;
    try {
      raw = readFileSync(values["lessons-file"], "utf8");
    } catch (err) {
      usageError(`cannot read --lessons-file: ${err.message}`);
    }
    failureLessons = parseLessons(raw, { strictJson: false });
  }
  const res = await evolveSkill({
    task,
    failureLessons,
    outDir: values.out,
    slug: values.slug || null,
    backend: values.backend,
    maxTokens,
    home: values.home ? path.resolve(values.home) : null,
    allowMissingScanner: values["allow-missing-scanner"],
    kind: values.kind || "code",
    cwd: values.cwd ? path.resolve(values.cwd) : null,
  });
  emit(
    res,
    values.json,
    res.ok
      ? [
          `EVOLVED ${res.slug} -> ${res.dir} (${res.tokens}/${res.candidateMeta.maxTokens} tok, ${res.candidateMeta.backend}, state=pending)`,
          ...res.validation.warnings.map((w) => `  warn: ${w}`),
        ]
      : [`REJECTED ${res.slug}: ${res.rejectedReason}`],
  );
  if (!res.ok) process.exit(1);
} else if (cmd === "graduate") {
  const dir = positionals[0];
  if (!dir) {
    console.error("error: graduate requires `<skill-dir>`");
    process.exit(2);
  }
  const res = await graduateSkill(dir, {
    commit: !values["no-commit"],
    push: values.push,
    strictSecurity: !values["allow-missing-scanner"],
  });
  emit(res, values.json, [res.ok ? `GRADUATED ${res.name} -> ${res.dest}` : `FAILED: ${res.error}`]);
  if (!res.ok) process.exit(1);
} else if (cmd === "audit-docs") {
  const targetDir = positionals[0] || ".";
  const res = auditDocs(targetDir, {
    entries: values.entry,
    scopes: values.scope,
    excludes: values.exclude,
    why: values.why,
    today: values.today,
    receipts: values.receipts,
  });
  const lines = [];
  if (values.why) {
    lines.push(res.ok ? res.chain : res.errors.join("\n"));
  } else {
    lines.push(
      `entries: ${res.entries.join(", ") || "none"} · scope: ${res.scopes.join(", ") || "none"} · ${res.reachableCount}/${res.scopedCount} reachable`,
    );
    for (const u of res.unreachable) lines.push(`  unreachable: ${u}`);
    for (const s of res.staleReviews) {
      lines.push(`  stale-review (${s.reviewMonth} <= ${s.currentMonth}): ${s.file}:${s.line}`);
    }
    if (res.receipts) {
      lines.push(`receipts: checked=${res.receipts.checkedFiles} issues=${res.receipts.issues.length}`);
      for (const issue of res.receipts.issues) {
        lines.push(`  receipt-issue: ${issue.file}:${issue.line} — ${issue.message}`);
      }
    }
    for (const err of res.errors) lines.push(`  error: ${err}`);
    lines.push(res.ok ? "CLEAN" : "ISSUES FOUND");
  }
  emit(res, values.json, lines);
  if (!res.ok) process.exit(1);
} else if (cmd === "doctor") {
  const res = await runDoctor();
  emit(res, values.json, [
    `${res.ok ? "HEALTHY" : "ISSUES FOUND"} · total=${res.totalIndexed} · alwaysLoaded=${res.alwaysLoadedSkills} (${res.alwaysLoadedTokens}/${res.targetTokens} target tok)`,
    `  claudeSkills=${res.claudeSkillsState}${res.claudeSkillsTarget ? ` -> ${res.claudeSkillsTarget}` : ""}`,
    `  vaultRepo=${res.vaultRepo} (exists=${res.vaultRepoExists}, clean=${res.vaultClean}) · backlinks=${res.backlinks.backlinksToAgents}`,
    `  skillspector=${res.skillspectorAvailable}`,
    ...res.issues.map((i) => `  issue: ${i}`),
  ]);
  if (!res.ok) process.exit(1);
} else if (cmd === "trim") {
  const res = await trimDryRun();
  emit(res, values.json, [
    `events=${res.totalUsageEvents} · coreSkills=${res.alwaysLoadedCount} (${res.alwaysLoadedTokens} tok)`,
    ...res.demotionCandidates.slice(0, 20).map((c) => `  demote-candidate: ${c.id} (${c.descriptionTokens} tok, uses=${c.usageCount})`),
  ]);
} else if (cmd === "sync") {
  const res = await syncVault({ push: values.push });
  emit(res, values.json, [res.ok ? `SYNCED ${res.repo}: ${res.pull || "ok"}` : `SYNC FAILED: ${res.error}`]);
  if (!res.ok) process.exit(1);
} else if (cmd === "outcome") {
  // Record one Bellwether run outcome. Flags override --payload; omitted fields default.
  let payload = {};
  if (values.payload) {
    try {
      payload = JSON.parse(values.payload);
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      console.error("error: --payload must be a JSON object");
      process.exit(2);
    }
  }
  const flags = {
    unitId: values.unit,
    runId: values.run,
    harness: values.harness,
    model: values.model,
    difficulty: values.difficulty,
    attachedIds: values.attached,
    synthesizedIds: values.synthesized,
    passed: values.passed,
    reworkRounds: values.rework,
    tokensUsed: values.tokens,
    durationMs: values["duration-ms"],
    failureCode: values["failure-code"],
  };
  const entry = { ...payload, ...Object.fromEntries(Object.entries(flags).filter(([, v]) => v !== undefined)) };
  const passed = String(entry.passed ?? "").toLowerCase();
  if (passed !== "true" && passed !== "false") {
    console.error("error: outcome requires --passed true|false");
    process.exit(2);
  }
  // Blank input is rejected instead of coerced (Number("") === 0).
  const nonNegInt = (v, name) => {
    const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < 0) {
      console.error(`error: ${name} must be a nonnegative integer`);
      process.exit(2);
    }
    return n;
  };
  const csv = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : Array.isArray(v) ? v : []);
  const row = {
    unitId: entry.unitId || null,
    runId: entry.runId || null,
    harness: entry.harness || null,
    model: entry.model || null,
    difficulty: entry.difficulty || null,
    attachedIds: csv(entry.attachedIds),
    synthesizedIds: csv(entry.synthesizedIds),
    passed: passed === "true",
    reworkRounds: nonNegInt(entry.reworkRounds ?? 0, "--rework"),
    tokensUsed: nonNegInt(entry.tokensUsed ?? 0, "--tokens"),
    durationMs: nonNegInt(entry.durationMs ?? 0, "--duration-ms"),
    failureCode: entry.failureCode || null,
  };
  const log = outcomesLogPath();
  const ok = await recordOutcome(row);
  emit({ ok, log, entry: row }, values.json, [ok ? `RECORDED ${row.unitId ?? "-"}/${row.runId ?? "-"} passed=${row.passed} -> ${log}` : `FAILED: could not append ${log}`]);
  if (!ok) process.exit(1);
} else if (cmd === "context") {
  // Blank input is rejected instead of coerced (Number("") === 0); an explicit 0 stays valid.
  const rawMax = values["max-bytes"];
  const maxBytes = rawMax === undefined ? 8192 : rawMax.trim() ? Number(rawMax) : NaN;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    console.error("error: --max-bytes must be a nonnegative integer");
    process.exit(2);
  }
  const res = matchConditionalContext({
    rootDir: values.cwd ? path.resolve(values.cwd) : process.cwd(),
    files: values.files ? values.files.split(",").map((s) => s.trim()).filter(Boolean) : [],
    task: values.task || "",
    maxBytes,
  });
  emit(res, values.json, [
    `matched=${res.matched.length} bytes=${res.totalBytes}/${maxBytes}${res.truncated ? " (truncated)" : ""}`,
    ...res.matched.map((m) => `  - ${m.path} [${m.reason}]${m.pinned ? " pinned" : ""} (${m.bytes}b)`),
    ...res.matched.flatMap((m) => ["", `## ${m.path}`, m.content]),
  ]);
} else {
  console.error(`unknown command: ${cmd}\n`);
  console.error(USAGE);
  process.exit(2);
}
