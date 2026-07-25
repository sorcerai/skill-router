/**
 * Skill Router — OMP native extension.
 *
 * Lazy router over the local skill library, exposed as native OMP tools.
 * Shares the exact same index AND the same tool bodies as the Claude Code MCP
 * server by importing lib.mjs directly — this file is transport only.
 *
 * Lives in the repo and is symlinked into ~/.omp/agent/extensions by
 * install.mjs, so a harness update can't clobber it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Dynamic import of an absolute path outside this module's resolution graph;
// static import cannot resolve it. install.mjs guarantees the symlink exists.
const LIB = `${process.env.HOME ?? ""}/.claude/skill-router/lib.mjs`;

// lib.mjs types — the module exports these functions at runtime.
interface SkillRouterLib {
  buildIndex(): Promise<Record<string, number>>;
  searchWithFallback(query: unknown, limit: unknown): unknown;
  loadSkillById(id: unknown): Promise<unknown>;
}

let _lib: SkillRouterLib | null = null;
let _built = false;

async function lib(): Promise<SkillRouterLib> {
  if (!_lib) {
    const mod = await import(LIB);
    _lib = mod as SkillRouterLib;
  }
  if (!_built) {
    await _lib.buildIndex();
    _built = true;
  }
  return _lib;
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export default function skillRouterExtension(pi: ExtensionAPI) {
  const { z } = pi.zod;
  pi.setLabel("Skill Router");

  pi.on("session_start", async (_event, ctx) => {
    lib()
      .then(() => ctx.ui.notify("Skill router: ready", "info"))
      .catch((err) => ctx.ui.notify(`Skill router failed to load ${LIB}: ${err.message}`, "error"));
  });

  pi.registerTool({
    name: "skill_search",
    label: "Skill Search",
    description:
      "Search the local skill library; returns ranked skill ids to pass to skill_load. " +
      "Use concrete task keywords (e.g. 'web performance audit', 'cold email sequence'), " +
      "not filler words. If the top results look wrong, retry once with different domain terms.",
    parameters: z.object({
      query: z.string().describe("Concrete task keywords describing what you're trying to do."),
      limit: z.number().optional().describe("Max results (default 5, max 20)."),
    }),
    async execute(_id, params) {
      const m = await lib();
      return text(m.searchWithFallback(params.query, params.limit));
    },
  });

  pi.registerTool({
    name: "skill_load",
    label: "Skill Load",
    description: "Load the full SKILL.md content for a skill id (from skill_search) or name.",
    parameters: z.object({
      id: z.string().describe("Skill id or name (case-insensitive)."),
    }),
    async execute(_id, params) {
      const m = await lib();
      return text(await m.loadSkillById(params.id));
    },
  });

  pi.registerTool({
    name: "skill_reindex",
    label: "Skill Reindex",
    description: "Rescan the skill roots and rebuild the index. Returns counts per source.",
    parameters: z.object({}),
    async execute() {
      const m = await lib();
      return text(await m.buildIndex());
    },
  });
}
