// Conditional instruction fragments: subdirectory GOTCHAS.md / AGENTS.local.md (scoped to their
// directory prefix) and rules under .agents/rules/ or .claude/rules/ whose frontmatter carries
// `paths:` (glob/prefix patterns) and/or `task_match:` (case-insensitive keywords) plus optional
// `pin: true`. matchConditionalContext emits a compact pinned-first manifest bounded by a byte
// budget so it can be re-injected verbatim after a context compaction.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", "target", ".venv", "dist", "vendor", "third_party"]);
const LOCAL_FILES = new Set(["GOTCHAS.md", "AGENTS.local.md"]);
const RULE_DIRS = [".agents/rules", ".claude/rules"];
const TRUNCATED_MARK = "\n[... truncated ...]";
const MARK_BYTES = Buffer.byteLength(TRUNCATED_MARK, "utf8");
const SHORT_MARK = "..."; // used when fewer than MARK_BYTES remain
const unquote = (s) => s.replace(/^["']|["']$/g, "");

// Inline `[a, b]` or block `- a` / `- b` list (indented or indentationless), starting at line i (the `key:` line).
function parseList(val, lines, i) {
  if (val.startsWith("[")) {
    return { items: val.replace(/^\[|\]$/g, "").split(",").map((s) => unquote(s.trim())).filter(Boolean), nextIndex: i };
  }
  const items = [];
  while (i + 1 < lines.length) {
    const m = lines[i + 1].match(/^\s*-\s+(.+?)\s*$/);
    if (!m) break;
    items.push(unquote(m[1]));
    i++;
  }
  return { items, nextIndex: i };
}

// Minimal frontmatter reader for rule files; null unless `paths:` or `task_match:` is present.
function parseRuleFrontmatter(raw) {
  const text = raw.replace(/\r\n/g, "\n"); // CRLF and LF files parse identically
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return null;
  const lines = text.slice(3, end).split("\n");
  const fm = { paths: [], taskMatch: [], pin: false, body: text.slice(end + 4).replace(/^\n/, "") };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    const [, key, rawVal] = m;
    if (key === "paths" || key === "task_match") {
      const parsed = parseList(rawVal.trim(), lines, i);
      fm[key === "paths" ? "paths" : "taskMatch"] = parsed.items;
      i = parsed.nextIndex;
    } else if (key === "pin") {
      fm.pin = /^true$/i.test(rawVal.trim());
    }
  }
  return fm.paths.length || fm.taskMatch.length ? fm : null;
}

// Glob → RegExp: `**/` matches zero or more complete directory segments; a trailing `/**` covers
// everything below; `*` and `?` stay within one segment.
function globToRegExp(pat) {
  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*" && pat[i + 1] === "*") {
      if (pat[i + 2] === "/") {
        re += "(?:[^/]+/)*";
        i += 2;
      } else {
        re += ".*";
        i++;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// Without glob chars a pattern is a file/dir prefix; a slash-less glob (e.g. `*.ts`) also matches the basename.
function matchPattern(pat, file) {
  if (!/[*?]/.test(pat)) {
    const p = pat.replace(/\/+$/, "");
    return file === p || file.startsWith(`${p}/`);
  }
  const re = globToRegExp(pat);
  return re.test(file) || (!pat.includes("/") && re.test(path.posix.basename(file)));
}

// Cut at a Unicode code-point boundary so a surrogate pair is never split.
function truncateToBytes(text, maxBytes) {
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

function walk(dir, realRoot, rel, out, rulesOnly) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (rel && (err.code === "EACCES" || err.code === "EPERM" || err.code === "ENOENT")) return;
    throw err;
  }
  if (rel && entries.some((e) => e.name === ".git")) return;
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    // Task-only callers (including pack) cannot match directory-scoped files.
    if (rulesOnly && !RULE_DIRS.some((d) => d === relPath || d.startsWith(relPath + "/") || relPath.startsWith(d + "/"))) continue;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(abs, realRoot, relPath, out, rulesOnly);
      continue;
    }
    if (!(e.isFile() || e.isSymbolicLink())) continue;
    let real;
    try {
      real = realpathSync(abs);
      if (!statSync(real).isFile()) continue; // symlinked directories are not traversed
    } catch {
      continue; // inaccessible or missing target
    }
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) continue; // symlink escaping the project root
    out.push({ abs: real, relPath });
  }
}

/**
 * Collect conditional fragments under rootDir:
 *  - kind "local": subdirectory GOTCHAS.md / AGENTS.local.md, scoped to `prefix` (their directory);
 *  - kind "rule":  markdown under .agents/rules/ or .claude/rules/ with `paths:`/`task_match:`.
 * Symlink targets outside the resolved root are ignored.
 */
export function discoverConditionalFragments(rootDir, { rulesOnly = false } = {}) {
  const realRoot = realpathSync(rootDir);
  const files = [];
  walk(rootDir, realRoot, "", files, rulesOnly);
  const frags = [];
  for (const { abs, relPath } of files) {
    const dir = path.posix.dirname(relPath);
    const name = path.posix.basename(relPath);
    if (LOCAL_FILES.has(name) && dir !== ".") {
      if (rulesOnly) continue;
      frags.push({
        id: relPath,
        path: relPath,
        kind: "local",
        prefix: dir,
        paths: [],
        taskMatch: [],
        pin: false,
        content: readFileSync(abs, "utf8"),
      });
    } else if (name.endsWith(".md") && RULE_DIRS.some((d) => dir === d || dir.startsWith(`${d}/`))) {
      const fm = parseRuleFrontmatter(readFileSync(abs, "utf8"));
      if (fm) {
        frags.push({ id: relPath, path: relPath, kind: "rule", prefix: null, paths: fm.paths, taskMatch: fm.taskMatch, pin: fm.pin, content: fm.body });
      }
    }
  }
  return frags;
}

// Specificity tuple, compared left to right, higher wins: rule class first
// (3=exact, 2=nonrecursive glob, 1=recursive globstar, 0=keyword), then within-class
// tie-breakers (literalSegments, fewer wildcards, literalChars).
const KEYWORD_SPEC = [0, 0, 0, 0];
function specificity(pat) {
  let wildcardCount = 0;
  let literalChars = 0;
  let hasGlobstar = false;
  for (let i = 0; i < pat.length; i++) {
    if (pat[i] === "*") {
      wildcardCount++;
      if (pat[i + 1] === "*") {
        i++;
        hasGlobstar = true;
      }
    } else if (pat[i] === "?") wildcardCount++;
    else literalChars++;
  }
  const ruleClass = wildcardCount === 0 ? 3 : hasGlobstar ? 1 : 2;
  const literalSegments = pat.split("/").filter((s) => /[^*?]/.test(s)).length;
  return [ruleClass, literalSegments, -wildcardCount, literalChars];
}
// Sort comparator: negative when a is the more specific tuple.
function compareSpecificity(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i];
  return 0;
}

/**
 * Match fragments against the current context. Returns { matched, totalBytes, truncated } where
 * matched is sorted pinned-first, then most-specific path first, and is bounded by maxBytes without
 * splitting a fragment unless the first one alone exceeds the budget (then it is truncated with a marker
 * that fits, or omitted when not even "..." fits).
 */
export function matchConditionalContext({ rootDir, files = [], task = "", stackProfile = "", maxBytes = 8192 }) {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new TypeError("maxBytes must be a nonnegative integer");
  const normFiles = files.map((f) => String(f).replace(/^\.\//, ""));
  const taskText = String(task ?? "").toLowerCase();
  const stackText = String(stackProfile ?? "").toLowerCase();
  const hits = [];
  for (const frag of discoverConditionalFragments(rootDir, { rulesOnly: !normFiles.length })) {
    let reason = null;
    let spec = 0;
    if (frag.kind === "local") {
      if (normFiles.some((f) => f === frag.prefix || f.startsWith(`${frag.prefix}/`))) {
        reason = `dir:${frag.prefix}/`;
        spec = specificity(frag.prefix);
      }
    } else {
      // Rank by the MOST specific matching pattern, independent of list order.
      let best = null;
      let bestSpec = null;
      for (const p of frag.paths) {
        if (normFiles.some((f) => matchPattern(p, f))) {
          const s = specificity(p);
          if (!best || compareSpecificity(s, bestSpec) < 0) {
            best = p;
            bestSpec = s;
          }
        }
      }
      if (best) {
        reason = `path:${best}`;
        spec = bestSpec;
      } else {
        const kw = frag.taskMatch.find((k) => taskText.includes(k.toLowerCase()));
        if (kw) reason = `task:${kw}`;
        else if (stackText) {
          const stackKw = frag.taskMatch.find((k) => stackText.includes(k.toLowerCase()));
          if (stackKw) reason = `stack:${stackKw}`;
        }
        spec = KEYWORD_SPEC;
      }
    }
    if (reason) hits.push({ frag, reason, spec });
  }
  hits.sort((a, b) => Number(b.frag.pin) - Number(a.frag.pin) || compareSpecificity(a.spec, b.spec) || a.frag.path.localeCompare(b.frag.path));

  const matched = [];
  let totalBytes = 0;
  let truncated = false;
  for (const h of hits) {
    let content = h.frag.content;
    let bytes = Buffer.byteLength(content, "utf8");
    if (totalBytes + bytes > maxBytes) {
      truncated = true;
      const room = maxBytes - totalBytes;
      if (matched.length) break; // never split a fragment unless it is the only one
      // Never emit partial text without a marker: full marker, else short marker, else omit the fragment (so totalBytes <= maxBytes).
      if (room >= MARK_BYTES) content = truncateToBytes(content, room - MARK_BYTES) + TRUNCATED_MARK;
      else if (room >= SHORT_MARK.length) content = truncateToBytes(content, room - SHORT_MARK.length) + SHORT_MARK;
      else break;
      bytes = Buffer.byteLength(content, "utf8");
    }
    matched.push({ id: h.frag.id, path: h.frag.path, reason: h.reason, pinned: h.frag.pin, content, bytes });
    totalBytes += bytes;
  }
  return { matched, totalBytes, truncated };
}
