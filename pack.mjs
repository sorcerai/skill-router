// Ephemeral per-pane modular skill pack materializer.
// Bundles selected skills into `<outDir>` and emits harness-specific isolation flags
// so spawned workers load ONLY their task skills without polluting global pools.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildIndex, getIndex } from "./lib.mjs";
import { routeTask } from "./router.mjs";
import { fetchAndGateRemoteSkill, searchRemoteSkills, synthesizeSkill } from "./synthesize.mjs";
import { recordUsage } from "./usage.mjs";
import { validateSkillDir } from "./validate.mjs";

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
    maxSkills = 4,
    maxTokens = 8000,
    minConfidence = 0.35,
    allowRemote = false,
    allowSynthesize = false,
    runSecurity = true,
    synthBackend = "auto",
    home = null,
  } = options;

  if (!task || !String(task).trim()) throw new Error("packSkills requires a non-empty `task`");
  if (!outDir) throw new Error("packSkills requires `outDir`");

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
  const route = routeTask(task, index.values(), {
    kind,
    harness,
    explicitSkills,
    maxSkills,
    maxTokens,
    minConfidence,
  });

  const warnings = [];
  const attached = [];
  const synthesized = [];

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
  if ((route.gap || !attached.length) && allowRemote) {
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
  if ((route.gap || !attached.length) && allowSynthesize) {
    const synth = await synthesizeSkill({
      task,
      kind,
      cwd,
      outDir: packDir,
      backend: synthBackend,
      runSecurity,
    });
    if (synth.ok) {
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
    } else {
      warnings.push(`Synthesis failed: ${synth.error}`);
    }
  }

  const routedMdPath = path.join(packDir, "routed-skills.md");
  writeFileSync(routedMdPath, buildRoutedMarkdown(task, attached), "utf8");
  const claudePluginRoot = buildClaudePlugin(packDir, `pack-${path.basename(packDir)}`, attached);
  const launch = harnessLaunchSpec(harness, packDir, attached, claudePluginRoot, routedMdPath);

  const incompletePins = route.missingPins.length > 0;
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
    missingPins: route.missingPins,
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
      synthesizedIds: synthesized.map((s) => s.slug),
    },
    home,
  );

  return manifest;
}
