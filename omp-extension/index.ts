/**
 * Skill Router — OMP native extension.
 *
 * Lazy router over the local skill library, exposed as native OMP tools.
 * Uses the sibling lib.mjs shipped with this transport, independent of any
 * separately installed Claude Code library.
 *
 * Lives in the repo and is symlinked into ~/.omp/agent/extensions by
 * install.mjs, so a harness update can't clobber it.
 */

import { type } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as router from "../lib.mjs";

const searchSchema = type({
  query: type("string").describe("Concrete task keywords describing what you're trying to do."),
  "limit?": type("number").describe("Max results (default 5, max 20)."),
});
const loadSchema = type({
  id: type("string").describe("Skill id or name (case-insensitive)."),
});

let _built = false;

async function lib() {
  if (!_built) {
    await router.buildIndex();
    _built = true;
  }
  return router;
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export default function skillRouterExtension(pi: ExtensionAPI) {
  pi.setLabel("Skill Router");

  pi.on("session_start", async (_event, ctx) => {
    lib()
      .then(() => ctx.ui.notify("Skill router: ready", "info"))
      .catch((err) => ctx.ui.notify(`Skill router failed to load: ${err.message}`, "error"));
  });

  pi.registerTool({
    name: "skill_search",
    label: "Skill Search",
    description:
      "Search the local skill library; returns ranked skill ids to pass to skill_load. " +
      "Use concrete task keywords (e.g. 'web performance audit', 'cold email sequence'), " +
      "not filler words. If the top results look wrong, retry once with different domain terms.",
    parameters: searchSchema,
    async execute(_id, params: typeof searchSchema.infer) {
      const m = await lib();
      return text(m.searchWithFallback(params.query, params.limit));
    },
  });

  pi.registerTool({
    name: "skill_load",
    label: "Skill Load",
    description: "Load the full SKILL.md content for a skill id (from skill_search) or name.",
    parameters: loadSchema,
    async execute(_id, params: typeof loadSchema.infer) {
      const m = await lib();
      return text(await m.loadSkillById(params.id));
    },
  });

  pi.registerTool({
    name: "skill_reindex",
    label: "Skill Reindex",
    description: "Rescan the skill roots and rebuild the index. Returns counts per source.",
    parameters: type({}),
    async execute() {
      const m = await lib();
      return text(await m.buildIndex());
    },
  });
}
