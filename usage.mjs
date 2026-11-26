// Append-only JSONL usage telemetry for Tier-0 trim (`trim --dry-run`) and graduation.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function usageLogPath(home = process.env.HOME || os.homedir()) {
  return path.join(home, ".local", "state", "skill-router", "usage.jsonl");
}

export async function recordUsage(entry, home = null) {
  const file = usageLogPath(home || process.env.HOME || os.homedir());
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const row = { ts: new Date().toISOString(), ...entry };
    await appendFile(file, JSON.stringify(row) + "\n", "utf8");
  } catch {
    // Telemetry must never fail routing or tool calls.
  }
}

export async function summarizeUsage(home = null) {
  const file = usageLogPath(home || process.env.HOME || os.homedir());
  const counts = new Map();
  let totalEvents = 0;
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { totalEvents: 0, counts };
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      totalEvents++;
      const ids = [...(row.attachedIds || []), ...(row.id ? [row.id] : [])];
      for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
    } catch {
      // skip malformed log lines
    }
  }
  return { totalEvents, counts };
}
