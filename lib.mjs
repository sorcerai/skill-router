// Shared indexing/search logic for the skill library, used by the MCP server
// (server.mjs), OMP extension, CLI (bin/skill-router.mjs), router, and audit.
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export const DEFAULT_HOME = process.env.HOME ?? "/root";
export const SOURCE_RANK = { active: 0, core: 1, plugin: 2, vault: 3, project: 4 };
export const BODY_SCORE_CHARS = 12000;

export function currentHome(home) {
  return home ?? process.env.HOME ?? DEFAULT_HOME;
}

export function estimateTokens(text) {
  const s = String(text ?? "");
  return s ? Math.ceil(s.length / 4) : 0;
}

export function expandHomePath(p, home = currentHome()) {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

export function loadUserRouterConfig(home = currentHome()) {
  const cfgPath = path.join(home, ".config", "skill-router", "config.json");
  if (!existsSync(cfgPath)) return {};
  try {
    return JSON.parse(readFileSync(cfgPath, "utf8")) || {};
  } catch {
    return {};
  }
}

export function resolveRoots(home = currentHome(), cwd = null, extraRoots = []) {
  const cfg = loadUserRouterConfig(home);
  const roots = [];
  if (cwd) {
    roots.push({ dir: path.join(cwd, ".agents", "skills"), source: "project" });
    roots.push({ dir: path.join(cwd, ".claude", "skills"), source: "project" });
  }
  const configured = Array.isArray(cfg.roots) && cfg.roots.length ? cfg.roots : null;
  if (configured) {
    for (const r of configured) {
      if (r?.dir && r?.source) roots.push({ dir: expandHomePath(r.dir, home), source: r.source });
    }
  } else {
    roots.push(
      { dir: path.join(home, ".claude", "skills"), source: "active" },
      { dir: path.join(home, ".agents", "skills"), source: "core" },
      { dir: path.join(home, ".claude", "plugins"), source: "plugin" },
      { dir: path.join(home, ".skill-vault"), source: "vault" },
      { dir: path.join(home, ".claude", "skill-vault"), source: "vault" },
    );
  }
  for (const r of extraRoots) {
    if (typeof r === "string") roots.push({ dir: expandHomePath(r, home), source: "vault" });
    else if (r?.dir) roots.push({ dir: expandHomePath(r.dir, home), source: r.source || "vault" });
  }
  return roots;
}

// Legacy static defaults kept for existing callers/audit imports.
export const HOME = DEFAULT_HOME;
export const ROOTS = [
  { dir: path.join(DEFAULT_HOME, ".claude/skills"), source: "active" },
  { dir: path.join(DEFAULT_HOME, ".claude/plugins"), source: "plugin" },
  { dir: path.join(DEFAULT_HOME, ".claude/skill-vault"), source: "vault" },
];

export function slugify(name) {
  return String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function tokens(text) {
  return new Set((String(text ?? "").match(/[a-z0-9]+/gi) ?? []).map((t) => t.toLowerCase()));
}

export function termList(text) {
  return (String(text ?? "").match(/[a-z0-9]+/gi) ?? []).map((t) => t.toLowerCase());
}

// Filler words stripped on query-side only so weak callers still surface domain skills.
const STOPWORDS = new Set([
  "the", "a", "an", "my", "me", "i", "you", "your", "to", "for", "of", "in",
  "on", "with", "and", "or", "is", "are", "it", "this", "that", "how", "do",
  "does", "can", "want", "need", "help", "please", "make", "get", "set", "up",
  "use", "using", "when", "what", "which", "some", "more", "so", "at", "be",
  "run", "create", "build", "task", "agent", "skill", "skills",
]);

export function queryTokens(text) {
  const all = tokens(text);
  const filtered = new Set([...all].filter((t) => !STOPWORDS.has(t) && t.length > 1));
  return filtered.size > 0 ? filtered : all;
}

function parseListValue(rawVal, lines, startIndex) {
  let val = rawVal.trim();
  if (val.startsWith("[") && val.endsWith("]")) {
    return {
      value: val
        .slice(1, -1)
        .split(",")
        .map((x) => x.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean),
      nextIndex: startIndex,
    };
  }
  if (!val) {
    const items = [];
    let i = startIndex;
    while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
      items.push(lines[++i].replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, ""));
    }
    if (items.length) return { value: items, nextIndex: i };
  }
  return {
    value: val
      .split(",")
      .map((x) => x.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean),
    nextIndex: startIndex,
  };
}

const LIST_KEYS = new Set(["tags", "roles", "harnesses", "negative_triggers", "requires_tools"]);
const SCALAR_KEYS = new Set(["name", "description", "author", "license", "version", "user_invocable", "user-invocable"]);

export function parseFrontmatter(raw) {
  const out = {};
  if (!raw.startsWith("---")) return out;
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return out;
  // Include the last line break so a CRLF before the closing fence stays paired.
  const lines = raw.slice(3, end + 1).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (LIST_KEYS.has(key)) {
      const parsed = parseListValue(val, lines, i);
      out[key] = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (!SCALAR_KEYS.has(key)) continue;
    if (/^[>|][0-9+-]{0,2}$/.test(val)) {
      const parts = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        const next = lines[++i].trim();
        if (next) parts.push(next);
      }
      val = parts.join(" ");
    }
    out[key] = val.replace(/^["']|["']$/g, "");
  }
  return out;
}

export function fallbackDescription(body) {
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#")) return t.slice(0, 300);
  }
  return "";
}

export function isExcludedPluginPath(p) {
  const s = p.split(path.sep).join("/");
  return s.includes("/plugins/cache/") || s.includes("/plugins/marketplaces/");
}

export function isExcludedSkillPath(p) {
  const s = p.split(path.sep).join("/");
  return (
    s.includes("/.trash/") ||
    s.endsWith("/.trash") ||
    s.includes("/synced/") ||
    s.endsWith("/synced") ||
    s.includes("/.dagr/") ||
    s.includes("/.bak-") ||
    s.includes("/plugins/cache/") ||
    s.includes("/plugins/marketplaces/")
  );
}

function isInsideAnyBase(targetReal, baseRealPaths) {
  return baseRealPaths.some((base) => targetReal === base || targetReal.startsWith(`${base}${path.sep}`));
}

export async function findSkillFiles(dir, exclude = isExcludedSkillPath, seen = new Set(), allowedBases = null) {
  const results = [];
  let realDir;
  try {
    realDir = await realpath(dir);
  } catch {
    return results;
  }
  if (exclude && exclude(realDir)) return results;
  if (allowedBases && !isInsideAnyBase(realDir, allowedBases)) return results;
  if (seen.has(realDir)) return results;
  seen.add(realDir);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (exclude && exclude(full)) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      isDir = (await stat(full).catch(() => null))?.isDirectory() ?? false;
    }
    if (isDir) {
      results.push(...(await findSkillFiles(full, exclude, seen, allowedBases)));
    } else if (entry.name === "SKILL.md") {
      const realFile = await realpath(full).catch(() => null);
      if (!realFile) continue;
      if (exclude && exclude(realFile)) continue;
      if (allowedBases && !isInsideAnyBase(realFile, allowedBases)) continue;
      results.push(full);
    }
  }
  return results;
}

export async function loadSkill(filePath, source) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const fm = parseFrontmatter(raw);
  const bodyStart = raw.startsWith("---") ? raw.indexOf("\n---", 3) + 4 : 0;
  const body = raw.slice(Math.max(bodyStart, 0));
  const name = fm.name || path.basename(path.dirname(filePath));
  const description = fm.description || fallbackDescription(body);
  const realPath = await realpath(filePath).catch(() => filePath);
  return {
    id: slugify(name),
    name,
    description,
    tags: Array.isArray(fm.tags) ? fm.tags : [],
    roles: Array.isArray(fm.roles) ? fm.roles : [],
    harnesses: Array.isArray(fm.harnesses) ? fm.harnesses : [],
    negativeTriggers: Array.isArray(fm.negative_triggers) ? fm.negative_triggers : [],
    requiresTools: Array.isArray(fm.requires_tools) ? fm.requires_tools : [],
    source,
    path: filePath,
    realPath,
    descriptionTokens: estimateTokens(description),
    bodyTokens: estimateTokens(body),
    bodyForScoring: body.slice(0, BODY_SCORE_CHARS),
  };
}

let index = new Map();

export function getIndex() {
  return index;
}

function buildAllowedRealBases(home, roots, cwd) {
  const candidates = [
    ...roots.map((r) => r.dir),
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".skill-vault"),
    path.join(home, ".claude", "skill-vault"),
    path.join(home, "repos", "skill-vault"),
    ...(cwd ? [cwd] : []),
  ];
  const bases = new Set();
  for (const c of candidates) {
    if (!c) continue;
    try {
      bases.add(realpathSync(c));
    } catch {
      bases.add(path.resolve(c));
    }
  }
  return [...bases];
}

export async function buildIndex(options = {}) {
  const home = currentHome(options.home);
  const cwd = options.cwd || null;
  const roots = options.roots || resolveRoots(home, cwd, options.extraRoots || []);
  const allowedBases = options.unrestrictedSymlinks ? null : buildAllowedRealBases(home, roots, cwd);

  const counts = { project: 0, active: 0, core: 0, plugin: 0, vault: 0, shadowed: 0 };
  const byId = new Map();
  const seenRealFiles = new Set();

  for (const { dir, source } of roots) {
    const exclude = (p) => isExcludedSkillPath(p) || (source === "plugin" && isExcludedPluginPath(p));
    const files = await findSkillFiles(dir, exclude, new Set(), allowedBases);
    for (const file of files) {
      const item = await loadSkill(file, source);
      if (!item) continue;

      // Avoid double-counting the exact same physical file reached via .claude/skills -> .agents/skills.
      if (seenRealFiles.has(item.realPath) && (source === "core" || source === "active")) {
        continue;
      }
      seenRealFiles.add(item.realPath);

      counts[source] = (counts[source] || 0) + 1;
      const existing = byId.get(item.id);
      if (!existing) {
        item.shadowedBy = [];
        byId.set(item.id, item);
        continue;
      }
      const rankExisting = SOURCE_RANK[existing.source] ?? 99;
      const rankIncoming = SOURCE_RANK[item.source] ?? 99;
      const existingWins = rankExisting <= rankIncoming;
      const winner = existingWins ? existing : item;
      const loser = existingWins ? item : existing;
      winner.shadowedBy = [...(existing.shadowedBy ?? []), loser.path].filter(
        (p, i, arr) => arr.indexOf(p) === i,
      );
      counts.shadowed++;
      byId.set(item.id, winner);
    }
  }
  index = byId;
  return counts;
}

export function scoreItem(item, qTokens, queryText) {
  const haystackText = [item.name, item.description, ...(item.tags || []), item.bodyForScoring]
    .join("\n")
    .toLowerCase();
  const haystackTokens = tokens(haystackText);
  let overlap = 0;
  for (const t of qTokens) if (haystackTokens.has(t)) overlap++;
  let score = overlap;
  if (queryText && haystackText.includes(queryText)) score += 5;
  const nameLower = item.name.toLowerCase();
  const descLower = item.description.toLowerCase();
  const nameFragments = nameLower.split(/[^a-z0-9]+/).filter((n) => n.length >= 3);
  for (const t of qTokens) {
    if (nameLower.includes(t)) score += 3;
    else if (nameFragments.some((n) => t.includes(n))) score += 2;
    if (descLower.includes(t)) score += 1.5;
  }
  if (score === 0) return 0;
  return score + 1 / Math.sqrt(Math.max(haystackTokens.size, 1));
}

export function search(query, limit, items = index.values()) {
  const queryText = String(query ?? "").toLowerCase().trim();
  const qTokens = queryTokens(queryText);
  const results = [];
  for (const item of items) {
    const score = scoreItem(item, qTokens, queryText);
    if (score > 0) {
      results.push({
        id: item.id,
        name: item.name,
        description: item.description,
        source: item.source,
        path: item.path,
        score,
      });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

// Shared front-end helpers used by MCP server and OMP extension.
export function searchWithFallback(query, limit) {
  const capped = Math.min(Math.max(Number(limit) || 5, 1), 20);
  const results = search(String(query ?? ""), capped);
  if (results.length > 0) return results;
  return { message: "No matches. Try broader or different terms.", totalIndexed: index.size };
}

export async function loadSkillById(wanted) {
  const id = String(wanted ?? "");
  const lower = id.toLowerCase();
  const item =
    index.get(slugify(id)) ?? [...index.values()].find((i) => i.name.toLowerCase() === lower);
  if (!item) return { error: `Unknown skill id "${id}".`, closest: closestIds(id, 5) };
  let siblings = [];
  try {
    siblings = (await readdir(path.dirname(item.path))).filter((f) => f !== "SKILL.md");
  } catch {
    // directory vanished between index and load
  }
  let content;
  try {
    content = await readFile(item.path, "utf8");
  } catch {
    return {
      error: `Skill file unreadable at ${item.path} (moved or deleted since indexing). Run skill_reindex and search again.`,
    };
  }
  return { id: item.id, name: item.name, path: item.path, siblings, content };
}

export function closestIds(query, n) {
  const qTokens = queryTokens(String(query ?? "").toLowerCase());
  const scored = [...index.values()].map((item) => ({
    id: item.id,
    score: scoreItem(item, qTokens, String(query ?? "").toLowerCase()),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, n).map((s) => s.id);
}
