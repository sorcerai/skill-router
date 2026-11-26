#!/usr/bin/env node
// Lazy router over the local skill library: search + load SKILL.md files cleanly
// without preloading hundreds of skill descriptions into main context.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildIndex, loadSkillById, searchWithFallback } from "./lib.mjs";
import { recordUsage } from "./usage.mjs";

const server = new Server(
  { name: "skill-router", version: "0.2.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "skill_search",
      description:
        "Search the local skill library; returns ranked skill ids to pass to skill_load. Use concrete task keywords (e.g. 'web performance audit', 'cold email sequence'), not filler words. If the top results look wrong, retry once with different domain terms.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Concrete task keywords describing what you're trying to do." },
          limit: { type: "number", description: "Max results (default 5, max 20)." },
        },
        required: ["query"],
      },
    },
    {
      name: "skill_load",
      description: "Load the full SKILL.md content for a skill id (from skill_search) or name.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Skill id or name (case-insensitive)." },
        },
        required: ["id"],
      },
    },
    {
      name: "skill_reindex",
      description: "Rescan the skill roots and rebuild the index. Returns counts per source.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === "skill_search") {
    const res = searchWithFallback(args.query, args.limit);
    await recordUsage({
      event: "mcp_search",
      query: String(args.query || ""),
      attachedIds: Array.isArray(res) ? res.map((r) => r.id) : [],
    });
    return textResult(res);
  }

  if (name === "skill_load") {
    const res = await loadSkillById(args.id);
    if (!res.error) await recordUsage({ event: "mcp_load", id: res.id });
    return textResult(res);
  }

  if (name === "skill_reindex") {
    const counts = await buildIndex();
    return textResult(counts);
  }

  throw new Error(`Unknown tool: ${name}`);
});

await buildIndex();
const transport = new StdioServerTransport();
await server.connect(transport);
