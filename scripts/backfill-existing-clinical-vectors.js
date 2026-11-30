// Seed saved, finalized note summaries that predate the database change triggers.
// The normal vector worker processes this durable queue and generates embeddings.
require("dotenv").config();

const db = require("../config/db");
const { runVectorWorkerOnce } = require("../services/vector/clinicalVectorWorker");

const args = process.argv.slice(2);
const seed = args.includes("--seed");
const all = args.includes("--all");
const drain = args.includes("--drain");
const statusOnly = args.includes("--status");
const processCountArg = args.indexOf("--process");
const processCount = processCountArg < 0 ? 0 : Number(args[processCountArg + 1]);
const limitArg = args.indexOf("--limit");
const limit = all ? 100000 : Number(limitArg < 0 ? 100 : args[limitArg + 1]);

if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000 ||
    !Number.isSafeInteger(processCount) || processCount < 0 || processCount > 1000 ||
    (all && limitArg >= 0) || (drain && processCount) ||
    (!seed && !processCount && !drain && !statusOnly)) {
  console.error("Usage: node scripts/backfill-existing-clinical-vectors.js [--status] [--seed [--limit 100 | --all]] [--process 1 | --drain]");
  process.exit(2);
}

const ELIGIBLE_FROM = `FROM public.transcription_sessions ts
  JOIN public.clinical_notes cn ON cn.id = ts.note_id
  JOIN public.encounters e ON e.id = cn.encounter_id
  JOIN public.locations l ON l.id = e.location_id
 WHERE COALESCE(e.is_delete, false) = false
   AND (cn.source IS NULL OR cn.source <> 'sticky_note')
   AND cn.status IN ('Final', 'Signed')
   AND COALESCE(ts.is_summary_deleted, false) = false
   AND NULLIF(BTRIM(ts.summarized_text), '') IS NOT NULL`;

async function status(pool) {
  const [rows] = await pool.execute(
    `SELECT (SELECT COUNT(*) FROM clinical_vector_passages WHERE deleted_at IS NULL) AS active_passages,
            (SELECT COUNT(*) FROM clinical_vector_source_events WHERE dead_letter_at IS NULL) AS queued,
            (SELECT COUNT(*) FROM clinical_vector_source_events WHERE dead_letter_at IS NOT NULL) AS failed,
            (SELECT COUNT(*) FROM clinical_vector_backfill_progress) AS tracked_patients,
            (SELECT COUNT(*) ${ELIGIBLE_FROM}) AS eligible_summaries`,
  );
  return rows[0];
}

async function seedHistoricalSources(pool) {
  // Keep the source text in PostgreSQL; only IDs and counts leave this query.
  const [result] = await pool.execute(
    `WITH selected AS MATERIALIZED (
       SELECT ts.id AS source_record_id, e.patient_id, l.practice_id
       ${ELIGIBLE_FROM}
         AND LENGTH(ts.summarized_text) <= 60000
         AND NOT EXISTS (
           SELECT 1 FROM clinical_vector_passages v
           WHERE v.source_type = 'transcription_summary'
             AND v.source_record_id = ts.id AND v.deleted_at IS NULL
             AND v.patient_id = e.patient_id AND v.practice_id = l.practice_id
             AND v.embedding_model = 'gemini-embedding-2'
         )
         AND NOT EXISTS (
           SELECT 1 FROM clinical_vector_source_events q
           WHERE q.source_type = 'transcription_summary' AND q.source_record_id = ts.id
         )
       ORDER BY LENGTH(ts.summarized_text), ts.id
       LIMIT ?
     ), queued AS (
       INSERT INTO clinical_vector_source_events (source_type, source_record_id)
       SELECT 'transcription_summary', source_record_id FROM selected
       ON CONFLICT (source_type, source_record_id) DO NOTHING
       RETURNING source_record_id
     ), tracked AS (
       INSERT INTO clinical_vector_backfill_progress (practice_id, patient_id, source_type)
       SELECT DISTINCT s.practice_id, s.patient_id, 'transcription_summary'
       FROM selected s JOIN queued q USING (source_record_id)
       ON CONFLICT DO NOTHING
       RETURNING patient_id
     )
     SELECT (SELECT COUNT(*) FROM queued) AS queued_sources,
            (SELECT COUNT(*) FROM tracked) AS newly_tracked_patients`,
    [limit],
  );
  return result[0];
}

(async () => {
  const pool = await db.getPool();
  console.log("Before:", JSON.stringify(await status(pool)));
  if (seed) console.log("Seeded:", JSON.stringify(await seedHistoricalSources(pool)));
  for (let i = 0; i < processCount; i += 1) {
    if (await runVectorWorkerOnce(pool, { limit: 1 }) === 0) break;
  }
  if (drain) {
    let processed = 0;
    let lastProgress = Date.now();
    for (;;) {
      const count = await runVectorWorkerOnce(pool, { limit: 2 });
      processed += count;
      if (count) lastProgress = Date.now();
      if (processed >= 50 && processed % 50 < count) {
        console.log("Backfill progress:", JSON.stringify({ processed, ...await status(pool) }));
      }
      if (count) continue;
      const current = await status(pool);
      if (Number(current.queued) === 0) break;
      if (Date.now() - lastProgress > 20 * 60 * 1000) {
        throw new Error("Backfill made no progress for 20 minutes; check queue error codes");
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  console.log("After:", JSON.stringify(await status(pool)));
})().catch((error) => {
  console.error("Historical vector backfill failed:", error?.code || error?.name || "Error");
  process.exitCode = 1;
});
