// Shared skill-vault health checks (`doctor`), `trim --dry-run`, `sync`, and `graduate`.
import { createHash, randomUUID } from "node:crypto";
import { compareSkill } from "./comparison.mjs";
import { execFile } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { promisify } from "node:util";
import { buildIndex, currentHome, getIndex, parseFrontmatter, slugify } from "./lib.mjs";
import { directoryIdentity, privateDirectory, publishDirectory } from "./staging.mjs";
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
  // Unregistered manual installs have no trial claim. Registered candidates are
  // recognised by path, content or name, and must still match their evidence at copy time.
  const source = realpathSync(skillDir);
  const identity = bundleIdentity(source);
  const sourceSha256 = identity?.bundleSha256;
  if (!sourceSha256) {
    return { ok: false, error: `Unable to read skill bundle: ${skillDir}`, validation };
  }
  const matches = Object.entries(readCandidates(resolvedHome).candidates).filter(([id, rec]) =>
    id === validation.name || id === slug || rec.registeredBundleSha256 === sourceSha256 ||
    (rec.dir && (path.resolve(skillDir) === rec.dir || (existsSync(rec.dir) && realpathSync(rec.dir) === source))));
  const proven = matches.some(([id, rec]) => rec.registeredBundleSha256 === sourceSha256 && candidateStatus(id, rec).eligible);
  if (matches.length && !proven) {
    return { ok: false, error: "Candidate eligibility missing or stale. Stage and review this bundle again.", validation };
  }
  const repo = vaultRepoDir(resolvedHome);
  const skillsRoot = path.resolve(repo, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  const dest = path.resolve(skillsRoot, slug);
  if (!dest.startsWith(skillsRoot + path.sep)) {
    return { ok: false, error: `Destination escapes skills root: ${dest}`, validation };
  }
  const entry = path.join(dest, "SKILL.md");
  if (!lstatSync(skillsRoot).isDirectory() || (lstatSync(dest, { throwIfNoEntry: false }) &&
      (!lstatSync(dest).isDirectory() || !lstatSync(entry, { throwIfNoEntry: false })?.isFile() ||
       slugify(parseFrontmatter(readFileSync(entry, "utf8")).name) !== slug))) {
    return { ok: false, error: `Refusing to replace unrelated vault directory: ${dest}`, validation };
  }
  const expected = directoryIdentity(dest);
  // Staged beside the repo so a leftover never dirties the vault worktree.
  const prefix = path.join(path.dirname(realpathSync(repo)), ".graduate-");
  const staging = privateDirectory(prefix);
  try {
    const copy = path.join(staging.dir, "new");
    cpSync(source, copy, { recursive: true });
    // Contents only: Node 22's cpSync does not keep folder modes.
    if (bundleIdentity(copy)?.contentSha256 !== identity.contentSha256) {
      return { ok: false, error: "Skill bundle changed while copying. Try again.", validation };
    }
    publishDirectory(copy, dest, expected, prefix);
  } finally {
    staging.cleanup();
  }

  const relSkill = path.join("skills", slug);
  if (existsSync(path.join(repo, ".git"))) {
    if (commit) {
      await execFileAsync("git", ["-C", repo, "add", "-A", "--", relSkill], { timeout: 10_000 });
      const { stdout: diffOut } = await execFileAsync("git", ["-C", repo, "status", "--porcelain", "--", relSkill], { timeout: 10_000 });
      if (diffOut.trim()) {
        await execFileAsync("git", ["-C", repo, "commit", "--only", "-m", `feat(vault): graduate ${slug}`, "--", relSkill], { timeout: 10_000 });
      }
    }
    if (push) await execFileAsync("git", ["-C", repo, "push"], { timeout: 30_000 });
  }
  return { ok: true, name: slug, dest, validation };
}

// ---- Evolved-candidate lifecycle -------------------------------------------------------------
// State-only ledger for skills drafted by `evolveSkill`: pending -> verified -> graduated, or
// pending/verified -> demoted. Nothing here copies into any skill root; `graduated` means "security
// and independent paired outcomes verified, eligible for an explicit `skill-router graduate`", never an automatic install.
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
  if (!data?.candidates || typeof data.candidates !== "object" || Array.isArray(data.candidates)) {
    throw new Error(`candidate ledger ${file} has an unexpected shape`);
  }
  return data;
}

// Only synchronous work runs under the lock. Never steal a slow writer's lock.
async function withCandidateLedger(home, update) {
  const file = candidatesStatePath(home);
  const lock = `${file}.lock`;
  mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for candidate ledger lock: ${lock}`);
      await delay(10);
    }
  }
  const owner = directoryIdentity(lock);
  try {
    const data = readCandidates(home);
    function save() {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        if (directoryIdentity(lock) !== owner) throw new Error("Candidate ledger lock changed");
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    return update(data, save);
  } finally {
    if (directoryIdentity(lock) === owner) rmdirSync(lock);
  }
}

export function readCandidateStates(home = null) {
  const rows = readCandidates(home).candidates;
  return Object.fromEntries(Object.entries(rows).map(([id, rec]) => [id, candidateStatus(id, rec)]));
}

// `pending` (re)registers a candidate; every other state must follow CANDIDATE_NEXT from the stored state.
export async function recordCandidateState(id, state, options = {}) {
  return withCandidateLedger(options.home, (data, save) => {
    const rec = transition(data, id, state, options);
    save();
    return rec;
  });
}

// Keep publication and registration together: a failed ledger write rolls back
// the directory swap before another writer can register a different draft.
export function publishCandidate(id, home, meta, stage) {
  return withCandidateLedger(home, (data, save) => stage.promote((dir) => {
    transition(data, id, "pending", { dir, meta });
    save();
  }));
}

// Only the evaluator can attach a graduation receipt. A manual ledger edit cannot
// assert that a comparison took place by passing in a reason, meta or options.
function transition(data, id, state, { dir = null, meta = null, reason = null }, graduation = null) {
  if (!CANDIDATE_ID_RE.test(String(id))) throw new Error(`invalid candidate id: ${JSON.stringify(id)}`);
  if (state !== "pending" && !CANDIDATE_NEXT[state]) throw new Error(`invalid candidate state: ${JSON.stringify(state)}`);
  const prev = data.candidates[id];
  if (state !== "pending") {
    if (!prev) throw new Error(`unknown candidate: ${id}`);
    if (!CANDIDATE_NEXT[prev.state].includes(state)) throw new Error(`illegal candidate transition ${prev.state} -> ${state} for ${id}`);
  }
  if (state === "graduated" && !graduation) throw new Error("graduation requires a verified trial");
  const now = new Date().toISOString();
  const history = [...(state === "pending" ? [] : prev.history), { state, ts: now, ...(reason ? { reason } : {}) }];
  const rec = state === "pending"
    ? { id, state, draftId: randomUUID(), dir: dir ? path.resolve(dir) : null, meta: meta || {}, createdAt: now, updatedAt: now, history,
        registeredBundleSha256: bundleIdentity(dir)?.bundleSha256 ?? null }
    : { ...prev, state, updatedAt: now, history };
  if (graduation) {
    rec.graduation = graduation;
    if (!candidateStatus(id, rec).eligible) throw new Error("candidate changed before graduation");
  }
  data.candidates[id] = rec;
  return rec;
}

// Bind every relative path, file content, directory and permission mode in
// deterministic order. Links, special files and incomplete reads fail closed.
function bundleIdentity(dir) {
  if (!dir) return null;
  const entries = [];
  let skillSha256;
  function walk(parent, prefix) {
    for (const name of readdirSync(parent).sort()) {
      const abs = path.join(parent, name);
      const rel = prefix + name;
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        entries.push([rel, st.mode, null]);
        walk(abs, rel + "/");
      } else if (st.isFile()) {
        const hash = createHash("sha256").update(readFileSync(abs)).digest("hex");
        entries.push([rel, st.mode, hash]);
        if (rel === "SKILL.md") skillSha256 = hash;
      } else {
        throw new Error("unsupported bundle member");
      }
    }
  }
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(path.join(dir, "SKILL.md")).isFile()) return null;
    walk(dir, "");
    if (!skillSha256) return null;
    const sha256 = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    return { skillSha256, bundleSha256: sha256(entries), contentSha256: sha256(entries.map(([rel, , hash]) => [rel, hash])) };
  } catch {
    return null;
  }
}

// Preserve terminal history on disk. Derive eligibility from the current bundle
// on every read. Restaging creates a new registration, even for identical bytes.
function candidateStatus(id, rec) {
  if (rec.state !== "graduated") return { ...rec, eligible: false };
  const proof = rec.graduation;
  const current = bundleIdentity(rec.dir);
  if (current && rec.id === id && rec.draftId && proof?.id === id && proof.draftId === rec.draftId &&
      proof.skillSha256 === current.skillSha256 && proof.bundleSha256 === current.bundleSha256 &&
      rec.registeredBundleSha256 === current.bundleSha256 && typeof proof.receiptSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(proof.receiptSha256)) {
    return { ...rec, eligible: true };
  }
  return { ...rec, state: "held", recordedState: rec.state, eligible: false, reason: "missing or stale graduation evidence" };
}

// Observed lift remains available to callers. Only a verified trial can supply
// performance evidence. A failed strict validation independently blocks a draft.
export async function evaluateCandidateLifecycle(id, {
  home = null, minUses = 5, demoteBelow = -0.15, allowMissingScanner = false, readVerifiedTrial = null,
} = {}) {
  const rec = readCandidates(home).candidates[id];
  if (!rec) return { ok: false, id, error: `unknown candidate: ${id}` };
  const { bySkill } = await summarizeOutcomes(home, { since: rec.createdAt });
  const stat = bySkill.get(id) || { uses: 0, lift: 0 };
  const out = { ok: true, id, previous: rec.state, state: rec.state, eligible: false, transitioned: false, uses: stat.uses, lift: stat.lift, reason: null, validation: null };
  if (!CANDIDATE_NEXT[rec.state].length) {
    const latest = readCandidates(home).candidates[id];
    if (!latest || latest.state !== rec.state || latest.draftId !== rec.draftId) {
      return { ...out, state: "held", reason: "candidate changed during eligibility check" };
    }
    const view = candidateStatus(id, latest);
    return { ...out, state: view.state, eligible: view.eligible, reason: view.reason ?? `${rec.state} is terminal` };
  }
  if (!rec.dir || !existsSync(rec.dir)) return { ...out, reason: "candidate bundle missing; cannot verify" };

  const identity = bundleIdentity(rec.dir);
  const draft = rec.draftId && identity && rec.registeredBundleSha256 === identity.bundleSha256
    ? { id, draftId: rec.draftId, ...identity } : null;
  out.comparison = await compareSkill(draft, readVerifiedTrial, minUses, demoteBelow);
  const { action, reason } = out.comparison;
  if (action !== "demote" && !(draft && rec.state === "verified" && action === "hold")) {
    out.validation = await validateSkillDir(rec.dir, { runSecurity: true, strictSecurity: true, qualityFloor: 25, allowMissingScanner });
  }

  return withCandidateLedger(home, (data, save) => {
    const latest = data.candidates[id];
    if (!latest || latest.draftId !== rec.draftId || latest.state !== rec.state || latest.dir !== rec.dir ||
        latest.createdAt !== rec.createdAt || latest.registeredBundleSha256 !== rec.registeredBundleSha256 ||
        bundleIdentity(rec.dir)?.bundleSha256 !== identity?.bundleSha256) {
      return { ...out, reason: "draft changed during review", comparison: { action: "hold" } };
    }
    const move = (to, why) => {
      const proof = to === "graduated" ? { ...draft, receiptSha256: out.comparison.receiptSha256 } : null;
      transition(data, id, to, { reason: why }, proof);
      Object.assign(out, { state: to, eligible: to === "graduated", transitioned: true, reason: why });
    };
    if (action === "demote") {
      move("demoted", reason);
    } else if (!out.validation) {
      return { ...out, reason };
    } else if (!out.validation.ok) {
      move("demoted", `revalidation failed: ${out.validation.errors.join("; ")}`);
    } else if (!draft) {
      return { ...out, reason: "bundle missing registration or changed since staging" };
    } else {
      if (rec.state === "pending") move("verified", "passed strict validation");
      if (action === "graduate") move("graduated", reason);
    }
    if (out.transitioned) save();
    return out;
  });
}
