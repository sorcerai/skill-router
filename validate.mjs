// Structural, quality, and security admission gate for skills.
// Structural checks align with ~/repos/skill-kit/.github/workflows/validate-skills.yml;
// quality scoring follows larsroettig/skillspector-quality heuristics (MIT);
// security scanning combines fast static patterns with optional NVIDIA/SkillSpector CLI.
import { lstatSync, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { estimateTokens, parseFrontmatter, slugify } from "./lib.mjs";

const execFileAsync = promisify(execFile);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const SECRET_PATTERNS = [
  { name: "OpenAI-style key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "GitHub PAT", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "Bearer token literal", re: /Bearer\s+[A-Za-z0-9._-]{24,}/ },
  { name: "Slack webhook or token", re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/ },
];

const STATIC_DANGER_PATTERNS = [
  { name: "Remote script pipe to shell", re: /\b(?:curl|wget)\b[^\n|]{0,180}\|\s*(?:sh|bash|zsh)\b/i },
  { name: "Prompt injection override", re: /\bignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions?\b/i },
  { name: "Stop-hook verification bypass", re: /(?:touch|write|echo\b[^\n]*>)\s*[^\n]*verify-completed\.flag/i },
  { name: "Encoded shell payload", re: /echo\s+["']?[A-Za-z0-9+/=]{32,}["']?\s*\|\s*base64\s+-d\s*\|\s*(?:sh|bash)/i },
];

const BLOCKING_SPECT_CATEGORIES = new Set([
  "Prompt Injection",
  "Data Exfiltration",
  "Secrets Exposure",
  "Credentials",
  "MCP Tool Poisoning",
  "Privilege Escalation",
  "Rogue Agent",
  "Supply Chain",
  "System Prompt Leakage",
  "Memory Poisoning",
]);

function augmentedEnv() {
  const home = process.env.HOME || os.homedir();
  const extra = [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return { ...process.env, PATH: [...extra, process.env.PATH || ""].filter(Boolean).join(":") };
}

function collectFiles(rootDir, out = [], symlinks = [], baseReal = rootDir) {
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) {
      symlinks.push((path.relative(baseReal, full) || entry.name).replace(/\\/g, "/"));
      continue;
    }
    if (entry.isDirectory()) collectFiles(full, out, symlinks, baseReal);
    else if (entry.isFile()) out.push(full);
  }
  return { files: out, symlinks };
}

export function scoreQuality(skillDir, fm, body) {
  let score = 0;
  const breakdown = { trigger: 0, structure: 0, verification: 0, boundaries: 0 };
  const desc = String(fm.description || "");
  const bodyWords = (body.match(/\S+/g) || []).length;

  if (/\b(?:use\s+when|trigger\s+on|use\s+for|invoke|when\s+asked|activate)\b/i.test(desc) || desc.length >= 40) {
    breakdown.trigger = 25;
  } else if (desc.length >= 15) {
    breakdown.trigger = 12;
  }

  const hasHeadings = /^##?\s+\S/m.test(body);
  if (hasHeadings && bodyWords >= 25 && bodyWords <= 3500) {
    breakdown.structure = 25;
  } else if (bodyWords >= 12) {
    breakdown.structure = 12;
  }

  if (/\b(?:verify|check|test|assert|validate|run)\b/i.test(body) || /```/.test(body)) {
    breakdown.verification = 25;
  }

  if (/\b(?:never|do\s+not|don't|must\s+not|avoid|only\s+when)\b/i.test(body) || existsSync(path.join(skillDir, "references"))) {
    breakdown.boundaries = 25;
  }

  score = breakdown.trigger + breakdown.structure + breakdown.verification + breakdown.boundaries;
  return { score, breakdown };
}

export async function runSkillSpector(skillDir, { timeoutMs = 45_000 } = {}) {
  let target;
  try {
    target = realpathSync(skillDir);
  } catch (err) {
    return { available: false, error: `Cannot resolve realpath: ${err.message}` };
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      "skillspector",
      ["scan", target, "--no-llm", "--format", "json"],
      { env: augmentedEnv(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
    );
    const jsonStart = stdout.indexOf("{");
    if (jsonStart === -1) {
      return { available: true, error: `Unexpected non-JSON skillspector output: ${(stderr || stdout).slice(0, 200)}` };
    }
    const parsed = JSON.parse(stdout.slice(jsonStart));
    return { available: true, report: parsed };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { available: false, error: "skillspector binary not installed on PATH" };
    }
    const combined = `${err.stdout || ""}${err.stderr || ""}`;
    const jsonStart = combined.indexOf("{");
    if (jsonStart !== -1) {
      try {
        return { available: true, report: JSON.parse(combined.slice(jsonStart)) };
      } catch {
        // fall through to error return
      }
    }
    return { available: true, error: err.message };
  }
}

export async function validateSkillDir(skillDir, options = {}) {
  const {
    runSecurity = false,
    strictSecurity = Boolean(runSecurity),
    allowSymlinkedEntry = false,
    qualityFloor = 25,
    maxDescriptionWords = 160,
  } = options;

  const errors = [];
  const warnings = [];
  const absDir = path.resolve(skillDir);
  const dirName = path.basename(absDir);
  const skillFile = path.join(absDir, "SKILL.md");

  if (!existsSync(absDir)) {
    return { ok: false, dir: absDir, errors: ["directory does not exist"], warnings, qualityScore: 0, security: null };
  }
  if (!existsSync(skillFile)) {
    return { ok: false, dir: absDir, errors: ["missing SKILL.md"], warnings, qualityScore: 0, security: null };
  }

  const stat = lstatSync(skillFile);
  if (!allowSymlinkedEntry && stat.isSymbolicLink()) {
    errors.push("SKILL.md must be a regular file, not a symlink");
  }

  const raw = readFileSync(skillFile, "utf8");
  const lines = raw.split("\n");
  if (lines[0]?.trim() !== "---") {
    errors.push("missing YAML frontmatter opener (---)");
  } else if (!lines.slice(1).some((l) => l.trim() === "---")) {
    errors.push("missing YAML frontmatter closer (---)");
  }

  const fm = parseFrontmatter(raw);
  if (!fm.name) {
    errors.push("frontmatter missing required `name`");
  } else if (/[/\\]|\.\./.test(fm.name) || fm.name === "." || fm.name === "..") {
    errors.push(`unsafe frontmatter name ${JSON.stringify(fm.name)}: path separators or traversal prohibited`);
  } else {
    if (!SLUG_RE.test(fm.name) && slugify(fm.name) !== dirName.toLowerCase()) {
      warnings.push(`frontmatter name ${JSON.stringify(fm.name)} should be kebab-case`);
    }
    if (fm.name !== dirName && slugify(fm.name) !== slugify(dirName)) {
      errors.push(`name (${fm.name}) must match directory (${dirName})`);
    }
  }

  if (!fm.description || !String(fm.description).trim()) {
    errors.push("frontmatter missing non-empty `description`");
  } else {
    const words = String(fm.description).trim().split(/\s+/).length;
    if (words > maxDescriptionWords) {
      errors.push(`description too long (${words} words > ${maxDescriptionWords})`);
    } else if (words > 120) {
      warnings.push(`verbose description (${words} words; target <= 120 words, ${estimateTokens(fm.description)} tok)`);
    }
  }

  const bodyStart = raw.startsWith("---") ? raw.indexOf("\n---", 3) + 4 : 0;
  const body = raw.slice(Math.max(bodyStart, 0)).trim();
  if (!body) errors.push("SKILL.md body is empty");

  const quality = scoreQuality(absDir, fm, body);
  if (quality.score < qualityFloor) {
    errors.push(`quality score ${quality.score} below floor ${qualityFloor}`);
  }

  // Fast built-in static scan over every text/script file in the skill bundle.
  let baseReal = absDir;
  let collected = { files: [], symlinks: [] };
  try {
    baseReal = realpathSync(absDir);
    collected = collectFiles(baseReal, [], [], baseReal);
  } catch {
    collected = { files: [skillFile], symlinks: [] };
  }
  for (const symRel of collected.symlinks) {
    if (symRel === "SKILL.md" && allowSymlinkedEntry) continue;
    errors.push(`static security block in ${symRel}: Symlink inside skill bundle`);
  }
  for (const fp of collected.files) {
    let text = "";
    try {
      text = readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    const rel = (path.relative(baseReal, fp) || path.basename(fp)).replace(/\\/g, "/");
    const isRefDoc = /^references\/.+\.md$/i.test(rel);
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(text)) errors.push(`static security block in ${rel}: ${pat.name}`);
    }
    for (const pat of STATIC_DANGER_PATTERNS) {
      if (pat.re.test(text)) {
        if (pat.name === "Remote script pipe to shell" && isRefDoc) {
          warnings.push(`static security note in ${rel}: ${pat.name}`);
        } else {
          errors.push(`static security block in ${rel}: ${pat.name}`);
        }
      }
    }
  }

  let security = null;
  if (runSecurity) {
    security = await runSkillSpector(absDir);
    if (!security.available) {
      if (strictSecurity) errors.push("skillspector required under strictSecurity but not installed");
      else warnings.push("skillspector CLI unavailable; ran built-in static checks only");
    } else if (security.error) {
      if (strictSecurity) errors.push(`skillspector scan failed: ${security.error}`);
      else warnings.push(`skillspector scan error: ${security.error}`);
    } else if (security.report) {
      const ra = security.report.risk_assessment || {};
      const issues = security.report.issues || [];
      if (ra.max_issue_severity === "CRITICAL" || Number(ra.score || 0) >= 70) {
        errors.push(`SkillSpector blocked skill (score=${ra.score}, max=${ra.max_issue_severity}, rec=${ra.recommendation})`);
      }
      for (const issue of issues) {
        if (issue.severity === "CRITICAL" || BLOCKING_SPECT_CATEGORIES.has(issue.category) || (strictSecurity && issue.severity === "HIGH")) {
          errors.push(`SkillSpector ${issue.severity} [${issue.category}]: ${issue.pattern}`);
        } else if (issue.severity === "HIGH" || issue.severity === "MEDIUM") {
          warnings.push(`SkillSpector ${issue.severity} [${issue.category}] in ${issue.location?.file || "SKILL.md"}: ${issue.pattern}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    name: fm.name || dirName,
    dir: absDir,
    descriptionTokens: estimateTokens(fm.description || ""),
    bodyTokens: estimateTokens(body),
    qualityScore: quality.score,
    qualityBreakdown: quality.breakdown,
    security: security?.report?.risk_assessment || (security ? { available: security.available, error: security.error || null } : null),
    errors,
    warnings,
  };
}
