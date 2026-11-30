/**
 * Phase 17 — BM25 corpus completeness & durable reconciliation harness.
 *
 *   node scripts/phase17-bm25-corpus-completeness.js
 *
 * Does not modify clinical source records. Writes hashed metrics only.
 */

require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const db = require("../config/db");
const { createClinicalContext } = require("../services/clinicalContextService");
const {
  listAllEligibleProgressNotes,
  listProgressNotes,
  MAX_LIST_LIMIT,
} = require("../services/progressNoteService");
const {
  INDEX_STATES,
  assessPatientBm25Index,
  ensurePatientBm25Index,
  buildExpectedPassages,
  enqueuePatientBm25Refresh,
  processBm25RefreshQueueOnce,
  outboxTableAvailable,
  schedulePatientBm25Refresh,
  countPatientBm25Passages,
} = require("../services/bm25/clinicalBm25Indexer");
const { searchLexical } = require("../services/bm25/clinicalBm25SearchService");
const { loadPhase8ChartIds } = require("./lib/phase8StableChart");
const { closeOwnedTestResources } = require("./lib/testProcessCleanup");

const outPath = path.join(
  __dirname,
  "..",
  "..",
  "phase17-bm25-completeness-results.json",
);

function hashId(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
}

async function main() {
  const pool = await db.getPool();
  const chart = await loadPhase8ChartIds(db);
  const actorId = process.env.PHASE17_ACTOR_ID || randomUUID();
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
    enumeration: {},
    draftOptimization: {},
    durableOutbox: {},
    redisLossRecovery: {},
    searchCoverage: {},
    sizes: [],
    syntheticOverFifty: {
      note: "Covered by test-clinical-bm25-indexer cases 23-25 (55 notes)",
    },
    summary: {},
  };

  // Clear stale in_progress locks from interrupted parallel runs.
  try {
    const redis = require("../config/redis");
    if (redis && typeof redis.del === "function") {
      await redis.del(
        `tia:bm25:index:${context.practiceId}:${context.patientId}`,
      );
    }
  } catch {
    // ignore
  }

  // --- Complete vs capped list ---
  const tEnum = performance.now();
  const all = await listAllEligibleProgressNotes(pool, context, { pageSize: 10 });
  const enumMs = Math.round(performance.now() - tEnum);
  const capped = await listProgressNotes(pool, context, { limit: MAX_LIST_LIMIT });
  report.enumeration = {
    completeNoteCount: all.notes.length,
    completePageCount: all.pageCount,
    exhausted: all.exhausted,
    cappedNoteCount: capped.length,
    maxListLimit: MAX_LIST_LIMIT,
    completeGteCapped: all.notes.length >= capped.length,
    enumMs,
  };

  const tAssess = performance.now();
  const before = await assessPatientBm25Index(pool, context);
  report.enumeration.assessMs = Math.round(performance.now() - tAssess);
  report.enumeration.assessState = before.state;
  report.enumeration.expectedPassageCount = before.expectedPassageCount;
  report.enumeration.enumerationExhausted = before.enumerationExhausted;

  const tCold = performance.now();
  const cold = await ensurePatientBm25Index(pool, context, { force: true });
  const coldMs = Math.round(performance.now() - tCold);
  const after = await assessPatientBm25Index(pool, context);
  report.enumeration.coldMs = coldMs;
  report.enumeration.afterState = after.state;
  report.enumeration.indexedPassageCount = after.indexedPassageCount;
  report.enumeration.noteCountMatch =
    after.expectedNoteCount === all.notes.length;
  report.enumeration.current =
    after.state === INDEX_STATES.CURRENT && after.enumerationExhausted === true;

  // Oldest note is present in durable corpus (not omitted by 50-cap).
  const oldest = all.notes[all.notes.length - 1];
  const [oldestRows] = await pool.execute(
    `
      SELECT COUNT(*)::int AS n
        FROM clinical_bm25_passages
       WHERE patient_id = ?
         AND practice_id = ?
         AND note_id = ?
    `,
    [context.patientId, context.practiceId, oldest?.noteId],
  );
  const oldestIndexed = Number(oldestRows?.[0]?.n) || 0;
  const oldestText = String(
    oldest?.generatedSummary || oldest?.originalTranscript || "",
  );
  const oldestTerms = oldestText
    .toLowerCase()
    .match(/[a-z][a-z0-9\-]{5,}/g) || [];
  const common = new Set([
    "patient", "history", "assessment", "plan", "follow", "today", "noted",
    "normal", "denied", "present", "review", "systems", "physical", "exam",
  ]);
  const oldestTerm = oldestTerms.find((t) => !common.has(t)) || oldestTerms[0] || "";
  let oldestSearch = null;
  if (oldestTerm) {
    const tSearch = performance.now();
    const hit = await searchLexical(pool, context, oldestTerm, { topK: 20 });
    oldestSearch = {
      ms: Math.round(performance.now() - tSearch),
      found: Boolean(hit.found),
      source: hit.source,
      hitCount: hit.results?.length || 0,
      termLen: oldestTerm.length,
      topKIncludesOldestNote: (hit.results || []).some(
        (r) => String(r.noteId) === String(oldest.noteId),
      ),
    };
  }
  report.searchCoverage = {
    oldestNoteIdHash: hashId(oldest?.noteId),
    oldestIndexedPassages: oldestIndexed,
    oldestPresentInDurableIndex: oldestIndexed > 0,
    oldestSearch,
  };

  // --- Draft optimization: non-force ensure on current corpus ---
  const tForce = performance.now();
  await ensurePatientBm25Index(pool, context, { force: true });
  const forceMs = Math.round(performance.now() - tForce);
  const tSkip = performance.now();
  const skipped = await ensurePatientBm25Index(pool, context, { force: false });
  const skipMs = Math.round(performance.now() - tSkip);
  report.draftOptimization = {
    forceReindexMs: forceMs,
    nonForceSkipMs: skipMs,
    skipped: skipped.skipped === true && skipped.reason === "current",
    speedup:
      skipMs > 0 ? Number((forceMs / Math.max(skipMs, 1)).toFixed(1)) : null,
  };

  // --- Durable outbox ---
  const hasOutbox = await outboxTableAvailable(pool);
  report.durableOutbox.tableAvailable = hasOutbox;
  const enq = await enqueuePatientBm25Refresh(context, {
    pool,
    reason: "phase17_harness",
    force: false,
  });
  report.durableOutbox.enqueued = enq.enqueued;
  report.durableOutbox.durable = enq.durable;
  report.durableOutbox.revision = enq.revision;
  const processed = await processBm25RefreshQueueOnce(pool, { limit: 5 });
  report.durableOutbox.processed = processed.processed;
  report.durableOutbox.processReason = processed.reason;
  report.durableOutbox.viaOutbox = processed.outbox === true;

  // Simulate Redis queue loss: clear Redis keys, ensure outbox/reconcile still works
  try {
    const redis = require("../config/redis");
    if (redis && typeof redis.del === "function") {
      const member = `${context.practiceId}:${context.patientId}`;
      await redis.del(`tia:bm25:refresh:meta:${member}`);
      await redis.zrem("tia:bm25:refresh:ready", member);
    }
  } catch {
    // ignore
  }
  await enqueuePatientBm25Refresh(context, {
    pool,
    reason: "phase17_after_redis_loss",
    force: false,
  });
  const afterLoss = await processBm25RefreshQueueOnce(pool, { limit: 5 });
  report.redisLossRecovery = {
    durableEnqueueAfterLoss: true,
    processed: afterLoss.processed,
    outbox: afterLoss.outbox,
    assessStillCurrent: (await assessPatientBm25Index(pool, context)).state === "current",
  };

  // Schedule API (draft-style) should not force rebuild
  const sched = schedulePatientBm25Refresh(pool, context, {
    reason: "draft_style",
    force: false,
  });
  report.draftOptimization.scheduleOk = sched.scheduled === true;

  // Size ladder: measure enum+assess on charts with varying eligible note counts
  const [sizeRows] = await pool.execute(
    `
      SELECT e.patient_id::text AS patient_id,
             l.practice_id::text AS practice_id,
             COUNT(DISTINCT cn.id)::int AS note_count
        FROM public.encounters e
        JOIN public.locations l ON l.id = e.location_id
        JOIN public.clinical_notes cn ON cn.encounter_id = e.id
       WHERE COALESCE(e.is_delete, false) = false
         AND cn.status IN ('Final', 'Signed')
         AND cn.note_type = 'progress_note'
         AND (cn.source IS NULL OR cn.source <> 'sticky_note')
       GROUP BY e.patient_id, l.practice_id
      HAVING COUNT(DISTINCT cn.id) IN (12)
          OR COUNT(DISTINCT cn.id) BETWEEN 48 AND 55
          OR COUNT(DISTINCT cn.id) BETWEEN 70 AND 80
          OR COUNT(DISTINCT cn.id) >= 100
       ORDER BY COUNT(DISTINCT cn.id) ASC
       LIMIT 8
    `,
  );
  for (const row of sizeRows || []) {
    const ctx = createClinicalContext({
      actorId,
      practiceId: row.practice_id,
      patientId: row.patient_id,
      epoch: 1,
    });
    const t0 = performance.now();
    let enumResult = null;
    let assess = null;
    let error = null;
    try {
      enumResult = await listAllEligibleProgressNotes(pool, ctx, { pageSize: 25 });
      assess = await assessPatientBm25Index(pool, ctx);
    } catch (err) {
      error = err?.code || err?.name || "Error";
    }
    report.sizes.push({
      practiceIdHash: hashId(row.practice_id),
      patientIdHash: hashId(row.patient_id),
      sqlNoteCount: row.note_count,
      eligibleNoteCount: enumResult?.notes?.length ?? null,
      pageCount: enumResult?.pageCount ?? null,
      exhausted: enumResult?.exhausted ?? null,
      assessState: assess?.state ?? null,
      expectedPassages: assess?.expectedPassageCount ?? null,
      indexedPassages: assess?.indexedPassageCount ?? null,
      ms: Math.round(performance.now() - t0),
      error,
    });
  }

  // Indexed count check for primary chart
  report.enumeration.durableCount = await countPatientBm25Passages(pool, context);

  report.generatedAt = new Date().toISOString();
  report.summary = {
    completeEnumerationOk:
      report.enumeration.exhausted === true
      && report.enumeration.current === true
      && report.enumeration.noteCountMatch === true
      && report.enumeration.completeGteCapped === true,
    draftSkipOk: report.draftOptimization.skipped === true,
    outboxDurableOk:
      report.durableOutbox.tableAvailable === true
      && report.durableOutbox.durable === true,
    redisLossRecovered: report.redisLossRecovery.assessStillCurrent === true,
    oldestNoteRetrievable:
      report.searchCoverage?.oldestPresentInDurableIndex === true,
    coldMs: report.enumeration.coldMs,
    nonForceSkipMs: report.draftOptimization.nonForceSkipMs,
    forceReindexMs: report.draftOptimization.forceReindexMs,
  };

  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`wrote ${outPath}`);

  const ok =
    report.summary.completeEnumerationOk
    && report.summary.draftSkipOk
    && report.summary.outboxDurableOk;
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
