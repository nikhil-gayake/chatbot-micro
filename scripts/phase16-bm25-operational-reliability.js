/**
 * Phase 16 — BM25 operational reliability staging harness.
 *
 * Covers: lock ownership, durable enqueue/process, concurrent ensure,
 * interrupted recovery, cold/incremental timing, multi-chart sizes,
 * chart-load non-blocking schedule, metrics snapshot.
 *
 *   node scripts/phase16-bm25-operational-reliability.js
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
  INDEX_STATES,
  assessPatientBm25Index,
  ensurePatientBm25Index,
  schedulePatientBm25Index,
  enqueuePatientBm25Refresh,
  processBm25RefreshQueueOnce,
  acquireIndexLock,
  releaseIndexLock,
  readIndexLock,
  getPatientBm25IndexMetrics,
  countPatientBm25Passages,
  replacePatientPassages,
  buildExpectedPassages,
} = require("../services/bm25/clinicalBm25Indexer");
const {
  searchLexical,
} = require("../services/bm25/clinicalBm25SearchService");
const { loadPhase8ChartIds } = require("./lib/phase8StableChart");
const { closeOwnedTestResources } = require("./lib/testProcessCleanup");

const outPath = path.join(
  __dirname,
  "..",
  "..",
  "phase16-bm25-operational-results.json",
);

function hashId(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
}

async function listChartSizes(pool, limit = 5) {
  const [rows] = await pool.execute(
    `
      SELECT
        e.patient_id::text AS patient_id,
        l.practice_id::text AS practice_id,
        COUNT(DISTINCT cn.id)::int AS note_count,
        SUM(LENGTH(COALESCE(ts.summarized_text, '')) + LENGTH(COALESCE(ts.raw_transcript, '')))::int AS content_chars
      FROM public.encounters e
      JOIN public.locations l ON l.id = e.location_id
      JOIN public.clinical_notes cn ON cn.encounter_id = e.id
      LEFT JOIN public.transcription_sessions ts ON ts.note_id = cn.id
     WHERE COALESCE(e.is_delete, false) = false
       AND cn.status IN ('Final', 'Signed')
       AND cn.note_type = 'progress_note'
       AND (cn.source IS NULL OR cn.source <> 'sticky_note')
     GROUP BY e.patient_id, l.practice_id
    HAVING SUM(LENGTH(COALESCE(ts.summarized_text, '')) + LENGTH(COALESCE(ts.raw_transcript, ''))) > 500
     ORDER BY SUM(LENGTH(COALESCE(ts.summarized_text, '')) + LENGTH(COALESCE(ts.raw_transcript, ''))) DESC
     LIMIT ?
    `,
    [limit],
  );
  return rows || [];
}

async function main() {
  const pool = await db.getPool();
  const chart = await loadPhase8ChartIds(db);
  const actorId = process.env.PHASE16_ACTOR_ID || randomUUID();
  const context = createClinicalContext({
    actorId,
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
    dbDriver: {
      poolHasGetConnection: typeof pool.getConnection === "function",
      driver: "pg.Pool via config/db.js wrapper",
    },
    locks: {},
    durableQueue: {},
    concurrency: {},
    interruptedRecovery: {},
    coldIndex: {},
    incrementalRefresh: {},
    chartLoadSchedule: {},
    multiChart: [],
    searchDuringRefresh: {},
    metrics: {},
    summary: {},
  };

  // --- Lock ownership ---
  const lockA = await acquireIndexLock(context, { priorState: "test" });
  const lockB = await acquireIndexLock(context, { priorState: "test" });
  report.locks.acquiredFirst = lockA.acquired === true;
  report.locks.secondBlocked = lockB.acquired === false;
  await releaseIndexLock(context, "wrong-token", null);
  const stillHeld = await readIndexLock(context);
  report.locks.wrongTokenCannotRelease =
    stillHeld?.state === INDEX_STATES.IN_PROGRESS;
  await releaseIndexLock(context, lockA.ownerToken, null);
  const cleared = await readIndexLock(context);
  report.locks.ownerReleased = !cleared || cleared.state !== INDEX_STATES.IN_PROGRESS;

  // --- Durable enqueue + process ---
  const enq = await enqueuePatientBm25Refresh(context, {
    pool,
    reason: "phase16_harness",
    force: false,
  });
  report.durableQueue.enqueued = enq.enqueued;
  report.durableQueue.durable = enq.durable;
  report.durableQueue.revision = enq.revision;
  const qStarted = performance.now();
  const processed = await processBm25RefreshQueueOnce(pool, { limit: 5 });
  report.durableQueue.processMs = Math.round(performance.now() - qStarted);
  report.durableQueue.processed = processed.processed;
  report.durableQueue.processReason = processed.reason;

  // --- Cold index ---
  const coldStarted = performance.now();
  const cold = await ensurePatientBm25Index(pool, context, { force: true });
  report.coldIndex = {
    ms: Math.round(performance.now() - coldStarted),
    passageCount: cold.passageCount,
    noteCount: cold.noteCount,
    reason: cold.reason,
  };

  // --- Incremental: delete one row then ensure (non-force) ---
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
  const partial = await assessPatientBm25Index(pool, context);
  const incStarted = performance.now();
  const recovered = await ensurePatientBm25Index(pool, context);
  report.incrementalRefresh = {
    priorState: partial.state,
    ms: Math.round(performance.now() - incStarted),
    reason: recovered.reason,
    skipped: recovered.skipped,
    afterState: (await assessPatientBm25Index(pool, context)).state,
  };

  // --- Chart-load schedule does not await indexing ---
  const schedStarted = performance.now();
  const scheduled = schedulePatientBm25Index(pool, context);
  const schedMs = Math.round(performance.now() - schedStarted);
  report.chartLoadSchedule = {
    scheduled: scheduled.scheduled,
    returnMs: schedMs,
    nonBlocking: schedMs < 50,
  };

  // --- Concurrent ensure ---
  const c1 = ensurePatientBm25Index(pool, context, { force: true });
  const c2 = ensurePatientBm25Index(pool, context, { force: true });
  const [r1, r2] = await Promise.all([c1, c2]);
  report.concurrency = {
    oneSkippedOrBothOk:
      (r1.skipped === true && r1.reason === "in_progress")
      || (r2.skipped === true && r2.reason === "in_progress")
      || (r1.ok && r2.ok),
    r1: { skipped: r1.skipped, reason: r1.reason, passageCount: r1.passageCount },
    r2: { skipped: r2.skipped, reason: r2.reason, passageCount: r2.passageCount },
  };
  // Ensure clean current after concurrency
  await ensurePatientBm25Index(pool, context, { force: true });

  // --- Interrupted indexing recovery (fail mid-chunk then ensure) ---
  const beforeFpCount = await countPatientBm25Passages(pool, context);
  const { passages } = await buildExpectedPassages(pool, context);
  const poisoned = passages.map((p, i) => ({
    ...p,
    contentHash: "e".repeat(64),
    searchableText: `phase16 interrupt ${i}`,
    passageText: `phase16 interrupt ${i}`,
  }));
  let interruptFailed = false;
  try {
    await replacePatientPassages(pool, context, poisoned, {
      bulkChunkSize: 50,
      failAfterChunk: 1,
    });
  } catch (err) {
    interruptFailed = err?.code === "BM25_TEST_FAIL_AFTER_CHUNK";
  }
  const afterInterrupt = await countPatientBm25Passages(pool, context);
  const recoverStarted = performance.now();
  const restored = await ensurePatientBm25Index(pool, context, { force: true });
  report.interruptedRecovery = {
    failInjected: interruptFailed,
    countUnchanged: afterInterrupt === beforeFpCount,
    recoverMs: Math.round(performance.now() - recoverStarted),
    restoredOk: restored.ok === true,
    afterState: (await assessPatientBm25Index(pool, context)).state,
  };

  // --- Search still works (live fallback available) ---
  const searchStarted = performance.now();
  const search = await searchLexical(pool, context, "diabetes", { limit: 5 });
  report.searchDuringRefresh = {
    ms: Math.round(performance.now() - searchStarted),
    hitCount: Array.isArray(search?.results) ? search.results.length : (search?.passages?.length || 0),
    retrievalSource: search?.retrievalSource || search?.source || null,
    ok: true,
  };

  // --- Multi-chart cold indexing (force) on contentful charts ---
  const charts = await listChartSizes(pool, 3);
  for (const row of charts) {
    const ctx = createClinicalContext({
      actorId,
      practiceId: row.practice_id,
      patientId: row.patient_id,
      epoch: 1,
    });
    const priorCount = await countPatientBm25Passages(pool, ctx);
    const t0 = performance.now();
    let result = null;
    let error = null;
    try {
      result = await ensurePatientBm25Index(pool, ctx, { force: true });
    } catch (err) {
      error = err?.code || err?.name || "Error";
    }
    report.multiChart.push({
      practiceIdHash: hashId(row.practice_id),
      patientIdHash: hashId(row.patient_id),
      noteCount: row.note_count,
      contentChars: row.content_chars,
      priorIndexedPassages: priorCount,
      ms: Math.round(performance.now() - t0),
      skipped: result?.skipped ?? null,
      reason: result?.reason || error,
      passageCount: result?.passageCount ?? null,
      mode: "cold_force",
    });
  }

  report.metrics = await getPatientBm25IndexMetrics(pool, context);
  // Strip any accidental ids
  delete report.metrics.practiceId;
  delete report.metrics.patientId;

  report.generatedAt = new Date().toISOString();
  report.summary = {
    lockOwnershipOk:
      report.locks.acquiredFirst
      && report.locks.secondBlocked
      && report.locks.wrongTokenCannotRelease
      && report.locks.ownerReleased,
    durableQueueOk: report.durableQueue.durable === true,
    transactionInterruptOk:
      report.interruptedRecovery.failInjected
      && report.interruptedRecovery.countUnchanged
      && report.interruptedRecovery.afterState === INDEX_STATES.CURRENT,
    chartLoadNonBlocking: report.chartLoadSchedule.nonBlocking === true,
    coldIndexMs: report.coldIndex.ms,
    incrementalMs: report.incrementalRefresh.ms,
  };

  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`wrote ${outPath}`);

  const ok =
    report.summary.lockOwnershipOk
    && report.summary.transactionInterruptOk
    && report.summary.chartLoadNonBlocking;
  await closeOwnedTestResources();
  process.exit(ok ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try {
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
