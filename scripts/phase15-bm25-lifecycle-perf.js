/**
 * Phase 15 — BM25 lifecycle + performance measurements on the approved chart.
 *
 *   node scripts/phase15-bm25-lifecycle-perf.js
 *
 * Does not modify clinical source records. Writes hashed metrics only.
 */

require("dotenv").config();
process.env.ENABLE_GEMINI_TOOLS = process.env.ENABLE_GEMINI_TOOLS || "1";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const db = require("../config/db");
const { createClinicalContext } = require("../services/clinicalContextService");
const {
  assessPatientBm25Index,
  ensurePatientBm25Index,
  INDEX_STATES,
} = require("../services/bm25/clinicalBm25Indexer");
const {
  searchLexical,
  loadLivePassages,
  rankPassages,
} = require("../services/bm25/clinicalBm25SearchService");
const { loadPhase8ChartIds } = require("./lib/phase8StableChart");
const { closeOwnedTestResources } = require("./lib/testProcessCleanup");

const outPath = path.join(__dirname, "..", "..", "phase15-bm25-lifecycle-results.json");
const SEARCH_RUNS = Math.max(1, Number(process.env.PHASE15_SEARCH_RUNS) || 3);

function hashId(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
}

function median(values) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function main() {
  const pool = await db.getPool();
  const chart = await loadPhase8ChartIds(db);
  const context = createClinicalContext({
    actorId: process.env.PHASE15_ACTOR_ID || randomUUID(),
    practiceId: chart.practiceId,
    patientId: chart.patientId,
    epoch: 1,
  });

  const report = {
    generatedAt: null,
    chart: {
      selection: chart.selection,
      practiceIdHash: hashId(chart.practiceId),
      patientIdHash: hashId(chart.patientId),
    },
    lifecycle: {},
    coldIndex: {},
    durableSearch: {},
    indexedVsLive: {},
    provenance: {},
    authorization: {},
    summary: {},
  };

  const before = await assessPatientBm25Index(pool, context);
  report.lifecycle.before = {
    state: before.state,
    expectedPassageCount: before.expectedPassageCount,
    indexedPassageCount: before.indexedPassageCount,
    staleHashCount: before.staleHashCount,
    missingPassageCount: before.missingPassageCount,
    orphanIndexedCount: before.orphanIndexedCount,
    needsReindex: before.needsReindex,
  };

  // Cold/forced reindex timing (bulk upsert path)
  const coldStarted = performance.now();
  const cold = await ensurePatientBm25Index(pool, context, { force: true });
  const coldMs = Math.round(performance.now() - coldStarted);
  report.coldIndex = {
    ms: coldMs,
    passageCount: cold.passageCount,
    noteCount: cold.noteCount,
    reason: cold.reason,
    priorState: cold.priorState || null,
    phase14BaselineMs: 286000,
  };

  const after = await assessPatientBm25Index(pool, context);
  report.lifecycle.after = {
    state: after.state,
    expectedPassageCount: after.expectedPassageCount,
    indexedPassageCount: after.indexedPassageCount,
    staleHashCount: after.staleHashCount,
    missingPassageCount: after.missingPassageCount,
    orphanIndexedCount: after.orphanIndexedCount,
    needsReindex: after.needsReindex,
  };

  // Simulated partial recovery: delete one indexed row then ensure
  let partialRecovery = null;
  try {
    await pool.execute(
      `
        DELETE FROM clinical_bm25_passages
         WHERE ctid IN (
           SELECT ctid FROM clinical_bm25_passages
            WHERE patient_id = ? AND practice_id = ?
            LIMIT 1
         )
      `,
      [context.patientId, context.practiceId],
    );
    const partialAssess = await assessPatientBm25Index(pool, context);
    const partialStarted = performance.now();
    const recovered = await ensurePatientBm25Index(pool, context);
    const recoveredAssess = await assessPatientBm25Index(pool, context);
    partialRecovery = {
      detectedState: partialAssess.state,
      recovered: recoveredAssess.state === INDEX_STATES.CURRENT,
      ms: Math.round(performance.now() - partialStarted),
      reason: recovered.reason,
    };
  } catch (err) {
    partialRecovery = {
      error: err && err.message ? err.message.slice(0, 180) : String(err),
    };
  }
  report.lifecycle.partialRecovery = partialRecovery;

  // Durable search timing (multiple runs)
  const durableRuns = [];
  for (let i = 0; i < SEARCH_RUNS; i += 1) {
    const started = performance.now();
    const result = await searchLexical(pool, context, "diabetes", { topK: 8 });
    durableRuns.push({
      ms: Math.round(performance.now() - started),
      count: (result.results || []).length,
      source: result.source,
      passageCount: result.passageCount,
      timing: result.timing || null,
      sample: (result.results || []).slice(0, 3).map((item) => ({
        noteIdHash: item.noteId ? hashId(item.noteId) : null,
        evidenceIdHash: item.evidenceId ? hashId(item.evidenceId) : null,
        hasContentHash: Boolean(item.contentHash),
        hasPassageText: Boolean(item.passageText),
        hasDateOfService: Boolean(item.dateOfService),
        hasPatientId: Boolean(item.patientId),
        hasPracticeId: Boolean(item.practiceId),
        mentionContext: item.mentionContext || null,
        retrievalSource: item.retrievalSource || null,
        passageIndex: item.passageIndex,
      })),
    });
  }
  report.durableSearch = {
    runs: SEARCH_RUNS,
    medianMs: median(durableRuns.map((r) => r.ms)),
    maxMs: Math.max(...durableRuns.map((r) => r.ms)),
    phase14BaselineMs: 2758,
    details: durableRuns,
    note: "Sample size is small; p95 is not claimed.",
  };

  const live = await loadLivePassages(pool, context, { noteLimit: 50 });
  const liveRanked = rankPassages("diabetes", live.passages || [], { topK: 8 });
  const durable = await searchLexical(pool, context, "diabetes", { topK: 8 });
  const durableHashes = new Set(
    (durable.results || []).map((item) => item.contentHash).filter(Boolean),
  );
  const liveHashes = new Set(liveRanked.map((item) => item.contentHash).filter(Boolean));
  report.indexedVsLive = {
    durableCount: (durable.results || []).length,
    liveCount: liveRanked.length,
    overlappingHashes: [...durableHashes].filter((h) => liveHashes.has(h)).length,
    durableSource: durable.source,
  };

  const first = durable.results?.[0];
  report.provenance = {
    pass: Boolean(
      first
      && first.patientId
      && first.practiceId
      && first.noteId
      && first.evidenceId
      && first.contentHash
      && first.passageText
      && first.dateOfService != null
      && first.retrievalSource,
    ),
    evidenceIdIsPassageLevel: Boolean(
      first?.evidenceId && /:transcription_|:passage|\d+$/.test(first.evidenceId),
    ),
  };

  // Auth isolation
  async function denied(label, ctx) {
    try {
      const result = await searchLexical(pool, ctx, "diabetes", { topK: 3 });
      return { label, ok: false, leaked: (result.results || []).length };
    } catch (err) {
      return {
        label,
        ok: err.status === 401 || err.status === 403 || err.status === 404,
        status: err.status || null,
      };
    }
  }
  report.authorization = {
    wrongPractice: await denied(
      "wrong_practice",
      createClinicalContext({
        actorId: context.actorId,
        practiceId: "11111111-1111-4111-8111-111111111111",
        patientId: context.patientId,
        epoch: 1,
      }),
    ),
    wrongPatient: await denied(
      "wrong_patient",
      createClinicalContext({
        actorId: context.actorId,
        practiceId: context.practiceId,
        patientId: "22222222-2222-4222-8222-222222222222",
        epoch: 1,
      }),
    ),
  };

  report.summary = {
    indexCurrent: report.lifecycle.after.state === INDEX_STATES.CURRENT,
    coldIndexMs: report.coldIndex.ms,
    coldFasterThanPhase14: report.coldIndex.ms < report.coldIndex.phase14BaselineMs,
    durableMedianMs: report.durableSearch.medianMs,
    durableFasterThanPhase14:
      report.durableSearch.medianMs < report.durableSearch.phase14BaselineMs,
    hashOverlap: report.indexedVsLive.overlappingHashes,
    provenancePass: report.provenance.pass,
    partialRecovered: Boolean(report.lifecycle.partialRecovery?.recovered),
    authPass: report.authorization.wrongPractice.ok && report.authorization.wrongPatient.ok,
  };

  report.generatedAt = new Date().toISOString();
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ event: "complete", outPath, summary: report.summary }, null, 2));

  const cleanup = await closeOwnedTestResources();
  const failed = !(
    report.summary.indexCurrent
    && report.summary.hashOverlap >= report.indexedVsLive.liveCount
    && report.summary.provenancePass
    && report.summary.authPass
    && cleanup.ok
  );
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error("PHASE15_FAILED", err && err.message ? err.message : err);
  try {
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
