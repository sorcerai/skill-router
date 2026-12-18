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
  `pending → verified → graduated` (≥2 uses and lift > 0, re-validated each step) or
  `→ demoted` (≥2 uses and lift < −0.15). `graduated` is a state, not an install; copying a
  skill into the vault stays an explicit `skill-router graduate`.
- Backends: `claude-sdk` = headless `claude --print --model sonnet` (no tools/MCP/hooks), `codex` =
  `codex exec -m gpt-6.3-astra -s read-only`. Library callers can inject `generator` to skip the LLM.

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
