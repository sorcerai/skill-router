#!/usr/bin/env node
// Lazy router over the local Claude Code skill library: search + load SKILL.md
// files by keyword overlap, so a caller can find a skill without scanning
// every directory itself.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { buildIndex, searchWithFallback, loadSkillById } from "./lib.mjs";

const server = new Server(
  { name: "skill-router", version: "0.1.0" },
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
      description:
        "Load the full SKILL.md content for a skill id (from skill_search) or name.",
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
    return textResult(searchWithFallback(args.query, args.limit));
  }

  if (name === "skill_load") {
    return textResult(await loadSkillById(args.id));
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
