// Shared skill-vault health checks (`doctor`), `trim --dry-run`, `sync`, and `graduate`.
import { execFile } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildIndex, currentHome, getIndex, slugify } from "./lib.mjs";
import { summarizeOutcomes, summarizeUsage } from "./usage.mjs";
import { validateSkillDir } from "./validate.mjs";

const execFileAsync = promisify(execFile);
const CORE_TOKEN_TARGET = 2500;
const CORE_TOKEN_CAP = 5000;

export function vaultRepoDir(home = currentHome()) {
  const canonical = path.join(home, "repos", "skill-vault");
  if (existsSync(canonical)) return canonical;
  const vaultLink = path.join(home, ".skill-vault");
  if (existsSync(vaultLink)) {
    try {
      const real = realpathSync(vaultLink);
      return path.basename(real) === "skills" ? path.dirname(real) : real;
    } catch {
      return canonical;
    }
  }
  return canonical;
}

function inspectVaultBacklinks(home) {
  const legacyVault = path.join(home, ".claude", "skill-vault");
  if (!existsSync(legacyVault)) return { present: false, backlinksToAgents: 0, total: 0 };
  let total = 0;
  let backlinksToAgents = 0;
  try {
    for (const entry of readdirSync(legacyVault, { withFileTypes: true })) {
      const p = path.join(legacyVault, entry.name);
      if (entry.isSymbolicLink()) {
        total++;
        try {
          if (realpathSync(p).includes(`${path.sep}.agents${path.sep}skills${path.sep}`)) {
            backlinksToAgents++;
          }
        } catch {
          // broken symlink counted separately by audit
        }
      } else if (entry.isDirectory()) {
        total++;
      }
    }
  } catch {
    return { present: false, backlinksToAgents: 0, total: 0 };
  }
  return { present: true, backlinksToAgents, total };
}

function inspectTrashAndSynced(home) {
  const found = [];
  const seenReal = new Set();
  for (const rel of [".agents/skills", ".claude/skills", ".claude/plugins"]) {
    const dir = path.join(home, rel);
    if (!existsSync(dir)) continue;
    for (const bad of [".trash", "synced"]) {
      const candidate = path.join(dir, bad);
      if (!existsSync(candidate)) continue;
      let real = candidate;
      try {
        real = realpathSync(candidate);
      } catch {
        // report unresolved path
      }
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      if (bad === "synced") {
        try {
          const entries = readdirSync(candidate);
          if (entries.some((n) => n.startsWith(".bucket-") || n === ".last-complete-round")) continue;
        } catch {
          // treat unreadable synced directory as stray
        }
      }
      found.push(candidate);
    }
  }
  return found;
}

export async function runDoctor(homeInput = null) {
  const home = currentHome(homeInput);
  const counts = await buildIndex({ home });
  const items = [...getIndex().values()];

  const coreAndActive = items.filter((i) => i.source === "core" || i.source === "active");
  const coreTokens = coreAndActive.reduce((sum, i) => sum + (i.descriptionTokens || 0), 0);

  const claudeSkillsPath = path.join(home, ".claude", "skills");
  let claudeSkillsState = "missing";
  let claudeSkillsTarget = null;
  if (existsSync(claudeSkillsPath)) {
    const st = lstatSync(claudeSkillsPath);
    if (st.isSymbolicLink()) {
      claudeSkillsState = "symlink";
      claudeSkillsTarget = readlinkSync(claudeSkillsPath);
    } else if (st.isDirectory()) {
      claudeSkillsState = "real-directory";
    }
  }

  const vaultRepo = vaultRepoDir(home);
  const vaultRepoExists = existsSync(path.join(vaultRepo, ".git"));
  let vaultClean = null;
  if (vaultRepoExists) {
    try {
      const { stdout } = await execFileAsync("git", ["-C", vaultRepo, "status", "--porcelain"], { timeout: 10_000 });
      vaultClean = stdout.trim() === "";
    } catch {
      vaultClean = false;
    }
  }

  let skillspectorAvailable = false;
  try {
    await execFileAsync("skillspector", ["--version"], {
      env: { ...process.env, PATH: `${path.join(home, ".local/bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}` },
      timeout: 5_000,
    });
    skillspectorAvailable = true;
  } catch {
    skillspectorAvailable = false;
  }

  const backlinks = inspectVaultBacklinks(home);
  const strayTrashOrSynced = inspectTrashAndSynced(home);

  const issues = [];
  if (coreTokens > CORE_TOKEN_CAP) {
    issues.push(`Always-loaded Tier-0 tokens (${coreTokens}) exceed ${CORE_TOKEN_CAP} budget`);
  } else if (coreTokens > CORE_TOKEN_TARGET) {
    issues.push(`Always-loaded Tier-0 tokens (${coreTokens}) above recommended ${CORE_TOKEN_TARGET} target`);
  }
  if (claudeSkillsState === "real-directory") {
    issues.push("~/.claude/skills is a real directory instead of symlink -> ../.agents/skills");
  }
  if (backlinks.backlinksToAgents > 0) {
    issues.push(`${backlinks.backlinksToAgents} vault entries still symlink back into ~/.agents/skills/`);
  }
  if (strayTrashOrSynced.length) {
    issues.push(`Found ${strayTrashOrSynced.length} .trash/synced directories under skill roots`);
  }

  return {
    ok: issues.length === 0,
    home,
    counts,
    totalIndexed: items.length,
    alwaysLoadedSkills: coreAndActive.length,
    alwaysLoadedTokens: coreTokens,
    targetTokens: CORE_TOKEN_TARGET,
    capTokens: CORE_TOKEN_CAP,
    claudeSkillsState,
    claudeSkillsTarget,
    vaultRepo,
    vaultRepoExists,
    vaultClean,
    backlinks,
    strayTrashOrSynced,
    skillspectorAvailable,
    issues,
  };
}

export async function trimDryRun(homeInput = null) {
  const home = currentHome(homeInput);
  await buildIndex({ home });
  const { totalEvents, counts } = await summarizeUsage(home);
  const coreSkills = [...getIndex().values()].filter((i) => i.source === "core" || i.source === "active");
  const candidates = coreSkills
    .map((s) => ({
      id: s.id,
      source: s.source,
      descriptionTokens: s.descriptionTokens,
      usageCount: counts.get(s.id) || 0,
      path: s.path,
    }))
    .sort((a, b) => a.usageCount - b.usageCount || b.descriptionTokens - a.descriptionTokens);

  return {
    totalUsageEvents: totalEvents,
    alwaysLoadedCount: coreSkills.length,
    alwaysLoadedTokens: coreSkills.reduce((sum, s) => sum + s.descriptionTokens, 0),
    demotionCandidates: candidates.filter((c) => c.usageCount === 0),
  };
}

export async function syncVault({ home = null, push = false } = {}) {
  const repo = vaultRepoDir(currentHome(home));
  if (!existsSync(path.join(repo, ".git"))) {
    return { ok: false, repo, error: `Shared vault repo not found at ${repo}` };
  }
  try {
    const { stdout: statusOut } = await execFileAsync("git", ["-C", repo, "status", "--porcelain"], { timeout: 10_000 });
    if (statusOut.trim()) {
      return { ok: false, repo, error: "Vault repo has local uncommitted changes; commit or stash first" };
    }
    const { stdout: pullOut } = await execFileAsync("git", ["-C", repo, "pull", "--ff-only"], { timeout: 30_000 });
    let pushOut = "";
    if (push) {
      ({ stdout: pushOut } = await execFileAsync("git", ["-C", repo, "push"], { timeout: 30_000 }));
    }
    return { ok: true, repo, pull: pullOut.trim(), push: pushOut.trim() };
  } catch (err) {
    return { ok: false, repo, error: err.message };
  }
}

export async function graduateSkill(skillDir, { home = null, commit = true, push = false, strictSecurity = true } = {}) {
  const resolvedHome = currentHome(home);
  const validation = await validateSkillDir(skillDir, { runSecurity: true, strictSecurity, qualityFloor: 40 });
  if (!validation.ok) {
    return { ok: false, error: `Validation failed: ${validation.errors.join("; ")}`, validation };
  }
  const slug = slugify(validation.name);
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    return { ok: false, error: `Unsafe skill name for graduation: ${validation.name}`, validation };
  }
  const repo = vaultRepoDir(resolvedHome);
  const skillsRoot = path.resolve(repo, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  const dest = path.resolve(skillsRoot, slug);
  if (!dest.startsWith(skillsRoot + path.sep)) {
    return { ok: false, error: `Destination escapes skills root: ${dest}`, validation };
  }
  cpSync(realpathSync(skillDir), dest, { recursive: true });

  const relSkill = path.join("skills", slug);
  if (commit && existsSync(path.join(repo, ".git"))) {
    await execFileAsync("git", ["-C", repo, "add", relSkill], { timeout: 10_000 });
    const { stdout: diffOut } = await execFileAsync("git", ["-C", repo, "status", "--porcelain", "--", relSkill], { timeout: 10_000 });
    if (diffOut.trim()) {
      await execFileAsync("git", ["-C", repo, "commit", "--only", "-m", `feat(vault): graduate ${slug}`, "--", relSkill], { timeout: 10_000 });
      if (push) await execFileAsync("git", ["-C", repo, "push"], { timeout: 30_000 });
    }
  }
  return { ok: true, name: slug, dest, validation };
}

// ---- Evolved-candidate lifecycle -------------------------------------------------------------
// State-only ledger for skills drafted by `evolveSkill`: pending -> verified -> graduated, or
// pending/verified -> demoted. Nothing here copies into any skill root; `graduated` means "security
// and lift verified, eligible for an explicit `skill-router graduate`", never an automatic install.
const CANDIDATE_NEXT = {
  pending: ["verified", "demoted"],
  verified: ["graduated", "demoted"],
  graduated: [],
  demoted: [],
};
const CANDIDATE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function candidatesStatePath(home = null) {
  return path.join(currentHome(home), ".local", "state", "skill-router", "candidates.json");
}

// A missing ledger is empty; an unreadable one throws so a corrupt file is never silently overwritten.
function readCandidates(home) {
  const file = candidatesStatePath(home);
  if (!existsSync(file)) return { version: 1, candidates: {} };
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`candidate ledger ${file} is unreadable: ${err.message}`);
  }
  if (!data || typeof data.candidates !== "object" || Array.isArray(data.candidates)) {
    throw new Error(`candidate ledger ${file} has an unexpected shape`);
  }
  return data;
}

// ponytail: whole-file rewrite via temp+rename is atomic per write but last-writer-wins across processes;
// add a lock only if concurrent evaluators ever contend.
function writeCandidates(home, data) {
  const file = candidatesStatePath(home);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

export function readCandidateStates(home = null) {
  return readCandidates(home).candidates;
}

// `pending` (re)registers a candidate; every other state must follow CANDIDATE_NEXT from the stored state.
export async function recordCandidateState(id, state, { home = null, dir = null, meta = null, reason = null } = {}) {
  if (!CANDIDATE_ID_RE.test(String(id))) throw new Error(`invalid candidate id: ${JSON.stringify(id)}`);
  if (state !== "pending" && !CANDIDATE_NEXT[state]) throw new Error(`invalid candidate state: ${JSON.stringify(state)}`);
  const data = readCandidates(home);
  const prev = data.candidates[id];
  if (state !== "pending") {
    if (!prev) throw new Error(`unknown candidate: ${id}`);
    if (!CANDIDATE_NEXT[prev.state].includes(state)) throw new Error(`illegal candidate transition ${prev.state} -> ${state} for ${id}`);
  }
  const now = new Date().toISOString();
  const history = [...(state === "pending" ? [] : prev.history), { state, ts: now, ...(reason ? { reason } : {}) }];
  const rec = state === "pending"
    ? { id, state, dir: dir ? path.resolve(dir) : null, meta: meta || {}, createdAt: now, updatedAt: now, history }
    : { ...prev, state, updatedAt: now, history };
  data.candidates[id] = rec;
  writeCandidates(home, data);
  return rec;
}

// Advances one candidate using outcomes.jsonl lift (usage.mjs) and a fresh strict validation of its staged bundle.
//   demote:    uses >= minUses && lift < demoteBelow           (from pending or verified)
//   verify:    pending + staged bundle re-passes the strict gate
//   graduate:  verified + uses >= minUses && lift > 0 (+ the same fresh gate)
// A bundle that fails the gate is demoted; a bundle that has vanished stays put (cannot verify, cannot trust).
export async function evaluateCandidateLifecycle(id, { home = null, minUses = 2, demoteBelow = -0.15, allowMissingScanner = false } = {}) {
  const rec = readCandidates(home).candidates[id];
  if (!rec) return { ok: false, id, error: `unknown candidate: ${id}` };
  // Only runs after this draft was registered count: re-evolving a slug must not inherit the old version's record.
  const { bySkill } = await summarizeOutcomes(home, { since: rec.createdAt });
  const stat = bySkill.get(id) || { uses: 0, lift: 0 };
  const out = { ok: true, id, previous: rec.state, state: rec.state, transitioned: false, uses: stat.uses, lift: stat.lift, reason: null, validation: null };
  const move = async (to, reason) => {
    await recordCandidateState(id, to, { home, reason });
    out.state = to;
    out.transitioned = true;
    out.reason = reason;
  };

  if (CANDIDATE_NEXT[rec.state].length === 0) return { ...out, reason: `${rec.state} is terminal` };
  const enough = stat.uses >= minUses;
  if (enough && stat.lift < demoteBelow) {
    await move("demoted", `lift ${stat.lift.toFixed(3)} < ${demoteBelow} over ${stat.uses} uses`);
    return out;
  }
  const wantsGraduation = rec.state === "verified" && enough && stat.lift > 0;
  if (rec.state === "verified" && !wantsGraduation) return { ...out, reason: "awaiting lift evidence" };

  if (!rec.dir || !existsSync(rec.dir)) return { ...out, reason: "candidate bundle missing; cannot verify" };
  out.validation = await validateSkillDir(rec.dir, { runSecurity: true, strictSecurity: true, qualityFloor: 25, allowMissingScanner });
  if (!out.validation.ok) {
    await move("demoted", `revalidation failed: ${out.validation.errors.join("; ")}`);
    return out;
  }
  if (rec.state === "pending") await move("verified", "passed strict validation");
  if (enough && stat.lift > 0) await move("graduated", `lift ${stat.lift.toFixed(3)} > 0 over ${stat.uses} uses`);
  return out;
}
