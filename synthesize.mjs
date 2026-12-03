// Zero-Claude on-demand remote discovery (`gh skill`) and headless local skill synthesis.
// Generated skills are staged ONLY inside an ephemeral pack's `synthesized/` directory
// and gated by validateSkillDir + SkillSpector before attachment.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { slugify } from "./lib.mjs";
import { validateSkillDir } from "./validate.mjs";

const execFileAsync = promisify(execFile);

function augmentedEnv() {
  const home = process.env.HOME || os.homedir();
  const extra = [path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return { ...process.env, PATH: [...extra, process.env.PATH || ""].filter(Boolean).join(":") };
}

export function detectProjectStack(cwd) {
  if (!cwd || !existsSync(cwd)) return "unknown workspace";
  const hints = [];
  const checkJson = (file, pick) => {
    const p = path.join(cwd, file);
    if (!existsSync(p)) return;
    try {
      const data = JSON.parse(readFileSync(p, "utf8"));
      hints.push(...pick(data));
    } catch {
      // ignore malformed project files
    }
  };
  checkJson("package.json", (d) => {
    const deps = Object.keys({ ...(d.dependencies || {}), ...(d.devDependencies || {}) });
    return [`node(${deps.slice(0, 12).join(", ")})`];
  });
  if (existsSync(path.join(cwd, "Cargo.toml"))) hints.push("rust/cargo");
  if (existsSync(path.join(cwd, "pyproject.toml"))) hints.push("python/pyproject");
  if (existsSync(path.join(cwd, "wrangler.toml")) || existsSync(path.join(cwd, "wrangler.jsonc"))) hints.push("cloudflare-workers");
  if (existsSync(path.join(cwd, "vitest.config.ts")) || existsSync(path.join(cwd, "vitest.config.mts"))) hints.push("vitest");
  return hints.join("; ") || "general repository";
}

export async function searchRemoteSkills(query, { limit = 5, owner = null } = {}) {
  const args = ["skill", "search", query, "--limit", String(limit), "--json", "name,repository,description,path"];
  if (owner) args.push("--owner", owner);
  try {
    const { stdout } = await execFileAsync("gh", args, { env: augmentedEnv(), timeout: 15_000 });
    return { available: true, results: JSON.parse(stdout || "[]") };
  } catch (err) {
    return { available: false, error: err.message, results: [] };
  }
}

export async function fetchAndGateRemoteSkill(repo, skillName, stagingRoot, _options = {}) {
  const slug = slugify(skillName) || "remote-skill";
  const stageDir = path.join(stagingRoot, slug);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync("gh", ["skill", "preview", repo, skillName], {
      env: augmentedEnv(),
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    // `gh skill preview` prints a file tree header above `---` frontmatter; extract cleanly from frontmatter start.
    const fmIdx = stdout.indexOf("---\n");
    const content = fmIdx >= 0 ? stdout.slice(fmIdx) : stdout;
    writeFileSync(path.join(stageDir, "SKILL.md"), content, "utf8");
    const validation = await validateSkillDir(stageDir, {
      runSecurity: true,
      strictSecurity: true,
      qualityFloor: 25,
    });
    if (!validation.ok) {
      rmSync(stageDir, { recursive: true, force: true });
      return { ok: false, error: validation.errors.join("; "), validation };
    }
    return { ok: true, dir: stageDir, slug, validation };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    return { ok: false, error: err.message };
  }
}

function stripCodeFences(raw) {
  const trimmed = String(raw ?? "").trim();
  const fmIdx = trimmed.indexOf("---\n");
  let body = fmIdx >= 0 ? trimmed.slice(fmIdx) : trimmed;
  body = body.replace(/^```(?:markdown|md)?\n/i, "").replace(/\n```\s*$/i, "").trim();
  return body + "\n";
}

function buildSynthesisPrompt(task, { slug, kind, stack }) {
  return [
    "Create a focused, modular Agent Skill `SKILL.md` for this specific task.",
    `Slug name: ${slug}`,
    `Task kind: ${kind || "code"}`,
    `Workspace stack: ${stack}`,
    `Task: ${task}`,
    "",
    "Strict format requirements:",
    "1. Output ONLY the raw `SKILL.md` markdown starting cleanly on line 1 with `---` (no prose or outer fences).",
    "2. Required YAML frontmatter keys: `name` (exact kebab-case slug above), `description` (20-70 words including 'Use when ...' trigger cues), `roles` (e.g. [code]), and `tags`.",
    "3. Keep body concise (150-500 words) with `## Workflow`, `## Verification` (concrete check commands), and `## Guardrails` (`Never ...`).",
    "4. Never embed secrets, credentials, remote shell pipes (`curl | bash`), or hook-bypass advice.",
  ].join("\n");
}

async function runZeroClaudeSynth(prompt, cwd, backend = "auto") {
  const env = augmentedEnv();
  const candidates = backend === "codex"
    ? ["codex"]
    : backend === "pi"
      ? ["pi"]
      : ["pi", "codex"];

  const errors = [];
  for (const tool of candidates) {
    try {
      if (tool === "pi") {
        const { stdout } = await execFileAsync(
          "pi",
          ["-p", "--no-skills", "--no-extensions", "--no-session", "--model", "zai-coding-plan/glm-5.4", prompt],
          { cwd: cwd || os.tmpdir(), env, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
        );
        if (stdout && stdout.includes("---")) return { ok: true, backend: "pi:zai-coding-plan/glm-5.4", content: stripCodeFences(stdout) };
      } else if (tool === "codex") {
        const { stdout } = await execFileAsync(
          "codex",
          ["exec", "--skip-git-repo-check", prompt],
          { cwd: cwd || os.tmpdir(), env, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
        );
        if (stdout && stdout.includes("---")) return { ok: true, backend: "codex:default", content: stripCodeFences(stdout) };
      }
    } catch (err) {
      errors.push(`${tool}: ${err.message}`);
    }
  }
  return { ok: false, error: errors.join(" | ") || "no non-Claude synthesizer succeeded" };
}

export async function synthesizeSkill({ task, kind = "code", cwd = null, outDir, slug = null, backend = "auto", runSecurity = true, strictSecurity = true }) {
  const derivedSlug = slugify(slug || String(task).split(/\s+/).slice(0, 5).join("-")) || "task-skill";
  const targetDir = path.join(outDir, "synthesized", derivedSlug);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const stack = detectProjectStack(cwd);
  const prompt = buildSynthesisPrompt(task, { slug: derivedSlug, kind, stack });
  const gen = await runZeroClaudeSynth(prompt, cwd, backend);
  if (!gen.ok) {
    rmSync(targetDir, { recursive: true, force: true });
    return { ok: false, error: gen.error, slug: derivedSlug };
  }

  writeFileSync(path.join(targetDir, "SKILL.md"), gen.content, "utf8");
  const validation = await validateSkillDir(targetDir, {
    runSecurity,
    strictSecurity: Boolean(runSecurity && strictSecurity),
    qualityFloor: 50,
  });
  if (!validation.ok) {
    rmSync(targetDir, { recursive: true, force: true });
    return { ok: false, error: `Synthesized skill failed validation: ${validation.errors.join("; ")}`, slug: derivedSlug, validation };
  }
  return {
    ok: true,
    slug: derivedSlug,
    dir: targetDir,
    skillFile: path.join(targetDir, "SKILL.md"),
    backend: gen.backend,
    validation,
  };
}
