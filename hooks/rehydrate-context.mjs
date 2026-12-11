#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { parseArgs } from "node:util";
import { matchConditionalContext } from "../conditional.mjs";

const MAX_PATHS = 256;

async function dirtyFiles(cwd) {
  const prefix = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd, encoding: "utf8" });
  if (prefix.status !== 0) return [];
  const repoPrefix = prefix.stdout.slice(0, -1); // Preserve whitespace that belongs to the path.
  const git = spawn("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--", "."], {
    cwd, stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(git, "close").catch(() => []);
  const files = [];
  let pending = "";
  let skipSource = false;
  scan: for await (const chunk of git.stdout.setEncoding("utf8")) {
    const records = (pending + chunk).split("\0");
    pending = records.pop();
    for (const record of records) {
      if (skipSource) {
        skipSource = false;
        continue;
      }
      // Rename/copy entries list the destination first, then a separate source record.
      skipSource = /^[RC]|^.[RC]/.test(record);
      const file = record.slice(3);
      if (!file.startsWith(repoPrefix) || file.length === repoPrefix.length) continue;
      files.push(file.slice(repoPrefix.length));
      if (files.length === MAX_PATHS) {
        git.kill();
        // Exit the iterator before waiting for close so unread stdout is released.
        break scan;
      }
    }
  }
  const [code] = await closed;
  return code === 0 || files.length === MAX_PATHS ? files : [];
}

try {
  const { values } = parseArgs({ options: {
    cwd: { type: "string" },
    files: { type: "string" },
    task: { type: "string" },
    "max-bytes": { type: "string" },
    format: { type: "string" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("Usage: rehydrate-context.mjs [--cwd DIR] [--files a,b] [--task TEXT] [--max-bytes N] [--format claude-hook|markdown|json]\n" +
      "Reads optional hook JSON on stdin. Defaults to 6144 bytes, Git dirty paths, and markdown without a hook event.");
    process.exit(0);
  }

  let raw = "";
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin.setEncoding("utf8")) raw += chunk;
  }
  const input = raw.trim() ? JSON.parse(raw) : {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("stdin must be a JSON object");

  const rawMax = values["max-bytes"];
  const maxBytes = rawMax === undefined ? (input.maxBytes === undefined ? 6144 : input.maxBytes)
    : rawMax.trim() ? Number(rawMax) : NaN;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new Error("--max-bytes must be a nonnegative integer");

  const eventName = input.hook_event_name;
  const format = values.format ?? (eventName === undefined ? "markdown" : "claude-hook");
  if (!["claude-hook", "markdown", "json"].includes(format)) throw new Error("--format must be claude-hook, markdown, or json");
  const rootDir = path.resolve(values.cwd ?? input.cwd ?? process.cwd());
  const files = values.files === undefined ? (input.files ?? await dirtyFiles(rootDir))
    : values.files.split(",").map((file) => file.trim()).filter(Boolean);
  const task = values.task ?? input.task ?? input.prompt;
  const result = matchConditionalContext({ rootDir, files, task, maxBytes });
  if (result.matched.length) {
    if (format === "json") console.log(JSON.stringify(result));
    else {
      const markdown = result.matched.map(({ path, content }) => `## ${path}\n${content}`).join("\n\n");
      console.log(format === "markdown" ? markdown : JSON.stringify({
        hookSpecificOutput: { hookEventName: eventName || "PostCompact", additionalContext: markdown },
      }));
    }
  }
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exitCode = 2;
}
