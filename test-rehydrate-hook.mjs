import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("./hooks/rehydrate-context.mjs", import.meta.url));
const fixture = realpathSync(mkdtempSync(fileURLToPath(new URL("./.rehydrate-test-", import.meta.url))));
const repo = path.join(fixture, "repo");
const nonGit = path.join(fixture, "non-git");
const env = { ...process.env, GIT_CEILING_DIRECTORIES: fixture };
const localBody = "Round amounts before totaling invoices.";
const ruleBody = "Check audit receipts before closing.";

function put(dir, file, text) {
  const dest = path.join(dir, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, text);
}

function git(...args) {
  const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}

function run(args = [], input, cwd = repo) {
  const result = spawnSync(hook, args, {
    cwd, env, input: input === undefined ? "" : JSON.stringify(input), encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

function stdout(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

try {
  const filename = "billing/draft \n invoice.ts";
  put(repo, filename, "before");
  put(repo, "billing/scratch/new entry.ts", "untracked");
  put(repo, "billing/GOTCHAS.md", `${localBody}\n`);
  put(repo, "billing/scratch/GOTCHAS.md", "Keep scratch work out of production.\n");
  put(repo, ".agents/rules/reconcile.md", `---\npaths: [billing/*.ts]\npin: true\n---\n${ruleBody}\n`);
  put(repo, ".agents/rules/scratch.md", "---\npaths: [billing/scratch/*.ts]\n---\nReview scratch entries.\n");
  git("init", "--quiet");
  git("add", "--", filename, "billing/GOTCHAS.md", "billing/scratch/GOTCHAS.md", ".agents/rules");
  put(repo, filename, "after");

  const postCompact = { cwd: repo, hook_event_name: "PostCompact" };
  const { hookSpecificOutput } = JSON.parse(stdout(run([], postCompact, fixture)));
  assert.equal(hookSpecificOutput.hookEventName, "PostCompact");
  const markdown = hookSpecificOutput.additionalContext;
  assert.match(markdown, /## billing\/GOTCHAS\.md\nRound amounts before totaling invoices\./);
  assert.match(markdown, /## \.agents\/rules\/reconcile\.md\nCheck audit receipts before closing\./);
  assert.match(markdown, /Review scratch entries\./);

  // Git reports root-relative paths even when the hook is run below the repository root.
  assert.match(stdout(run([], undefined, path.join(repo, "billing"))), /Keep scratch work out of production\./);
  assert.equal(stdout(run([], { ...postCompact, files: [] })), "");
  assert.equal(stdout(run(["--files", ""], postCompact)), "");
  assert.equal(stdout(run(["--max-bytes", "0"], postCompact)), "");

  put(nonGit, "billing/GOTCHAS.md", "No path scope without files.\n");
  put(nonGit, ".claude/rules/ready.md", "---\ntask_match: [reconcile]\n---\nReview the ledger.\n");
  assert.equal(stdout(run(["--cwd", nonGit])), "");
  for (const hook_event_name of ["SessionStart", "UserPromptSubmit"]) {
    const result = run([], { cwd: nonGit, prompt: "Reconcile the ledger", hook_event_name });
    const output = JSON.parse(stdout(result)).hookSpecificOutput;
    assert.equal(output.hookEventName, hook_event_name);
    assert.match(output.additionalContext, /Review the ledger\./);
  }
  const overridden = JSON.parse(stdout(run(
    ["--cwd", repo, "--files", filename, "--task", "billing", "--max-bytes", "6144", "--format", "json"],
    { cwd: nonGit, files: [], task: "reconcile", maxBytes: 0, hook_event_name: "SessionStart" },
  )));
  assert.deepEqual(overridden.matched.map(({ path }) => path), [".agents/rules/reconcile.md", "billing/GOTCHAS.md"]);

  for (const value of ["", " ", "NaN", "-1", "1.5"]) {
    const result = run(["--max-bytes=" + value], postCompact);
    assert.equal(result.status, 2, `expected invalid --max-bytes: ${JSON.stringify(value)}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--max-bytes must be a nonnegative integer/);
  }

  put(fixture, "outside.md", "OUTSIDE_FILE_MUST_NOT_LEAK\n");
  symlinkSync(path.join(fixture, "outside.md"), path.join(repo, "billing/AGENTS.local.md"));
  assert.doesNotMatch(stdout(run([], postCompact)), /OUTSIDE_FILE_MUST_NOT_LEAK|AGENTS\.local\.md/);

  // Force more than a pipe buffer of Git output and verify that the cap still yields context.
  put(repo, ".agents/rules/after-cap.md", "---\npaths: [z-0999-*]\n---\nOutside the cap.\n");
  for (let i = 0; i < 1000; i++) {
    put(repo, `z-${String(i).padStart(4, "0")}-${"x".repeat(200)}`, "");
  }
  const capped = JSON.parse(stdout(run(["--format", "json"], postCompact)));
  assert.ok(capped.matched.some(({ path }) => path === "billing/GOTCHAS.md"));
  assert.ok(!capped.matched.some(({ path }) => path === ".agents/rules/after-cap.md"));

  // Stand in for the host SDK's schema builder; execute the real registered tool and matcher.
  const sdk = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@oh-my-pi/pi-ai") {
        return { url: "data:text/javascript,export const type = () => ({ describe() {} })", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { default: extension } = await import("./omp-extension/index.ts");
    const tools = new Map();
    extension({ setLabel() {}, on() {}, registerTool(tool) { tools.set(tool.name, tool); } });
    const tool = tools.get("skill_context");
    assert.ok(tool, "OMP must register the skill_context tool");
    const result = await tool.execute("test", { cwd: repo, files: [filename] });
    const { matched } = JSON.parse(result.content[0].text);
    assert.deepEqual(matched.map(({ path }) => path), [".agents/rules/reconcile.md", "billing/GOTCHAS.md"]);
    assert.match(matched[1].content, /Round amounts before totaling invoices\./);
  } finally {
    sdk.deregister();
  }
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

console.log("rehydrate hook and OMP skill_context passed");
