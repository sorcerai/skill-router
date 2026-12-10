#!/usr/bin/env node
// Tests for reachability.mjs: :line/:start-end suffix stripping, fenced code block
// exclusion (``` and ~~~), (review YYYY-MM) <= current_month staleness, receipts.md
// bold-rule validation, and `skill-router audit-docs` CLI wiring.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditDocs, auditReceipts, findStaleReviews, stripFencedCodeBlocks } from "./reachability.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBin = path.join(here, "bin", "skill-router.mjs");
const tmp = mkdtempSync(path.join(os.tmpdir(), "skill-router-reachability-test-"));

try {
  // 1. Clean repo fixture exercising Bug 1 (:line / :start-end), Bug 2 (fenced code blocks),
  //    Bug 3 ((review YYYY-MM) <= current_month), and --receipts.
  const cleanRepo = path.join(tmp, "clean-repo");
  mkdirSync(path.join(cleanRepo, "docs"), { recursive: true });
  mkdirSync(path.join(cleanRepo, "skills", "demo", "references"), { recursive: true });

  writeFileSync(
    path.join(cleanRepo, "AGENTS.md"),
    [
      "# Agents",
      "",
      "- Read [line ref](docs/line-ref.md:42) and `docs/range-ref.md:10-25`.",
      "- Future review stays valid (review 2027-01).",
      "",
      "```markdown",
      "- Ignored fenced backtick link: [fake](docs/fenced-only.md) and `docs/fenced-tick.md`.",
      "- Ignored fenced review: (review 2020-01)",
      "```",
      "",
      "~~~md",
      "- Ignored tilde-fenced link: [fake2](docs/tilde-only.md)",
      "~~~",
      "",
      "Inline ```triple-backtick``` on one line does not start a fence: [after](docs/after-inline.md).",
    ].join("\n"),
  );
  writeFileSync(path.join(cleanRepo, "docs", "line-ref.md"), "# Line Ref\n");
  writeFileSync(path.join(cleanRepo, "docs", "range-ref.md"), "# Range Ref\n");
  writeFileSync(path.join(cleanRepo, "docs", "after-inline.md"), "# After Inline\n");
  writeFileSync(path.join(cleanRepo, "docs", "fenced-only.md"), "# Should Stay Unreachable\n");
  writeFileSync(path.join(cleanRepo, "docs", "fenced-tick.md"), "# Should Stay Unreachable\n");
  writeFileSync(path.join(cleanRepo, "docs", "tilde-only.md"), "# Should Stay Unreachable\n");

  writeFileSync(
    path.join(cleanRepo, "skills", "demo", "SKILL.md"),
    [
      "---",
      "name: demo",
      "description: Demo skill for receipts validation.",
      "---",
      "",
      "**Always verify line references before opening.**",
    ].join("\n"),
  );
  writeFileSync(
    path.join(cleanRepo, "skills", "demo", "references", "extra.md"),
    "**Never trust fenced links as reachability edges.**\n",
  );
  writeFileSync(
    path.join(cleanRepo, "skills", "demo", "receipts.md"),
    [
      "# demo: receipts",
      "",
      "## Always verify line references before opening.",
      "",
      "- `2026-12-01`: caught unstripped `:42` suffix.",
      "",
      "## Never trust fenced links as reachability edges.",
      "",
      "- `2026-12-02`: fenced code example marked orphan docs reachable.",
    ].join("\n"),
  );

  const res = auditDocs(cleanRepo, { today: "2026-12", receipts: true });
  assert.equal(res.ok, false, "fenced-only/tilde-only docs must remain unreachable");
  assert.deepEqual(res.unreachable, [
    "docs/fenced-only.md",
    "docs/fenced-tick.md",
    "docs/tilde-only.md",
  ]);
  assert.equal(res.staleReviews.length, 0, "future (review 2027-01) and fenced (review 2020-01) must not trigger");
  assert.equal(res.receipts.checkedFiles, 1);
  assert.equal(res.receipts.issues.length, 0, `expected valid receipts, got: ${JSON.stringify(res.receipts.issues)}`);

  // Excluding the fenced-only files makes the repo 100% clean via CLI as well
  const cliClean = spawnSync(
    process.execPath,
    [
      cliBin,
      "audit-docs",
      cleanRepo,
      "--exclude",
      "docs/fenced-*.md",
      "--exclude",
      "docs/tilde-only.md",
      "--today",
      "2026-12",
      "--receipts",
      "--json",
    ],
    { encoding: "utf8" },
  );
  assert.equal(cliClean.status, 0, `expected exit 0, got ${cliClean.status}: ${cliClean.stdout}\n${cliClean.stderr}`);
  const parsedClean = JSON.parse(cliClean.stdout);
  assert.equal(parsedClean.ok, true);
  assert.equal(parsedClean.reachableCount, 3);

  // --why chain check
  const whyRes = auditDocs(cleanRepo, { why: "docs/line-ref.md" });
  assert.equal(whyRes.ok, true);
  assert.equal(whyRes.chain, "docs/line-ref.md <- AGENTS.md");

  // 2. Bug 3 exact-month equality check: YYYY-MM <= current_month (both < and === must flag)
  const staleCheck = findStaleReviews(
    [
      "Rule A stays valid (review 2027-01).",
      "Rule B is current-month stale (review 2026-12).",
      "Rule C is past-month stale (review 2026-11).",
      "```",
      "Rule D inside fence (review 2025-01).",
      "```",
    ].join("\n"),
    "AGENTS.md",
    "2026-12",
  );
  assert.deepEqual(
    staleCheck.map((s) => ({ line: s.line, reviewMonth: s.reviewMonth })),
    [
      { line: 2, reviewMonth: "2026-12" },
      { line: 3, reviewMonth: "2026-11" },
    ],
    "both <= (equal and strictly less) must be flagged, future and fenced ignored",
  );

  // 3. Receipts mismatch & empty section detection
  const badReceiptsRepo = path.join(tmp, "bad-receipts");
  mkdirSync(path.join(badReceiptsRepo, "docs"), { recursive: true });
  mkdirSync(path.join(badReceiptsRepo, "skills", "broken"), { recursive: true });
  writeFileSync(path.join(badReceiptsRepo, "AGENTS.md"), "See [doc](docs/ok.md).\n");
  writeFileSync(path.join(badReceiptsRepo, "docs", "ok.md"), "# Ok\n");
  writeFileSync(path.join(badReceiptsRepo, "skills", "broken", "SKILL.md"), "---\nname: broken\ndescription: broken test\n---\n\n**Real rule.**\n");
  writeFileSync(
    path.join(badReceiptsRepo, "skills", "broken", "receipts.md"),
    [
      "# broken: receipts",
      "",
      "## Real rule.",
      "",
      "## Invented heading not in SKILL.md.",
      "",
      "- `2026-12-01`: missing bold rule.",
    ].join("\n"),
  );
  const badReceipts = auditReceipts(badReceiptsRepo);
  assert.equal(badReceipts.issues.length, 2);
  assert.equal(badReceipts.issues[0].kind, "empty-section");
  assert.equal(badReceipts.issues[1].kind, "unmatched-heading");

  const cliFail = spawnSync(
    process.execPath,
    [cliBin, "audit-docs", badReceiptsRepo, "--receipts", "--today", "2026-12", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(cliFail.status, 1, "CLI audit-docs must exit 1 on receipt issues");

  // stripFencedCodeBlocks sanity
  assert.equal(stripFencedCodeBlocks("a\n```\nb\n```\nc"), "a\n\n\n\nc");

  console.log("reachability tests passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
