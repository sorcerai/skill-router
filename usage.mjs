// Append-only JSONL usage telemetry for Tier-0 trim and advisory routing.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function usageLogPath(home = process.env.HOME || os.homedir()) {
  return path.join(home, ".local", "state", "skill-router", "usage.jsonl");
}

// Appends one timestamped row; returns whether it landed. Telemetry must never fail routing or tool calls.
async function appendJsonl(file, entry) {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

export async function recordUsage(entry, home = null) {
  return appendJsonl(usageLogPath(home || process.env.HOME || os.homedir()), entry);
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

// Bellwether run outcomes: separate append-only log so pass/fail telemetry never
// mixes with the Tier-0 trim usage counts above.
export function outcomesLogPath(home = process.env.HOME || os.homedir()) {
  return path.join(home, ".local", "state", "skill-router", "outcomes.jsonl");
}

export async function recordOutcome(entry, home = null) {
  return appendJsonl(outcomesLogPath(home || process.env.HOME || os.homedir()), entry);
}

// Laplace smoothing: a 1-for-1 skill is not "perfect" and a 0-for-1 skill is not "hopeless",
// so low-sample skills are not starved by the empirical prior.
const laplace = (passes, n) => (passes + 1) / (n + 2);

// Parsed outcome rows in append order; a missing log or malformed lines are skipped, never thrown.
async function readOutcomeRows(home) {
  let text = "";
  try {
    text = await readFile(outcomesLogPath(home || process.env.HOME || os.homedir()), "utf8");
  } catch {
    return []; // no outcomes recorded yet
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object") rows.push(row);
    } catch {
      // skip malformed log lines
    }
  }
  return rows;
}

const signalId = (v) => typeof v === "string" && /^[a-z0-9_.:/-]{1,64}$/.test(v);

function validTimestamp(ts) {
  if (typeof ts !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(ts)) return false;
  // Date.parse alone accepts non-ISO text and rolls impossible dates into the next month.
  const day = ts.slice(0, 10);
  return Number.isFinite(Date.parse(ts)) && new Date(day).toISOString().startsWith(day);
}

const unitKey = (row) => (
  typeof row.runId === "string" && row.runId.trim() && typeof row.unitId === "string" && row.unitId.trim()
    ? JSON.stringify([row.runId, row.unitId]) : null
);

// Only validated identifiers from the last `limit` failed runs may enter a generation prompt.
export async function recentFailureSignals(home = null, { limit = 50, top = 5 } = {}) {
  const seen = new Set();
  const failed = (await readOutcomeRows(home))
    .filter((r) => r.passed === false && validTimestamp(r.ts) && (r.failureCode == null || signalId(r.failureCode)))
    .filter((r) => {
      const key = unitKey(r);
      if (!key) return true;
      const failure = JSON.stringify([key, r.failureCode ?? "unspecified"]);
      if (seen.has(failure)) return false;
      seen.add(failure);
      return true;
    })
    .slice(-limit);
  const byCode = new Map();
  for (const row of failed) {
    const code = row.failureCode ?? "unspecified";
    const sig = byCode.get(code) || { code, count: 0, skills: new Set() };
    sig.count++;
    for (const id of [...(Array.isArray(row.attachedIds) ? row.attachedIds : []), ...(Array.isArray(row.synthesizedIds) ? row.synthesizedIds : [])]) {
      if (signalId(id) && sig.skills.size < 5) sig.skills.add(id);
    }
    byCode.set(code, sig);
  }
  const signals = [...byCode.values()]
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
    .slice(0, top)
    .map((s) => ({ code: s.code, count: s.count, skills: [...s.skills] }));
  return { totalFailures: failed.length, signals };
}

// `since` (ISO timestamp) restricts the whole window, baseline included, to rows logged at or after it, so a
// re-evolved skill is judged only on runs made after the new draft existed. Rows without a parsable `ts` are excluded then.
export async function summarizeOutcomes(home = null, { since = null } = {}) {
  let totalRuns = 0;
  let totalPasses = 0, loggedRows = 0, mixedUnits = 0, recoveredUnits = 0;
  const first = new Map();
  const acc = new Map();
  const cutoff = since == null ? null : Date.parse(since);
  for (const row of await readOutcomeRows(home)) {
    if (cutoff != null && !(Date.parse(row.ts) >= cutoff)) continue;
    // Bellwether appends attempts. A retry or a replay is not a second independent task.
    // Keep the first observation for ranking. Later observations still expose recoveries.
    if (typeof row.passed !== "boolean") continue;
    loggedRows++;
    const passed = row.passed;
    const key = unitKey(row);
    if (key) {
      const previous = first.get(key);
      if (previous) {
        if (!previous.mixed && previous.passed !== passed) {
          previous.mixed = true;
          mixedUnits++;
          if (passed) recoveredUnits++;
        }
        continue;
      }
      first.set(key, { passed, mixed: false });
    }
    totalRuns++;
    if (passed) totalPasses++;
    // Attachment is an association only. It must never determine the candidate lifecycle.
    const ids = new Set([
      ...(Array.isArray(row.attachedIds) ? row.attachedIds : []),
      ...(Array.isArray(row.synthesizedIds) ? row.synthesizedIds : []),
    ]);
    for (const id of ids) {
      const s = acc.get(id) || { uses: 0, passes: 0, fails: 0, reworkTotal: 0, tokensTotal: 0 };
      s.uses++;
      if (passed) s.passes++;
      else s.fails++;
      s.reworkTotal += Number(row.reworkRounds) || 0;
      s.tokensTotal += Number(row.tokensUsed) || 0;
      acc.set(id, s);
    }
  }

  const baselinePassRate = laplace(totalPasses, totalRuns);
  const bySkill = new Map();
  for (const [id, { tokensTotal, ...stats }] of acc) {
    const avgTokens = tokensTotal / stats.uses;
    const passRate = laplace(stats.passes, stats.uses);
    const lift = passRate - baselinePassRate;
    // Floor at 0.25k tok so tiny skills cannot earn an unbounded per-token multiple.
    const liftPerKTok = lift / Math.max(avgTokens / 1000, 0.25);
    bySkill.set(id, { ...stats, avgTokens, passRate, lift, liftPerKTok });
  }
  return {
    totalRuns, baselinePassRate, bySkill, loggedRows, repeatedRows: loggedRows - totalRuns,
    mixedUnits, recoveredUnits, firstPasses: totalPasses, everPassed: totalPasses + recoveredUnits,
  };
}
