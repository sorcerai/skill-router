// Doc reachability, `(review YYYY-MM)` staleness, and `receipts.md` audit.
// Adapted from phuryn/product-engineering (MIT License, Copyright (c) 2026 Pawel Huryn)
// tools/validate.py, check_reachable.py, and check_budgets.py, with fixes for:
//   1. stripping `:line` / `:start-end` suffixes before path resolution,
//   2. ignoring links/backticks inside fenced code blocks (``` / ~~~),
//   3. flagging `(review YYYY-MM)` when `YYYY-MM <= currentMonth`.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isExcludedSkillPath } from "./lib.mjs";

const LINK_RE = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const TICK_RE = /`([^`\n]+)`/g;
const IMPORT_RE = /(?:^|\s)@([\w./-]+\.md)\b/gm;
const REVIEW_RE = /\(review\s+(\d{4})-(\d{2})\)/gi;
const BOLD_RE = /\*\*(.+?)\*\*/g;

const INDEX_NAMES = ["README.md", "SKILL.md", "INDEX.md", "index.md"];
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "venv"]);

export function currentYearMonth(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/**
 * Replace lines inside fenced code blocks (``` or ~~~) with empty strings
 * while preserving line count and line numbers.
 */
export function stripFencedCodeBlocks(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const open = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (open) {
        const marker = open[1];
        const char = marker[0];
        const rest = open[2] ?? "";
        // CommonMark: backtick fence info strings cannot contain backticks.
        if (!(char === "`" && rest.includes("`"))) {
          inFence = true;
          fenceChar = char;
          fenceLen = marker.length;
          out.push("");
          continue;
        }
      }
      out.push(line);
    } else {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      out.push("");
    }
  }
  return out.join("\n");
}

export function extractCandidateRefs(markdown) {
  const cleaned = stripFencedCodeBlocks(markdown);
  const refs = [];
  for (const m of cleaned.matchAll(LINK_RE)) refs.push(m[1]);
  for (const m of cleaned.matchAll(TICK_RE)) {
    const trimmed = m[1].trim();
    if (trimmed) refs.push(trimmed.split(/\s+/)[0]);
  }
  for (const m of cleaned.matchAll(IMPORT_RE)) refs.push(m[1]);
  return refs;
}

export function normalizeRefPath(raw) {
  let ref = String(raw ?? "")
    .split("#", 1)[0]
    .split("?", 1)[0]
    .trim()
    .replace(/^[,;:.)("']+/, "")
    .replace(/[,;:.)("']+$/, "");
  if (!ref || ref.includes("://") || ref.startsWith("mailto:") || ref.includes("<") || ref.includes("*")) {
    return "";
  }
  // Strip trailing :line, :start-end, or :line:col suffixes before resolving paths.
  ref = ref.replace(/:(\d+(?:[:-]\d+)*)$/, "");
  return ref;
}

function isInsideRoot(targetReal, rootReal) {
  return targetReal === rootReal || targetReal.startsWith(`${rootReal}${path.sep}`);
}

export function resolveDocTarget(raw, hereDir, rootReal) {
  const ref = normalizeRefPath(raw);
  if (!ref) return [];

  let relRef = ref;
  let bases;
  if (ref.startsWith("/")) {
    relRef = ref.replace(/^\/+/, "");
    bases = [rootReal];
  } else {
    bases = [hereDir, rootReal];
  }
  if (!relRef) return [];

  const out = [];
  for (const base of bases) {
    const candidate = path.resolve(base, relRef);
    let targetReal;
    try {
      targetReal = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isInsideRoot(targetReal, rootReal)) continue;

    let st;
    try {
      st = statSync(targetReal);
    } catch {
      continue;
    }
    if (st.isFile()) {
      out.push(targetReal);
      break;
    }
    if (st.isDirectory()) {
      const indexFiles = [];
      for (const name of INDEX_NAMES) {
        const idx = path.join(targetReal, name);
        try {
          const idxReal = realpathSync(idx);
          if (isInsideRoot(idxReal, rootReal) && statSync(idxReal).isFile()) {
            indexFiles.push(idxReal);
          }
        } catch {
          // ignore missing index candidate
        }
      }
      if (indexFiles.length > 0) {
        out.push(...indexFiles);
      } else {
        const mdFiles = readdirSync(targetReal, { withFileTypes: true })
          .filter((d) => d.name.toLowerCase().endsWith(".md"))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((d) => {
            try {
              const r = realpathSync(path.join(targetReal, d.name));
              return isInsideRoot(r, rootReal) && statSync(r).isFile() ? r : null;
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        out.push(...mdFiles);
      }
      break;
    }
  }
  return out;
}

export function findStaleReviews(markdown, relPath, currentMonth = currentYearMonth()) {
  const cleaned = stripFencedCodeBlocks(markdown);
  const lines = cleaned.split("\n");
  const stale = [];
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(REVIEW_RE)) {
      const ym = `${m[1]}-${m[2]}`;
      if (ym <= currentMonth) {
        stale.push({
          file: relPath,
          line: i + 1,
          reviewMonth: ym,
          currentMonth,
          tag: m[0],
        });
      }
    }
  }
  return stale;
}

function globToRegExp(glob) {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 3;
      } else {
        re += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      re += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

function collectMarkdownFiles(dir, rootReal, excludes, out = [], seenDirs = new Set()) {
  let realDir;
  try {
    realDir = realpathSync(dir);
  } catch {
    return out;
  }
  if (!isInsideRoot(realDir, rootReal) || seenDirs.has(realDir)) return out;
  seenDirs.add(realDir);

  let entries;
  try {
    entries = readdirSync(realDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(realDir, entry.name);
    if (isExcludedSkillPath(full)) continue;
    let targetReal;
    try {
      targetReal = realpathSync(full);
    } catch {
      continue;
    }
    if (!isInsideRoot(targetReal, rootReal)) continue;
    let st;
    try {
      st = statSync(targetReal);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectMarkdownFiles(targetReal, rootReal, excludes, out, seenDirs);
    } else if (st.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const rel = path.relative(rootReal, targetReal).split(path.sep).join("/");
      if (excludes.some((re) => re.test(rel))) continue;
      out.push(targetReal);
    }
  }
  return out;
}

function collectFilesNamed(dir, rootReal, targetName, excludes, out = [], seenDirs = new Set()) {
  let realDir;
  try {
    realDir = realpathSync(dir);
  } catch {
    return out;
  }
  if (!isInsideRoot(realDir, rootReal) || seenDirs.has(realDir)) return out;
  seenDirs.add(realDir);

  let entries;
  try {
    entries = readdirSync(realDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(realDir, entry.name);
    if (isExcludedSkillPath(full)) continue;
    let targetReal;
    try {
      targetReal = realpathSync(full);
    } catch {
      continue;
    }
    if (!isInsideRoot(targetReal, rootReal)) continue;
    let st;
    try {
      st = statSync(targetReal);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectFilesNamed(targetReal, rootReal, targetName, excludes, out, seenDirs);
    } else if (st.isFile() && entry.name === targetName) {
      const rel = path.relative(rootReal, targetReal).split(path.sep).join("/");
      if (excludes.some((re) => re.test(rel))) continue;
      out.push(targetReal);
    }
  }
  return out;
}

export function auditReceipts(rootDir, options = {}) {
  const rootReal = realpathSync(path.resolve(rootDir));
  const excludes = (options.excludes || []).map(globToRegExp);
  const receiptFiles = collectFilesNamed(rootReal, rootReal, "receipts.md", excludes);
  const issues = [];

  for (const receiptFile of receiptFiles) {
    const dir = path.dirname(receiptFile);
    const receiptRel = path.relative(rootReal, receiptFile).split(path.sep).join("/");
    const docPaths = [];

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "receipts.md") continue;
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        docPaths.push(path.join(dir, entry.name));
      }
    }
    for (const refDirName of ["references", "reference"]) {
      const refDir = path.join(dir, refDirName);
      if (existsSync(refDir)) {
        for (const entry of readdirSync(refDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
            docPaths.push(path.join(refDir, entry.name));
          }
        }
      }
    }

    const boldRules = new Set();
    for (const dp of docPaths) {
      const content = stripFencedCodeBlocks(readFileSync(dp, "utf8"));
      for (const m of content.matchAll(BOLD_RE)) {
        boldRules.add(m[1].trim());
      }
    }

    const lines = readFileSync(receiptFile, "utf8").split(/\r?\n/);
    const sections = [];
    let current = null;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^##\s+(.+)$/);
      if (m) {
        if (current) sections.push(current);
        current = { heading: m[1].trim(), line: i + 1, entries: [] };
      } else if (current) {
        const trimmed = lines[i].trim();
        if (trimmed) current.entries.push(trimmed);
      }
    }
    if (current) sections.push(current);

    if (sections.length === 0) {
      issues.push({
        file: receiptRel,
        line: 1,
        kind: "empty-receipts",
        message: "receipts.md has no ## rule headings",
      });
      continue;
    }

    for (const sec of sections) {
      if (!boldRules.has(sec.heading)) {
        issues.push({
          file: receiptRel,
          line: sec.line,
          kind: "unmatched-heading",
          heading: sec.heading,
          message: `heading ${JSON.stringify(sec.heading)} is not a bold rule in sibling docs or references`,
        });
      }
      if (sec.entries.length === 0) {
        issues.push({
          file: receiptRel,
          line: sec.line,
          kind: "empty-section",
          heading: sec.heading,
          message: `heading ${JSON.stringify(sec.heading)} has no receipt entries`,
        });
      }
    }
  }

  return { checkedFiles: receiptFiles.length, issues };
}

export function auditDocs(rootDir, options = {}) {
  const absRoot = path.resolve(rootDir || ".");
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    return {
      ok: false,
      root: absRoot,
      entries: [],
      scopes: [],
      scopedCount: 0,
      reachableCount: 0,
      unreachable: [],
      staleReviews: [],
      receipts: null,
      errors: [`not a directory: ${absRoot}`],
    };
  }
  const rootReal = realpathSync(absRoot);
  const entryNames = options.entries?.length ? options.entries : ["AGENTS.md", "CLAUDE.md"];
  const entries = [];
  for (const name of entryNames) {
    const p = path.resolve(rootReal, name);
    try {
      const r = realpathSync(p);
      if (isInsideRoot(r, rootReal) && statSync(r).isFile()) entries.push(r);
    } catch {
      // entry optional unless none found
    }
  }

  const excludes = (options.excludes || []).map(globToRegExp);
  const scopes = options.scopes?.length
    ? options.scopes
    : ["docs", "knowledge"].filter((s) => existsSync(path.join(rootReal, s)));
  const currentMonth = options.today || currentYearMonth();

  const errors = [];
  if (entries.length === 0 && !options.receipts) {
    errors.push(`no entry file found among ${entryNames.join(", ")} in ${rootReal}`);
  }
  if (scopes.length === 0 && !options.why && !options.receipts) {
    errors.push("no scope: pass --scope <dir> (no docs/ or knowledge/ found)");
  }

  // BFS reachability walk
  const reached = new Map(entries.map((e) => [e, null]));
  const queue = [...entries];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current.toLowerCase().endsWith(".md")) continue;
    let text;
    try {
      text = readFileSync(current, "utf8");
    } catch {
      continue;
    }
    for (const raw of extractCandidateRefs(text)) {
      for (const target of resolveDocTarget(raw, path.dirname(current), rootReal)) {
        if (!reached.has(target)) {
          reached.set(target, current);
          queue.push(target);
        }
      }
    }
  }

  if (options.why) {
    const targetCandidate = path.resolve(rootReal, options.why);
    let targetReal = targetCandidate;
    try {
      targetReal = realpathSync(targetCandidate);
    } catch {
      // keep resolved path for error message
    }
    if (reached.has(targetReal)) {
      const steps = [];
      let cur = targetReal;
      while (cur !== null && cur !== undefined) {
        steps.push(path.relative(rootReal, cur).split(path.sep).join("/"));
        cur = reached.get(cur);
      }
      return {
        ok: true,
        root: rootReal,
        why: options.why,
        chain: steps.join(" <- "),
        entries: entries.map((e) => path.relative(rootReal, e).split(path.sep).join("/")),
        errors: [],
      };
    }
    return {
      ok: false,
      root: rootReal,
      why: options.why,
      chain: null,
      entries: entries.map((e) => path.relative(rootReal, e).split(path.sep).join("/")),
      errors: [`${options.why}: not reached from ${entryNames.join(", ")}`],
    };
  }

  const scopedSet = new Set();
  for (const s of scopes) {
    const base = path.resolve(rootReal, s);
    if (!existsSync(base)) continue;
    for (const f of collectMarkdownFiles(base, rootReal, excludes)) {
      scopedSet.add(f);
    }
  }
  const scopedFiles = [...scopedSet].sort();
  const unreachable = scopedFiles
    .filter((f) => !reached.has(f))
    .map((f) => path.relative(rootReal, f).split(path.sep).join("/"));

  // Check `(review YYYY-MM)` staleness across entries + all scoped files
  const reviewScanSet = new Set([...entries, ...scopedFiles]);
  const staleReviews = [];
  for (const f of [...reviewScanSet].sort()) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    const rel = path.relative(rootReal, f).split(path.sep).join("/");
    staleReviews.push(...findStaleReviews(text, rel, currentMonth));
  }

  const receipts = options.receipts ? auditReceipts(rootReal, { excludes: options.excludes }) : null;
  const receiptIssueCount = receipts ? receipts.issues.length : 0;

  return {
    ok: errors.length === 0 && unreachable.length === 0 && staleReviews.length === 0 && receiptIssueCount === 0,
    root: rootReal,
    currentMonth,
    entries: entries.map((e) => path.relative(rootReal, e).split(path.sep).join("/")),
    scopes,
    scopedCount: scopedFiles.length,
    reachableCount: scopedFiles.length - unreachable.length,
    unreachable,
    staleReviews,
    receipts,
    errors,
  };
}
