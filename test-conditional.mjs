#!/usr/bin/env node
// Tests for conditional.mjs: subdirectory GOTCHAS.md/AGENTS.local.md scoping (no root-level match,
// symlinks cannot escape the project root), rule frontmatter paths (glob, globstar segments,
// basename file-type) and task_match matching (indented and indentationless lists), most-specific
// pattern ranking, pinned-first ordering, hard maxBytes cap with Unicode-safe truncation, and the
// `skill-router context --json` CLI wiring with strict --max-bytes and context-only flags.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverConditionalFragments, matchConditionalContext } from "./conditional.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBin = path.join(here, "bin", "skill-router.mjs");
const tmp = mkdtempSync(path.join(os.tmpdir(), "skill-router-conditional-test-"));
const outside = mkdtempSync(path.join(os.tmpdir(), "skill-router-conditional-outside-"));
const uni = mkdtempSync(path.join(os.tmpdir(), "skill-router-conditional-uni-"));
const tie = mkdtempSync(path.join(os.tmpdir(), "skill-router-conditional-tie-"));
const match = (opts) => matchConditionalContext({ rootDir: tmp, ...opts });
const pathsOf = (res) => res.matched.map((m) => m.path);
const cli = (...args) => spawnSync(process.execPath, [cliBin, ...args], { encoding: "utf8" });

try {
  const w = (rel, content) => {
    const p = path.join(tmp, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  w("AGENTS.local.md", "# root local\nMust NOT be treated as a conditional fragment.\n");
  w("billing/GOTCHAS.md", "# billing\nStripe webhooks are idempotent; never retry 4xx.\n");
  w("auth/GOTCHAS.md", "# auth\nSessions rotate on login.\n");
  w("node_modules/dep/GOTCHAS.md", "# skipped\nmust never be discovered\n");
  mkdirSync(path.join(tmp, ".git"));
  mkdirSync(path.join(tmp, "nested-repo", ".git"), { recursive: true });
  w("nested-worktree/.git", "gitdir: ../.git/worktrees/nested-worktree\n");
  for (const dir of ["vendor/pkg", "third_party/lib", "nested-repo", "nested-worktree"]) {
    w(`${dir}/GOTCHAS.md`, "# skipped\nmust never be discovered\n");
    w(`${dir}/AGENTS.local.md`, "# skipped\nmust never be discovered\n");
  }
  // Symlinks: one file link escaping the root, one directory link escaping the root, one in-root link.
  writeFileSync(path.join(outside, "GOTCHAS.md"), "# outside\nexfiltrated text must never appear\n");
  symlinkSync(path.join(outside, "GOTCHAS.md"), path.join(tmp, "billing", "AGENTS.local.md"));
  symlinkSync(outside, path.join(tmp, "external"));
  symlinkSync(path.join(tmp, "billing", "GOTCHAS.md"), path.join(tmp, "auth", "AGENTS.local.md"));
  w(".agents/rules/ts.md", "---\npaths: [\"**/*.ts\"]\npin: true\n---\n# ts\nPrefer `unknown` over `any`.\n");
  // List order and length both disagree with specificity here: the globstar is first and longer, the exact path wins.
  w(".claude/rules/stripe.md", "---\npaths:\n- billing/**/stripe.ts\n- billing/stripe.ts\n---\n# stripe\nUse the idempotency key header.\n");
  w(".claude/rules/globstar.md", "---\npaths: [\"billing/**/stripe.ts\"]\n---\n# globstar\nScope is billing and below.\n");
  w(".claude/rules/css.md", "---\npaths: [\"*.css\"]\n---\n# css\nNo global selectors.\n");
  w(".claude/rules/deploy.md", "---\ntask_match:\n  - deploy\n  - release\n---\n# deploy\nPin the image digest.\n");
  w(".claude/rules/migrate.md", "---\ntask_match:\n- migrate\n---\n# migrate\nBackup first.\n");
  w(".claude/rules/segment.md", "---\npaths: [\"billing/*.ts\"]\n---\n# segment\nSingle-segment glob.\n");
  // Bare globstar; path sorts after deploy.md so only the specificity tuple can order globstar > keyword-only.
  w(".claude/rules/zz-all.md", "---\npaths: [\"**\"]\n---\n# all\nBare globstar.\n");
  // Identical rule under LF and CRLF (R2-F2).
  const eolRule = ["---", "paths: [\"**/*.crlf\"]", "task_match:", "  - crlf", "pin: true", "---", "# eol", "Same under LF and CRLF.", ""];
  w(".claude/rules/lf.md", eolRule.join("\n"));
  w(".claude/rules/crlf.md", eolRule.join("\r\n"));
  w(".claude/rules/always-on.md", "---\ndescription: no paths/task_match, so not conditional\n---\nIgnore me.\n");
  // Isolated root for F7 so the emoji rule is the only match.
  mkdirSync(path.join(uni, ".claude", "rules"), { recursive: true });
  writeFileSync(path.join(uni, ".claude", "rules", "emoji.md"), "---\npaths: [\"emoji.py\"]\n---\n# 😀😀😀😀😀😀😀😀😀😀\n");

  // 1. Discovery: skips SKIP_DIRS, root-level locals, symlink targets outside the resolved root, and
  //    rules without paths/task_match; strips rule frontmatter; keeps in-root symlinked locals.
  const frags = discoverConditionalFragments(tmp);
  assert.deepEqual(frags.map((f) => f.path).sort(), [
    ".agents/rules/ts.md",
    ".claude/rules/crlf.md",
    ".claude/rules/css.md",
    ".claude/rules/deploy.md",
    ".claude/rules/globstar.md",
    ".claude/rules/lf.md",
    ".claude/rules/migrate.md",
    ".claude/rules/segment.md",
    ".claude/rules/stripe.md",
    ".claude/rules/zz-all.md",
    "auth/AGENTS.local.md",
    "auth/GOTCHAS.md",
    "billing/GOTCHAS.md",
  ]);
  assert.equal(frags.find((f) => f.path === "billing/GOTCHAS.md").prefix, "billing");
  assert.equal(frags.find((f) => f.path === ".claude/rules/stripe.md").content, "# stripe\nUse the idempotency key header.\n");
  assert.deepEqual(frags.find((f) => f.path === ".claude/rules/stripe.md").paths, ["billing/**/stripe.ts", "billing/stripe.ts"]);
  assert.deepEqual(frags.find((f) => f.path === ".claude/rules/migrate.md").taskMatch, ["migrate"]);

  w("unreadable/GOTCHAS.md", "# unreadable\nmust not block sibling discovery\n");
  const unreadable = path.join(tmp, "unreadable");
  chmodSync(unreadable, 0o000);
  try {
    if (process.getuid() !== 0) {
      assert.deepEqual(discoverConditionalFragments(tmp).map((f) => f.path).sort(), frags.map((f) => f.path).sort());
    }
  } finally {
    chmodSync(unreadable, 0o700);
    rmSync(unreadable, { recursive: true });
  }

  // R2-F2: LF and CRLF frontmatter parse identically (inline array, block list, pin, body) and match the same.
  const lf = frags.find((f) => f.path === ".claude/rules/lf.md");
  const crlf = frags.find((f) => f.path === ".claude/rules/crlf.md");
  assert.deepEqual([crlf.paths, crlf.taskMatch, crlf.pin, crlf.content], [["**/*.crlf"], ["crlf"], true, "# eol\nSame under LF and CRLF.\n"]);
  assert.deepEqual([lf.paths, lf.taskMatch, lf.pin, lf.content], [crlf.paths, crlf.taskMatch, crlf.pin, crlf.content]);
  assert.deepEqual(
    match({ files: ["deep/a.crlf"], task: "" }).matched.filter((m) => /\/(?:lf|crlf)\.md$/.test(m.path)).map((m) => [m.path, m.reason, m.pinned]),
    [
      [".claude/rules/crlf.md", "path:**/*.crlf", true],
      [".claude/rules/lf.md", "path:**/*.crlf", true],
    ],
  );

  // 2. Directory-prefix inheritance: a billing file picks up billing/GOTCHAS.md, never auth/GOTCHAS.md,
  //    never the root AGENTS.local.md (F2), never the escaping billing/AGENTS.local.md symlink (F1).
  const onlyBilling = match({ files: ["billing/stripe.ts"], task: "" });
  const paths = pathsOf(onlyBilling);
  assert.ok(paths.includes("billing/GOTCHAS.md"), "billing/GOTCHAS.md should match billing/stripe.ts");
  assert.ok(!paths.includes("auth/GOTCHAS.md"), "auth/GOTCHAS.md must not match billing/stripe.ts");
  assert.ok(!paths.includes("AGENTS.local.md"), "root-level AGENTS.local.md must not match anything (F2)");
  assert.ok(!paths.includes("billing/AGENTS.local.md"), "symlink escaping the root must not be read (F1)");
  assert.ok(!paths.includes("node_modules/dep/GOTCHAS.md"));
  assert.ok(!JSON.stringify(onlyBilling).includes("exfiltrated"), "outside text must never reach the manifest (F1)");
  assert.ok(!JSON.stringify(frags).includes("exfiltrated"), "outside text must never be read (F1)");
  assert.equal(onlyBilling.truncated, false);

  // 3. Ordering: pinned first, then by specificity tuple (R2-F1): exact path > single-segment glob >
  //    globstar > keyword-only; an exact-directory local sits between the exact file rule and the globs.
  assert.deepEqual(paths, [
    ".agents/rules/ts.md",
    ".claude/rules/stripe.md",
    "billing/GOTCHAS.md",
    ".claude/rules/segment.md",
    ".claude/rules/globstar.md",
    ".claude/rules/zz-all.md",
  ]);
  const [ts, stripe, gotchas, segment, globstar] = onlyBilling.matched;
  assert.equal(ts.reason, "path:**/*.ts");
  assert.equal(ts.pinned, true);
  assert.equal(ts.id, ".agents/rules/ts.md");
  assert.equal(ts.bytes, Buffer.byteLength(ts.content, "utf8"));
  assert.equal(stripe.reason, "path:billing/stripe.ts", "reason must come from the most specific matching pattern, not the first or longest (R1-F5, R2-F1)");
  assert.equal(gotchas.reason, "dir:billing/");
  assert.equal(segment.reason, "path:billing/*.ts");
  assert.equal(globstar.reason, "path:billing/**/stripe.ts");
  assert.equal(onlyBilling.totalBytes, onlyBilling.matched.reduce((n, m) => n + m.bytes, 0));

  // R2-F1: a keyword-only match ranks below every path match, including the bare globstar whose path sorts later.
  assert.deepEqual(pathsOf(match({ files: ["billing/stripe.ts"], task: "deploy" })), [...paths, ".claude/rules/deploy.md"]);
  // R2-F1 under budget: a budget that fits the pinned rule and exactly one other admits the exact
  //     billing/stripe.ts rule, not the broader billing/**/stripe.ts one.
  const exactOnly = match({ files: ["billing/stripe.ts"], task: "", maxBytes: ts.bytes + stripe.bytes });
  assert.deepEqual(pathsOf(exactOnly), [".agents/rules/ts.md", ".claude/rules/stripe.md"], "exact path must outrank the globstar under budget (R2-F1)");
  assert.equal(exactOnly.totalBytes, ts.bytes + stripe.bytes);
  assert.equal(exactOnly.truncated, true);

  // R3-F1: globstar presence is compared before the literal-count tie-breakers, so the single-segment
  //     billing/*.ts outranks the recursive billing/**/*.ts even though the latter has one more literal
  //     char. The recursive rule sorts first by path, so only the tuple can put the single-segment one first.
  mkdirSync(path.join(tie, ".claude", "rules"), { recursive: true });
  writeFileSync(path.join(tie, ".claude", "rules", "a-recursive.md"), "---\npaths: [\"billing/**/*.ts\"]\n---\n# r\n");
  writeFileSync(path.join(tie, ".claude", "rules", "b-single.md"), "---\npaths: [\"billing/*.ts\"]\n---\n# s\n");
  const tieMatch = (opts) => matchConditionalContext({ rootDir: tie, files: ["billing/stripe.ts"], task: "", ...opts });
  assert.deepEqual(pathsOf(tieMatch({})), [".claude/rules/b-single.md", ".claude/rules/a-recursive.md"], "billing/*.ts must outrank billing/**/*.ts (R3-F1)");
  const tightTie = tieMatch({ maxBytes: 4 });
  assert.deepEqual(pathsOf(tightTie), [".claude/rules/b-single.md"], "billing/*.ts must win a 4-byte budget against billing/**/*.ts (R3-F1)");
  assert.equal(tightTie.matched[0].reason, "path:billing/*.ts");
  assert.equal(tightTie.matched[0].bytes, 4);
  assert.equal(tightTie.totalBytes, 4);
  assert.equal(tightTie.truncated, true);

  // R4-F1: rule class (nonrecursive glob > recursive globstar) beats unequal ordinary-star counts.
  writeFileSync(path.join(tie, ".claude", "rules", "a-recursive-multi.md"), "---\npaths: [\"billing/**/*.*.ts\"]\n---\n# m\n");
  writeFileSync(path.join(tie, ".claude", "rules", "b-single-test.md"), "---\npaths: [\"billing/*.test.ts\"]\n---\n# t\n");
  const multiTie = matchConditionalContext({ rootDir: tie, files: ["billing/stripe.test.ts"], task: "", maxBytes: 4 });
  assert.deepEqual(pathsOf(multiTie), [".claude/rules/b-single-test.md"], "billing/*.test.ts must outrank billing/**/*.*.ts under 4-byte budget (R4-F1)");
  assert.equal(multiTie.matched[0].reason, "path:billing/*.test.ts");

  // Within the recursive class, a second globstar makes an otherwise identical rule broader.
  writeFileSync(path.join(tie, ".claude", "rules", "a-two-globstars.md"), "---\npaths: [\"invoices/**/stripe/**/payment.ts\"]\n---\n# a\n");
  writeFileSync(path.join(tie, ".claude", "rules", "b-one-globstar.md"), "---\npaths: [\"invoices/**/stripe/payment.ts\"]\n---\n# b\n");
  const recursiveTie = tieMatch({ files: ["invoices/stripe/payment.ts"], maxBytes: 4 });
  assert.deepEqual(pathsOf(recursiveTie), [".claude/rules/b-one-globstar.md"], "fewer globstars must win within the recursive class");

  // F3: `**` matches zero or more complete directory segments, never a partial segment.
  const notstripe = match({ files: ["billing/notstripe.ts"], task: "" });
  assert.ok(!pathsOf(notstripe).includes(".claude/rules/globstar.md"), "billing/**/stripe.ts must not match billing/notstripe.ts (F3)");
  assert.deepEqual(pathsOf(match({ files: ["billing/api/stripe.ts"], task: "" })).filter((p) => p.includes("globstar")), [".claude/rules/globstar.md"]);
  const inRootLink = match({ files: ["auth/session.ts"], task: "" });
  assert.ok(pathsOf(inRootLink).includes("auth/AGENTS.local.md"), "in-root symlinked local fragment is still discovered (F1)");
  assert.equal(inRootLink.matched.find((m) => m.path === "auth/AGENTS.local.md").reason, "dir:auth/");

  // 4. Slash-less file-type glob matches the basename at any depth.
  const css = match({ files: ["web/styles/site.css"], task: "" });
  assert.ok(css.matched.some((m) => m.path === ".claude/rules/css.md" && m.reason === "path:*.css"), "slash-less glob matches basename");

  // 5. task_match is case-insensitive; indented (deploy) and indentationless (migrate, F4) sequences both parse.
  const deploy = match({ files: [], task: "Prepare the DEPLOY for release" });
  assert.deepEqual(pathsOf(deploy), [".claude/rules/deploy.md"]);
  assert.equal(deploy.matched[0].reason, "task:deploy");
  assert.equal(deploy.matched[0].pinned, false);
  const migrate = match({ files: [], task: "Run the MIGRATE script" });
  assert.deepEqual(pathsOf(migrate), [".claude/rules/migrate.md"], "indentationless task_match sequence must be accepted (F4)");
  assert.equal(migrate.matched[0].reason, "task:migrate");
  assert.deepEqual(match({ files: [], task: "refactor helpers" }).matched, []);
  const stackOnly = match({ task: "refactor helpers", stackProfile: "Node / RELEASE tooling" });
  assert.deepEqual(pathsOf(stackOnly), [".claude/rules/deploy.md"]);
  assert.equal(stackOnly.matched[0].reason, "stack:release");
  assert.deepEqual(match({ task: "release", stackProfile: "deploy" }).matched.map((m) => m.reason), ["task:release"]);
  assert.deepEqual(
    match({ files: ["a.crlf"], task: "crlf", stackProfile: "crlf" }),
    match({ files: ["a.crlf"] }),
    "path matches take precedence over both task and stack keywords",
  );
  assert.deepEqual(match({ stackProfile: "billing/stripe.ts" }).matched, [], "stack text is not a file path");
  assert.deepEqual(match({ stackProfile: "release", maxBytes: 2 }).matched, []);
  assert.deepEqual(match({ files: ["billing/stripe.ts"], task: "" }).matched.map((m) => m.path), paths, "root-level local must not match on files alone (F2)");

  // 6. maxBytes bounding: no mid-fragment split while anything fits; oversized first fragment is truncated with a marker.
  const tight = match({ files: ["billing/stripe.ts"], task: "", maxBytes: ts.bytes + 1 });
  assert.equal(tight.matched.length, 1);
  assert.equal(tight.matched[0].content, ts.content);
  assert.equal(tight.truncated, true);
  assert.ok(tight.totalBytes <= ts.bytes + 1);

  const tiny = match({ files: ["billing/stripe.ts"], task: "", maxBytes: 24 });
  assert.equal(tiny.matched.length, 1);
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.matched[0].content, "# ts\n[... truncated ...]");
  assert.equal(tiny.totalBytes, 24);

  // R1-F6: the cap holds even when maxBytes is smaller than the truncation marker, including zero.
  // R2-F3: with too little room for any marker, the fragment is omitted rather than emitted unmarked.
  for (const maxBytes of [2, 1, 0]) {
    const r = match({ files: ["billing/stripe.ts"], task: "", maxBytes });
    assert.deepEqual(r.matched, [], `maxBytes=${maxBytes} must not emit unmarked partial text (R2-F3)`);
    assert.equal(r.totalBytes, 0);
    assert.equal(r.truncated, true);
  }
  assert.throws(() => match({ files: [], task: "", maxBytes: NaN }), TypeError);
  assert.throws(() => match({ files: [], task: "", maxBytes: -1 }), TypeError);

  // R1-F7: truncation lands on a Unicode code-point boundary; no unpaired surrogate from a non-BMP character.
  // R2-F3: partial text is always marked: the full marker when >= 20 bytes remain, else "..."; never bare.
  for (const [maxBytes, expected] of [[25, "# \n[... truncated ...]"], [26, "# 😀\n[... truncated ...]"], [12, "# 😀..."], [4, "#..."], [3, "..."]]) {
    const emoji = matchConditionalContext({ rootDir: uni, files: ["emoji.py"], task: "", maxBytes });
    assert.equal(emoji.matched.length, 1);
    assert.equal(emoji.matched[0].content, expected);
    assert.ok(emoji.matched[0].content.isWellFormed(), "truncated content must not contain a lone surrogate (R1-F7)");
    assert.ok(emoji.totalBytes <= maxBytes);
    assert.equal(emoji.truncated, true);
  }
  for (const maxBytes of [2, 1, 0]) {
    const emoji = matchConditionalContext({ rootDir: uni, files: ["emoji.py"], task: "", maxBytes });
    assert.deepEqual(emoji.matched, [], `maxBytes=${maxBytes} must omit the fragment when no marker fits (R2-F3)`);
    assert.equal(emoji.totalBytes, 0);
    assert.equal(emoji.truncated, true);
  }

  // 7. CLI: `skill-router context --cwd <tmp> --files billing/stripe.ts --json` exits 0 with a matched array.
  const run = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--json");
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.ok(Array.isArray(out.matched), "matched must be an array");
  assert.equal(typeof out.totalBytes, "number");
  assert.equal(typeof out.truncated, "boolean");
  assert.deepEqual(pathsOf(out), paths);
  assert.ok(out.matched.some((m) => m.path === "billing/GOTCHAS.md"));

  const human = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--task", "deploy", "--max-bytes", "4096");
  assert.equal(human.status, 0, human.stderr);
  assert.ok(human.stdout.includes("billing/GOTCHAS.md"));
  assert.ok(human.stdout.includes(".claude/rules/deploy.md"));
  assert.ok(human.stdout.includes("## .agents/rules/ts.md"));

  // F8: --max-bytes must be a finite nonnegative integer; anything else is rejected with a clear error
  //     instead of NaN disabling the cap. (A space-separated dash value is rejected by parseArgs itself.)
  for (const bad of ["abc", "1.5", "Infinity", "NaN"]) {
    const r = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--max-bytes", bad, "--json");
    assert.notEqual(r.status, 0, `--max-bytes ${bad} must be rejected (F8)`);
    assert.match(r.stderr, /--max-bytes must be a nonnegative integer/);
  }
  for (const bad of ["=-1", "-1", "=-0.5"]) {
    const r = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", `--max-bytes${bad}`, "--json");
    assert.notEqual(r.status, 0, `--max-bytes${bad} must be rejected (F8)`);
    assert.equal(r.stdout, "", "no manifest may be printed for an invalid budget (F8)");
  }
  const neg = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--max-bytes=-1", "--json");
  assert.match(neg.stderr, /--max-bytes must be a nonnegative integer/);
  const zeroCli = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--max-bytes", "0", "--json");
  assert.equal(zeroCli.status, 0, zeroCli.stderr);
  assert.deepEqual(JSON.parse(zeroCli.stdout).matched, []);

  // R2-F4: blank --max-bytes is rejected before Number() can coerce it to 0; an explicit 0 stays valid.
  for (const args of [["--max-bytes="], ["--max-bytes=   "], ["--max-bytes", "   "], ["--max-bytes", "\t"]]) {
    const r = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", ...args, "--json");
    assert.notEqual(r.status, 0, `${args.join(" ")} must be rejected (R2-F4)`);
    assert.match(r.stderr, /--max-bytes must be a nonnegative integer/);
    assert.equal(r.stdout, "", "no manifest may be printed for a blank budget (R2-F4)");
  }
  const eqZero = cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--max-bytes=0", "--json");
  assert.equal(eqZero.status, 0, eqZero.stderr);
  assert.deepEqual(JSON.parse(eqZero.stdout).matched, []);
  assert.equal(cli("context", "--cwd", tmp, "--files", "billing/stripe.ts", "--max-bytes", "12", "--json").status, 0);

  // F9: files/task/max-bytes are registered only for context; legacy commands still reject them.
  for (const args of [["route", "--files", "billing/stripe.ts", "--help"], ["route", "--max-bytes", "10", "--help"], ["pack", "--task", "x", "--help"], ["doctor", "--files", "a", "--json"]]) {
    const r = cli(...args);
    assert.notEqual(r.status, 0, `${args[0]} must reject ${args[1]} (F9)`);
    assert.match(r.stderr, new RegExp(`Unknown option '${args[1]}'`));
  }
  assert.equal(cli("context", "--cwd", tmp, "--files", "a", "--task", "b", "--max-bytes", "10", "--help").status, 0);

  // 8. Existing commands keep their flags: help lists context next to route, and route still works.
  const help = cli("--help");
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("skill-router context [--cwd DIR] [--files a,b] [--task \"...\"] [--max-bytes N] [--json]"));
  assert.ok(help.stdout.includes('skill-router route "<task>" [--kind K] [--harness H] [--cwd DIR] [--k N] [--min-confidence F] [--json]'));
  assert.equal(cli("route", "write a react component", "--json").status, 0);

  console.log("test-conditional: ok");
} finally {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  rmSync(uni, { recursive: true, force: true });
  rmSync(tie, { recursive: true, force: true });
}
