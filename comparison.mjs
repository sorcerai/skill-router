// Only the host's independent evaluator may provide a complete, frozen trial.
// No local outcome, skill metadata or candidate-provided verdict enters this path.
const digest = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const label = (v) => typeof v === "string" && v.length > 0 && v === v.trim();
const hold = (reason) => ({ action: "hold", reason });

export async function compareSkill(draft, readVerifiedTrial, minUses, demoteBelow) {
  if (!draft || typeof readVerifiedTrial !== "function") return hold("awaiting verified paired evidence");
  let trial;
  try {
    trial = await readVerifiedTrial(Object.freeze(draft));
  } catch {
    return hold("independent evidence unavailable");
  }
  if (!trial || trial.draftId !== draft.draftId || trial.id !== draft.id ||
      !digest(draft.skillSha256) || !digest(draft.bundleSha256) ||
      trial.skillSha256 !== draft.skillSha256 || trial.bundleSha256 !== draft.bundleSha256 ||
      !digest(trial.receiptSha256) || !label(trial.heldOutProject) || !Array.isArray(trial.cases) || !trial.cases.length) {
    return hold("missing or stale trial");
  }
  const inputs = new Set();
  const units = new Set();
  let wins = 0, losses = 0, transferChanges = 0;
  for (const c of trial.cases) {
    if (!label(c?.project) || !digest(c.baseline?.inputSha256) || !digest(c.baseline.conditionsSha256) ||
        inputs.has(c.baseline.inputSha256)) return hold("invalid or repeated input");
    inputs.add(c.baseline.inputSha256);
    // Conditions bind the revision, model, harness, limits, other skills and grading rule.
    for (const arm of [c.baseline, c.placebo, c.candidate]) {
      if (!label(arm?.runId) || !label(arm.unitId) || arm.attempt !== 1 || typeof arm.passed !== "boolean" ||
          arm.inputSha256 !== c.baseline.inputSha256 || arm.conditionsSha256 !== c.baseline.conditionsSha256) {
        return hold("unmatched trial arm or retry");
      }
      const key = JSON.stringify([arm.runId, arm.unitId]);
      if (units.has(key)) return hold("reused trial unit");
      units.add(key);
    }
    if (c.baseline.passed !== c.placebo.passed) return hold("unstable placebo control");
    if (c.candidate.passed === c.baseline.passed) continue;
    if (c.candidate.passed) wins++;
    else losses++;
    if (c.project === trial.heldOutProject) transferChanges++;
  }

  const pairs = inputs.size;
  const lift = (wins - losses) / pairs;
  const summary = { receiptSha256: trial.receiptSha256, pairs, wins, losses, lift };
  // Conservative floor for state changes, not a fleet-wide significance claim.
  const enough = Number.isSafeInteger(minUses) && minUses > 0 && wins + losses >= Math.max(5, minUses);
  if (!enough || !transferChanges || transferChanges === wins + losses || (wins && losses)) {
    return { ...summary, ...hold("insufficient consistent evidence across projects") };
  }
  const action = wins ? "graduate" : Number.isFinite(demoteBelow) && lift < demoteBelow ? "demote" : "hold";
  return { ...summary, action, reason: "paired lift " + lift.toFixed(3) + " over " + pairs + " cases, receipt " + trial.receiptSha256 };
}
