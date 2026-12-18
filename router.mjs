// Clean-room two-stage lexical hybrid skill router:
// Okapi BM25 over frontmatter metadata + full-body scoring, exact/alias boost,
// role/harness affinity, negation penalty, and calibrated confidence gating.
import { queryTokens, termList, tokens, slugify } from "./lib.mjs";

const DEFAULT_MIN_CONFIDENCE = 0.35;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

function tfMap(terms) {
  const counts = new Map();
  for (const t of terms) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

export function parseQueryContext(query, options = {}) {
  const raw = String(query ?? "").trim();
  const lower = raw.toLowerCase();

  // Extract explicit negations ("not prisma", "without rails", "avoid docker", "no playwright")
  const negatedTerms = new Set();
  for (const m of lower.matchAll(/\b(?:not|no|without|avoid|skip|except)\s+([a-z0-9_.-]{2,})/g)) {
    negatedTerms.add(m[1]);
    for (const part of m[1].split(/[^a-z0-9]+/).filter((x) => x.length >= 2)) {
      negatedTerms.add(part);
    }
  }

  const posText = lower.replace(/\b(?:not|no|without|avoid|skip|except)\s+[a-z0-9_.-]+/g, " ");
  const qTokens = [...queryTokens(posText || lower)].filter((t) => !negatedTerms.has(t));
  const finalTokens = qTokens.length ? qTokens : [...queryTokens(lower)];

  return {
    raw,
    lower,
    tokens: finalTokens,
    negatedTerms,
    kind: options.kind || null,
    harness: options.harness || null,
    explicitSkills: Array.isArray(options.explicitSkills) ? options.explicitSkills.map(slugify).filter(Boolean) : [],
  };
}

export function buildRouterCorpus(itemsIterable) {
  const items = [...itemsIterable];
  const docs = [];
  const metaDf = new Map();
  const bodyDf = new Map();
  let totalMetaLen = 0;
  let totalBodyLen = 0;

  for (const item of items) {
    const metaText = [item.id, item.name, item.description, ...(item.tags || []), ...(item.roles || [])].join(" ");
    const metaTerms = termList(metaText);
    const bodyTerms = termList(item.bodyForScoring || "");
    const metaTf = tfMap(metaTerms);
    const bodyTf = tfMap(bodyTerms);

    for (const t of metaTf.keys()) metaDf.set(t, (metaDf.get(t) || 0) + 1);
    for (const t of bodyTf.keys()) bodyDf.set(t, (bodyDf.get(t) || 0) + 1);

    totalMetaLen += metaTerms.length;
    totalBodyLen += bodyTerms.length;
    docs.push({
      item,
      metaTf,
      metaLen: Math.max(metaTerms.length, 1),
      bodyTf,
      bodyLen: Math.max(bodyTerms.length, 1),
      metaLower: metaText.toLowerCase(),
      nameLower: item.name.toLowerCase(),
      nameTokens: tokens(item.name.replace(/-/g, " ")),
    });
  }

  const nDocs = Math.max(docs.length, 1);
  return {
    nDocs,
    docs,
    metaDf,
    bodyDf,
    avgMetaLen: Math.max(totalMetaLen / nDocs, 1),
    avgBodyLen: Math.max(totalBodyLen / nDocs, 1),
  };
}

function bm25Field(tf, docLen, avgDocLen, dfMap, nDocs, qTokens) {
  let score = 0;
  for (const q of qTokens) {
    const freq = tf.get(q) || 0;
    if (!freq) continue;
    const df = dfMap.get(q) || 0;
    const idf = Math.log(1 + (nDocs - df + 0.5) / (df + 0.5));
    const tfNorm = (freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / avgDocLen)));
    score += idf * tfNorm;
  }
  return score;
}

export function scoreDoc(doc, ctx, corpus) {
  const { item } = doc;
  const qTokens = ctx.tokens;
  if (!qTokens.length) return { confidence: 0, breakdown: { meta: 0, body: 0, exact: 0, adjustment: 0 } };

  const metaRaw = bm25Field(doc.metaTf, doc.metaLen, corpus.avgMetaLen, corpus.metaDf, corpus.nDocs, qTokens);
  const bodyRaw = bm25Field(doc.bodyTf, doc.bodyLen, corpus.avgBodyLen, corpus.bodyDf, corpus.nDocs, qTokens);

  // Corpus-aware saturation so scores stay comparable across small test fixtures (N=4)
  // and large vaults (N=300+), while single incidental tokens never clear the 0.35 floor.
  const qNorm = Math.max(Math.min(qTokens.length, 4), 1.5);
  const idfScale = Math.max(Math.log(1 + corpus.nDocs) * 0.75, 1.15);
  const metaNorm = Math.min(metaRaw / (qNorm * idfScale * 0.9), 1);
  const bodyNorm = Math.min(bodyRaw / (qNorm * idfScale * 1.15), 1);
  const bodyHits = qTokens.reduce((n, t) => n + (doc.bodyTf.has(t) ? 1 : 0), 0);
  const combinedHits = qTokens.reduce((n, t) => n + (doc.metaTf.has(t) || doc.bodyTf.has(t) || doc.nameTokens.has(t) ? 1 : 0), 0);
  const bodyCoverage = bodyHits / qTokens.length;
  const coverage = combinedHits / qTokens.length;

  let exact = 0;
  let exactFull = 0;
  if (ctx.lower && (ctx.lower === item.id || ctx.lower === doc.nameLower)) {
    exact = 1.0;
    exactFull = 1.0;
  } else if (ctx.lower.length >= 5 && doc.metaLower.includes(ctx.lower)) {
    exact = 0.65;
    exactFull = 0.65;
  } else if (qTokens.some((t) => t === item.id || (t.length >= 4 && doc.nameTokens.has(t)))) {
    exact = 0.7 * (qTokens.length > 1 ? coverage : 1);
  } else {
    const nameHits = qTokens.filter((t) => doc.nameTokens.has(t) || doc.nameLower.includes(t)).length;
    if (nameHits > 0) exact = Math.min(0.35 + 0.2 * nameHits, 0.85) * (qTokens.length > 1 ? coverage : 1);
  }

  let adjustment = 0;
  if (ctx.kind && item.roles?.length && item.roles.includes(ctx.kind)) adjustment += 0.12;
  if (ctx.harness && item.harnesses?.length && item.harnesses.includes(ctx.harness)) adjustment += 0.08;

  if (adjustment > 0 && exactFull < 0.65) {
    adjustment *= coverage;
  }

  // Negation suppression ("not X", "avoid Y") + frontmatter negative_triggers.
  for (const neg of ctx.negatedTerms) {
    if (doc.nameTokens.has(neg) || doc.nameLower.includes(neg) || (item.tags || []).some((t) => t.toLowerCase().includes(neg))) {
      adjustment -= 0.4;
    }
  }
  for (const trig of item.negativeTriggers || []) {
    const tLow = String(trig).toLowerCase();
    if (tLow && ctx.lower.includes(tLow)) adjustment -= 0.35;
  }

  // Require at least some lexical evidence before adjustments apply.
  // Allow strong multi-term body-only matches to clear precision floor without inflating single-word noise.
  const combinedField = Math.max(
    0.55 * metaNorm + 0.30 * bodyNorm,
    0.56 * bodyNorm * (0.4 + 0.6 * bodyCoverage),
  );
  const base = combinedField + 0.15 * exact;
  let confidence = base <= 0.02 ? 0 : Math.max(0, Math.min(1, base + adjustment));
  if (qTokens.length >= 3 && combinedHits <= 1 && exactFull === 0) {
    confidence = Math.min(confidence, 0.3);
  }

  return {
    confidence: Number(confidence.toFixed(4)),
    breakdown: {
      meta: Number(metaNorm.toFixed(3)),
      body: Number(bodyNorm.toFixed(3)),
      exact: Number(exact.toFixed(3)),
      adjustment: Number(adjustment.toFixed(3)),
    },
  };
}

// Empirical prior from Bellwether outcomes (usage.mjs summarizeOutcomes().bySkill):
// lift-per-kilotoken scaled to points clamped to [-3, +4] by sample confidence min(1, uses/5),
// then weighted into confidence units (max +0.20 / min -0.15) so it nudges ranking without
// overriding lexical evidence. Pinned skills never receive it.
const OUTCOME_POINTS_PER_LIFT = 4;
const OUTCOME_POINT_WEIGHT = 0.05;

function outcomeAdjustment(stat) {
  if (!stat || !(stat.uses >= 1)) return 0;
  const points = Math.max(-3, Math.min(4, (stat.liftPerKTok || 0) * OUTCOME_POINTS_PER_LIFT * Math.min(1, stat.uses / 5)));
  return Number((points * OUTCOME_POINT_WEIGHT).toFixed(4));
}

export function routeTask(query, itemsIterable, options = {}) {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const maxSkills = Math.max(1, Number(options.maxSkills ?? options.k ?? 4));
  const maxTokens = Math.max(500, Number(options.maxTokens ?? 8000));
  const ctx = parseQueryContext(query, options);
  const corpus = buildRouterCorpus(itemsIterable);
  // Accept either the summarizeOutcomes() result or its bySkill Map; omitted -> no prior, byte-identical ranking.
  const stats = options.outcomeStats || options.outcomesMap || null;
  const outcomeBySkill = stats instanceof Map ? stats : stats?.bySkill instanceof Map ? stats.bySkill : null;

  const scored = [];
  const docById = new Map();
  for (const doc of corpus.docs) {
    docById.set(doc.item.id, doc);
    const { confidence, breakdown } = scoreDoc(doc, ctx, corpus);
    const pinned = ctx.explicitSkills.includes(doc.item.id);
    breakdown.outcome = pinned || !outcomeBySkill ? 0 : outcomeAdjustment(outcomeBySkill.get(doc.item.id));
    if (confidence > 0 || pinned) {
      scored.push({
        id: doc.item.id,
        name: doc.item.name,
        description: doc.item.description,
        source: doc.item.source,
        path: doc.item.path,
        realPath: doc.item.realPath,
        bodyTokens: doc.item.bodyTokens,
        descriptionTokens: doc.item.descriptionTokens,
        confidence,
        breakdown,
        pinned,
      });
    }
  }

  // Boost explicitly pinned skills to top while still reporting missing pins.
  const missingPins = ctx.explicitSkills.filter((id) => !docById.has(id));
  // Rank on lexical confidence + empirical outcome prior; rounding keeps true ties on stable corpus order.
  const rank = (c) => Number((c.confidence + c.breakdown.outcome).toFixed(4));
  scored.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return rank(b) - rank(a);
  });

  const selected = [];
  let estimatedTokens = 0;
  for (const cand of scored) {
    if (selected.length >= maxSkills) break;
    if (!cand.pinned && cand.confidence < minConfidence) continue;
    const skillCost = (cand.bodyTokens || 0) + (cand.descriptionTokens || 0);
    if (!cand.pinned && estimatedTokens + skillCost > maxTokens) continue;
    selected.push(cand);
    estimatedTokens += skillCost;
  }

  let decision = "route";
  if (!selected.length || missingPins.length) {
    decision = "gap";
  } else if (
    options.reviewAmbiguous &&
    scored.length >= 2 &&
    !scored[0].pinned &&
    scored[0].confidence - scored[1].confidence < 0.04
  ) {
    decision = "review";
  }

  const topConfidence = selected[0]?.confidence ?? scored[0]?.confidence ?? 0;
  return {
    query: ctx.raw,
    decision,
    confidence: topConfidence,
    minConfidence,
    gap: decision === "gap",
    selected,
    candidates: scored.slice(0, Math.max(maxSkills, 8)),
    missingPins,
    missingCapabilities: decision === "gap" ? ctx.tokens : [],
    estimatedTokens,
  };
}
