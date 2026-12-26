# skill-router

A lazy router for Claude Code skills: instead of every installed skill costing
context every turn, expose the whole library through three small MCP tools —
search, load, reindex. Weak/cheap models navigate it fine; that's the point.

Single-file Node MCP server (stdio). One dependency (`@modelcontextprotocol/sdk`).
No database, no embeddings, no background services. Indexing ~185 skills takes
~25ms at startup.

## How it works

On startup (and on `skill_reindex`) the server walks three roots for `SKILL.md`
files:

| Root | Label | Notes |
|---|---|---|
| `~/.claude/skills/` | `active` | symlinks followed (with cycle guard) |
| `~/.claude/plugins/` | `plugin` | `plugins/cache/` and `plugins/marketplaces/` excluded |
| `~/.claude/skill-vault/` | `vault` | see below |

Frontmatter `name:`/`description:` are parsed (including YAML block scalars
like `description: >-`); duplicates dedupe with precedence
`active > plugin > vault`.

### Tools

- **`skill_search`** `{query, limit?}` — ranked `{id, name, description, source, path, score}`.
  Token-overlap scoring with query-side stopword filtering (so "make my website
  load faster" still finds `web-perf`), whole-query substring boost, and partial
  name-fragment credit ("website" matches the name `web-perf`).
- **`skill_load`** `{id}` — full `SKILL.md` content plus sibling files
  (`references/`, `scripts/`, …). Accepts ids or names case-insensitively;
  unknown ids return the 5 closest matches instead of an error.
- **`skill_reindex`** — rescan, returns counts per source.

### The vault

The real context win: move rarely-used skills from `~/.claude/skills/` into
`~/.claude/skill-vault/`. The harness stops listing them every turn, but they
stay fully discoverable and loadable through the router.

## Install

```bash
npm install
node /absolute/path/to/install.mjs
claude mcp add --scope user skill-router node /absolute/path/to/server.mjs
```

`install.mjs` links the OMP transport and its sibling library as one checkout:

| Link | Why |
|---|---|
| `~/.omp/agent/extensions/skill-router` → `omp-extension/` | OMP native tools; skipped if `~/.omp` is absent |

It never overwrites an existing file or a symlink pointing elsewhere — it reports and exits 1.

OMP uses the `lib.mjs` next to its extension package, not `~/.claude/skill-router`. Existing Claude installations and links are left untouched.

### Two front ends, one implementation

`server.mjs` (MCP, stdio) and `omp-extension/index.ts` (OMP native tools) are
transport shells only. Both index and both tool bodies (`searchWithFallback`,
`loadSkillById`) live in `lib.mjs`, so the two can't drift.

## Checking tool references

`skill-router validate <skill-dir> --tool-inventory tool_read,tool_write,skill_search`
warns once per file for each unknown tool in the bundle. Use standalone names
such as `tool_read` or `mcp__server__read`, or mark other names explicitly
as `tool: skill_search`. Matching is exact and case-sensitive: `tool_read2`
is not `tool_read`. Warnings do not fail validation.

Library callers can pass `toolInventory` (an array or `Set` of names) to
`validateSkillDir`. Omit the inventory to skip the check; an empty inventory
declares that no tools are available.

## Skill evolution (`skill-router evolve`)

Closed-loop, fail-closed drafting of a skill from failures. Lessons come from
`--lessons-json '["..."]'` / `--lessons-file PATH` and from recent failures in
`~/.local/state/skill-router/outcomes.jsonl`.

```bash
skill-router evolve "stabilise flaky CI tests" --out /tmp/evo --lessons-json '["db timeout in CI"]' \
  --backend claude-sdk --max-tokens 1500 --json   # backends: auto (pi, then codex) | claude-sdk | codex | pi
skill-router pack "<task>" --out DIR --quota-tier tight --context-window 32000 --difficulty easy --use-outcomes
```

- The draft is staged in a private dir under `--out`, promoted to `<out>/evolved/<slug>` only if
  `validateSkillDir` (strict security, quality floor 25) **and** the token cap (default 1500) pass, and
  deleted on any rejection. It refuses an `--out` inside `~/.claude`, `~/.gemini`, `~/.agents` or `~/.codex`.
- The built-in static gate always blocks prompt-injection phrases, `exfiltrate`, a `$…KEY/TOKEN/SECRET`
  sent in a curl/wget URL or body, `<system>` override tags, and links that escape the skill bundle —
  with or without the `skillspector` binary. A missing scanner fails closed unless `--allow-missing-scanner`.
- Accepted candidates are tracked in `~/.local/state/skill-router/candidates.json`
  (`vault.mjs`: `recordCandidateState`, `evaluateCandidateLifecycle`):
  Pending drafts become verified after strict revalidation. A failed safety check can demote
  a draft at any time the gate runs. Graduation also requires an independent comparison.
  Copying a skill into the vault stays an explicit `skill-router graduate`.
- Backends: `claude-sdk` = headless `claude --print --model sonnet` (no tools/MCP/hooks), `codex` =
  `codex exec -m gpt-6.3-astra -s read-only`. Library callers can inject `generator` to skip the LLM.

### Outcome credit and independent comparisons

`summarizeOutcomes` keeps the first logged observation of each run/unit pair for the optional
routing prior. `loggedRows` includes every boolean outcome. `repeatedRows`, `mixedUnits`,
`firstPasses` and `everPassed` distinguish repeated entries from recoveries. A later pass can
also be a disputed result. Records without both IDs remain individual observations.
For failure lessons, each code counts once per run/unit. The underlying log stays append-only.

Observed lift is advisory. Without an independent reader, automatic performance decisions
hold. This applies to both positive and negative historical lift. Registrations bind the complete staged tree. Graduation
retains the candidate ID, draft ID, SKILL.md digest, bundle digest and independent receipt
digest. The bundle digest includes ordered relative paths, file bytes, directory entries
and member modes. Links, special files and incomplete reads invalidate eligibility.

Ledger reads and subsequent evaluations recheck the staged tree. A missing bundle,
a different tree or an older graduation without bound proof returns `state: "held"` and
`eligible: false`, preserving the recorded history. Re-register and review the new bundle.
Restoring exactly the reviewed bytes and member modes restores the local match. This
local check cannot detect withdrawal by an external evaluator or ledger tampering.

The optional library callback `readVerifiedTrial({ id, draftId, skillSha256, bundleSha256 })` must come
from a trusted evaluator outside the candidate. That host verifies provenance, blinding,
the complete frozen case set, the held-out split and the one changed skill slot before
returning a report. Do not pass through untrusted JSON, model judgments or raw log rows.
There is no default external reader. The report repeats those four identity fields and adds

- `receiptSha256`, a digest of the independently retained result, and `heldOutProject`.
- `cases`, each with a `project` and three arms named `baseline` (skill off), `placebo`
  (inert replacement) and `candidate` (skill on). Each arm contains `runId`, `unitId`,
  `attempt: 1`, boolean `passed`, `inputSha256` and `conditionsSha256`. Use lowercase hex
  digests. Conditions cover revision, model, harness, budget, other skills and grading.
  See the `trial` fixture in `test-evolve.mjs`.

Inputs must be unique across cases and identical across arms of a case. Arms must match
on conditions, use distinct run/unit pairs, and agree on the two control outcomes. A
performance transition needs at least five changed outcomes (or more with `minUses`),
all in one direction with at least one change inside and outside the held-out project.
The five-case floor is a conservative policy choice, not a statistical guarantee.
A negative decision also requires paired lift below `demoteBelow` (default −0.15).
Candidate updates serialize across processes. A review holds if the draft or state
changed meanwhile. If a writer is interrupted, confirm no writer is running before
removing an abandoned empty `candidates.json.lock` directory next to the ledger.
The low-level `recordCandidateState` cannot issue graduation proof. Explicit manual
installation of an unregistered bundle uses the existing safety checks and makes no
trial claim. A registered source path also requires current eligibility before copying.

Use a dedicated empty directory for `pack --out`, or reuse the same pack path.
Repacking refuses unexpected files or directories, including inside generated
skills and the Claude plugin. Keep personal files outside the pack.
A missing, rejected or count-limited pin produces `gap: true` and appears in
`missingPins`. If interrupted during replacement, the previous pack may be in
`.<output-name>-backup-*/old` beside the output; restore it if the output is absent.
`graduate --push` also pushes when the skill is unchanged or `--no-commit` is set.

## Test

```bash
npm test
```

Self-contained — every test builds a fixture skill tree in a temp `HOME`, never
touching the machine's real library:

- `test.mjs` — the three tools over real stdio JSON-RPC, against a fixture with a
  symlinked skill, a block-scalar description, an excluded plugin-cache entry,
  and a shadowed vault duplicate.
- `test-install.mjs` — `install.mjs` is idempotent, repairs a dangling link, and
  refuses to clobber anything else.
- `test-evolve.mjs` — `evolveSkill` admission and fail-closed rejection, the candidate lifecycle,
  and the `pack`/`evolve` CLI wiring, with fake `claude`/`codex` executables instead of live LLMs.
- `test-audit.mjs` — every `audit.mjs` detector fires (malformed, dangling,
  shadowed, near-duplicate) and the walk terminates on a symlink cycle.

## Maintenance

```bash
node audit.mjs
```

Reports malformed `SKILL.md` files, dangling symlinks, cross-root shadowing, and
near-duplicate content over the **real** library. Exits 1 if it finds anything —
including informational shadowing — so don't wire it into CI as a pass/fail gate.

## Security note

The indexer follows symlinks out of the skill roots and will index any
`SKILL.md` they reach — so don't point skill roots at (or install skill
bundles containing symlinks to) untrusted or sensitive locations. Loaded
skill content is returned as data, never executed.

## Credits

The scoring approach is ported from the Hermes lazy-router plugin in
[agency-agents](https://github.com/msitarzewski/agency-agents) (MIT, AgentLand
Contributors) — the pattern of exposing a large roster as a few search tools
instead of preloading everything.

## License

MIT
