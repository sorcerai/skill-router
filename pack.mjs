// Ephemeral per-pane modular skill pack materializer.
// Bundles selected skills into `<outDir>` and emits harness-specific isolation flags
// so spawned workers load ONLY their task skills without polluting global pools.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { matchConditionalContext } from "./conditional.mjs";
import { buildIndex, getIndex, loadSkill, slugify } from "./lib.mjs";
import { routeTask } from "./router.mjs";
import { fetchAndGateRemoteSkill, refusedStageRoot, searchRemoteSkills, synthesizeSkill } from "./synthesize.mjs";
import { recordUsage } from "./usage.mjs";
import { validateSkillDir } from "./validate.mjs";

// The floor limits reductions only. Never raise a caller's smaller budget to 1200.
export function resolveResourceBudget(options = {}) {
  const maxTokens = Number(options.maxTokens ?? 8000);
  const maxSkills = Number(options.maxSkills ?? 4);
  const quotaTier = options.quotaTier ?? "normal";
  const difficulty = options.difficulty ?? "moderate";
  const contextWindowTokens = Number.isFinite(options.contextWindowTokens) && options.contextWindowTokens > 0
    ? options.contextWindowTokens : null;
  let budgetEffective = maxTokens;
  let maxSkillsEffective = maxSkills;
  if (quotaTier === "tight") {
    budgetEffective = Math.floor(maxTokens * 55 / 100);
    maxSkillsEffective = Math.min(maxSkills, 3);
  } else if (quotaTier === "abundant" && (difficulty === "hard" || difficulty === "very_hard")) {
    // Cap automatic growth without cutting an already larger explicit request.
    budgetEffective = Math.max(maxTokens, Math.min(12000, Math.floor(maxTokens * 1.25)));
    maxSkillsEffective = Math.max(maxSkills, Math.min(6, maxSkills + 1));
  }
  if (difficulty === "trivial" || difficulty === "easy") {
    const scale = difficulty === "trivial" ? 0.5 : 0.75;
    budgetEffective = Math.floor(budgetEffective * scale);
    maxSkillsEffective = Math.max(1, Math.floor(maxSkillsEffective * scale));
  }
  if (contextWindowTokens != null) {
    budgetEffective = Math.min(budgetEffective, Math.floor(contextWindowTokens * 6 / 100));
  }
  budgetEffective = Math.max(Math.min(1200, maxTokens), budgetEffective);
  return {
    budgetRequested: maxTokens,
    budgetEffective,
    maxSkillsRequested: maxSkills,
    maxSkillsEffective,
    quotaTier,
    difficulty,
    contextWindowTokens,
  };
}

function materializeSkillLink(sourceSkillFile, destSkillDir) {
  const srcDir = realpathSync(path.dirname(sourceSkillFile));
  if (existsSync(destSkillDir)) rmSync(destSkillDir, { recursive: true, force: true });
  symlinkSync(srcDir, destSkillDir, "dir");
}

function buildClaudePlugin(packDir, unitLabel, attachedItems) {
  const pluginRoot = path.join(packDir, "claude-plugin");
  const metaDir = path.join(pluginRoot, ".claude-plugin");
  const skillsDir = path.join(pluginRoot, "skills");
  mkdirSync(metaDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  writeFileSync(
    path.join(metaDir, "plugin.json"),
    JSON.stringify(
      {
        name: unitLabel || "skill-pack",
        version: "0.2.0",
        description: "Ephemeral SkillRouter pack scoped to one worker unit.",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  for (const item of attachedItems) {
    materializeSkillLink(item.skillFile, path.join(skillsDir, item.id));
  }
  return pluginRoot;
}

function buildRoutedMarkdown(task, attachedItems) {
  const sections = [
    "# Ephemeral Routed Skill Pack",
    "",
    `Task: ${task}`,
    "",
    "Attached modular skills (authoritative for this pane):",
    ...attachedItems.map((s) => `- \`${s.id}\`: ${s.description || "(no description)"}`),
    "",
  ];
  for (const item of attachedItems) {
    const content = readFileSync(item.skillFile, "utf8").trim();
    sections.push(`---\n<!-- skill: ${item.id} -->\n\n${content}\n`);
  }
  return sections.join("\n");
}

function harnessLaunchSpec(harness, packDir, attachedItems, claudePluginRoot, routedMdPath) {
  const h = String(harness || "pi").toLowerCase();
  const skillPaths = attachedItems.map((s) => path.join(packDir, "skills", s.id));
  const ids = attachedItems.map((s) => s.id);

  if (h === "pi") {
    return {
      spawnArgs: ["--no-skills", "--no-session", ...skillPaths.flatMap((p) => ["--skill", p])],
      envOverrides: {},
      promptHint: ids.length ? `Attached modular skills (${ids.join(", ")}) loaded via --skill.` : "",
    };
  }
  if (h === "claude") {
    return {
      spawnArgs: ["--plugin-dir", claudePluginRoot],
      envOverrides: {},
      promptHint: ids.length ? `Ephemeral plugin skill pack loaded (${ids.join(", ")}).` : "",
    };
  }
  if (h === "omp") {
    return {
      spawnArgs: ["--no-skills", "--no-session", `--append-system-prompt=${routedMdPath}`],
      envOverrides: {},
      promptHint: ids.length ? `Attached modular skills injected via --append-system-prompt (${ids.join(", ")}).` : "",
    };
  }
  // codex and agy preserve host auth/runtime; attach compact guide path directly in brief.
  return {
    spawnArgs: [],
    envOverrides: {},
    promptHint: ids.length
      ? `Read attached modular skill pack before editing: ${routedMdPath} (${ids.join(", ")})`
      : "",
  };
}

export async function packSkills(options = {}) {
  const {
    task,
    harness = "pi",
    kind = null,
    cwd = null,
    outDir,
    explicitSkills = [],
    stackProfile = "",
    minConfidence = 0.35,
    allowRemote = false,
    allowSynthesize = false,
    runSecurity = true,
    synthBackend = "auto",
    home = null,
  } = options;

  if (!task || !String(task).trim()) throw new Error("packSkills requires a non-empty `task`");
  if (!outDir) throw new Error("packSkills requires `outDir`");

  const budget = resolveResourceBudget(options);
  const enforceBudget = options.quotaTier != null || options.difficulty != null || budget.contextWindowTokens != null;
  const stack = stackProfile?.trim();
  const query = stack ? `${task}\n${stack}` : task;
  const packDir = path.resolve(outDir);
  const homeResolved = path.resolve(home || os.homedir());
  const cwdResolved = cwd ? path.resolve(cwd) : null;
  const tmpResolved = path.resolve(os.tmpdir());
  const tmpReal = realpathSync(os.tmpdir());
  if (
    packDir === path.parse(packDir).root ||
    packDir === homeResolved ||
    packDir === tmpResolved ||
    packDir === tmpReal ||
    homeResolved.startsWith(packDir + path.sep) ||
    (cwdResolved && (packDir === cwdResolved || cwdResolved.startsWith(packDir + path.sep)))
  ) {
    throw new Error(`Refusing unsafe pack output path: ${packDir}`);
  }
  const refused = refusedStageRoot(packDir, homeResolved, cwdResolved);
  if (refused) throw new Error(refused);
  if (existsSync(packDir)) {
    const entries = readdirSync(packDir);
    const hasManifest = existsSync(path.join(packDir, "manifest.json"));
    if (entries.length > 0 && !hasManifest) {
      throw new Error(`Refusing to overwrite non-empty directory without pack manifest: ${packDir}`);
    }
  }
  rmSync(packDir, { recursive: true, force: true });
  mkdirSync(path.join(packDir, "skills"), { recursive: true });

  await buildIndex({ home, cwd });
  const index = getIndex();
  const route = routeTask(query, index.values(), {
    kind,
    harness,
    explicitSkills,
    maxSkills: budget.maxSkillsEffective,
    maxTokens: budget.budgetEffective,
    minConfidence,
    outcomeStats: options.outcomeStats, // summarizeOutcomes() result; omitted -> lexical ranking only
  });

  const warnings = [];
  const attached = [];
  const synthesized = [];
  let tokensUsed = 0;

  // Use the router's estimate, counting only admitted skills. Pins and fallbacks
  // historically bypass token limits, so retain that behavior for legacy calls.
  function admit(item) {
    const cost = item.bodyTokens + item.descriptionTokens;
    if (enforceBudget && tokensUsed + cost > budget.budgetEffective) {
      warnings.push(`Skipped ${item.id}: exceeds pack token budget`);
      return false;
    }
    tokensUsed += cost;
    return true;
  }
  function needsFallback() {
    return (route.gap || !attached.length) &&
      (!enforceBudget || (attached.length < budget.maxSkillsEffective && tokensUsed < budget.budgetEffective));
  }

  for (const item of route.selected) {
    const isProject = item.source === "project";
    const val = await validateSkillDir(path.dirname(item.realPath || item.path), {
      runSecurity: isProject ? Boolean(runSecurity) : false,
      strictSecurity: isProject ? Boolean(runSecurity) : false,
      allowSymlinkedEntry: !isProject,
      qualityFloor: isProject ? 25 : 0,
    });
    if (!val.ok) {
      warnings.push(`Skipped ${item.id}: ${val.errors.join("; ")}`);
      continue;
    }
    if (!admit(item)) continue;
    const skillFile = item.realPath || item.path;
    materializeSkillLink(skillFile, path.join(packDir, "skills", item.id));
    attached.push({
      id: item.id,
      name: item.name,
      description: item.description,
      source: item.source,
      confidence: item.confidence,
      skillFile: path.join(packDir, "skills", item.id, "SKILL.md"),
      originPath: skillFile,
      synthesized: false,
    });
  }

  // Fallback on missing capability / unfulfilled pins: try `gh skill` remote first if opted in.
  if (allowRemote && needsFallback()) {
    const remoteQuery = route.missingPins?.[0] || route.missingCapabilities.slice(0, 4).join(" ") || task;
    const remote = await searchRemoteSkills(remoteQuery, { limit: 3 });
    for (const hit of remote.results.slice(0, 2)) {
      const repo = hit.repository?.nameWithOwner || hit.repository;
      if (!repo || !hit.name) continue;
      const fetched = await fetchAndGateRemoteSkill(repo, hit.name, path.join(packDir, "remote-stage"), { runSecurity });
      if (!fetched.ok) {
        warnings.push(`Remote candidate ${repo}/${hit.name} rejected: ${fetched.error}`);
        continue;
      }
      const remoteSkill = await loadSkill(path.join(fetched.dir, "SKILL.md"), "remote");
      if (!remoteSkill || !admit(remoteSkill)) continue;
      const dest = path.join(packDir, "skills", fetched.slug);
      cpSync(fetched.dir, dest, { recursive: true });
      attached.push({
        id: fetched.slug,
        name: fetched.slug,
        description: "",
        source: `remote:${repo}`,
        confidence: 0.5,
        skillFile: path.join(dest, "SKILL.md"),
        originPath: dest,
        synthesized: false,
      });
      break;
    }
  }

  // Zero-Claude on-demand synthesis when a gap remains and synthesis is explicitly enabled.
  if (allowSynthesize && needsFallback()) {
    const synth = await synthesizeSkill({
      task,
      kind,
      cwd,
      outDir: packDir,
      home,
      backend: synthBackend,
      runSecurity,
    });
    const generated = synth.ok && await loadSkill(synth.skillFile, "ephemeral-synth");
    if (generated && admit(generated)) {
      materializeSkillLink(synth.skillFile, path.join(packDir, "skills", synth.slug));
      attached.push({
        id: synth.slug,
        name: synth.slug,
        description: `Synthesized (${synth.backend}) for ${task.slice(0, 80)}`,
        source: "ephemeral-synth",
        confidence: 1.0,
        skillFile: synth.skillFile,
        originPath: synth.dir,
        synthesized: true,
      });
      synthesized.push({ slug: synth.slug, path: synth.dir, backend: synth.backend, qualityScore: synth.validation.qualityScore });
    } else if (!synth.ok) {
      warnings.push(`Synthesis failed: ${synth.error}`);
    }
  }

  const routedMdPath = path.join(packDir, "routed-skills.md");
  writeFileSync(routedMdPath, buildRoutedMarkdown(task, attached), "utf8");
  const claudePluginRoot = buildClaudePlugin(packDir, `pack-${path.basename(packDir)}`, attached);
  const launch = harnessLaunchSpec(harness, packDir, attached, claudePluginRoot, routedMdPath);

  const missingPins = enforceBudget && Array.isArray(explicitSkills)
    ? explicitSkills.map(slugify).filter((id) => id && !attached.some((item) => item.id === id))
    : route.missingPins;
  const incompletePins = missingPins.length > 0;
  let conditionalMatches = [];
  if (cwdResolved) {
    try {
      const { matched } = matchConditionalContext({ rootDir: cwdResolved, task, stackProfile: stack });
      // Keep project instruction text out of usage logs and pack metadata.
      conditionalMatches = matched.map(({ id, reason, pinned, bytes }) => ({ id, reason, pinned, bytes }));
    } catch (err) {
      warnings.push(`Conditional context unavailable: ${err.message}`);
    }
  }
  const telemetry = {
    ...budget,
    tokensUsed,
    synthesizedIds: synthesized.map((s) => s.slug),
    conditionalMatches,
  };
  const manifest = {
    version: 2,
    createdAt: new Date().toISOString(),
    task,
    harness,
    kind,
    cwd,
    packDir,
    routedMdPath,
    claudePluginRoot,
    decision: attached.length && !incompletePins ? (synthesized.length ? "synthesized" : route.decision === "gap" ? "route" : route.decision) : "gap",
    confidence: route.confidence,
    gap: attached.length === 0 || incompletePins,
    attached,
    synthesized,
    missingPins,
    ...telemetry,
    warnings,
    spawnArgs: launch.spawnArgs,
    envOverrides: launch.envOverrides,
    promptHint: launch.promptHint,
  };
  writeFileSync(path.join(packDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  await recordUsage(
    {
      event: "pack",
      harness,
      kind,
      query: task,
      decision: manifest.decision,
      attachedIds: attached.map((a) => a.id),
      ...telemetry,
    },
    home,
  );

  return manifest;
}
