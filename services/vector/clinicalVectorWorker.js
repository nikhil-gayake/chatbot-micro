const db = require("../../config/db");
const { AuthorizationError, assertPatientInPractice } = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");
const { loadCurrentSummary } = require("./clinicalSummaryRagService");
const { replaceClinicalSource } = require("./clinicalVectorIndexer");
const { MODEL } = require("./clinicalEmbeddingService");

const SOURCE_TYPE = "transcription_summary";

async function schedulePatientIndexing(pool, context) {
  if (process.env.CLINICAL_VECTOR_WORKER_ENABLED !== "true") return false;
  if (!hasAuthorizedPatientScope(context)) throw new AuthorizationError(403, "Access denied");
  await assertPatientInPractice(pool, context.patientId, context.practiceId);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [inserted] = await connection.execute(
      `INSERT INTO clinical_vector_backfill_progress
        (practice_id, patient_id, source_type)
       VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING patient_id`,
      [context.practiceId, context.patientId, SOURCE_TYPE],
    );
    if (inserted?.rows?.length) {
      await connection.execute(
        `INSERT INTO clinical_vector_source_events (source_type, source_record_id)
         SELECT ?, ts.id
           FROM public.transcription_sessions ts
           JOIN public.clinical_notes cn ON cn.id = ts.note_id
           JOIN public.encounters e ON e.id = cn.encounter_id
           JOIN public.locations l ON l.id = e.location_id
          WHERE e.patient_id = ? AND l.practice_id = ?
            AND COALESCE(e.is_delete, false) = false
            AND (cn.source IS NULL OR cn.source <> 'sticky_note')
            AND cn.status IN ('Final', 'Signed')
            AND COALESCE(ts.is_summary_deleted, false) = false
            AND NULLIF(BTRIM(ts.summarized_text), '') IS NOT NULL
         ON CONFLICT (source_type, source_record_id) DO NOTHING`,
        [SOURCE_TYPE, context.patientId, context.practiceId],
      );
    }
    await connection.commit();
    return Boolean(inserted?.rows?.length);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function claimEvents(pool, limit = 2) {
  const [result] = await pool.execute(
    `WITH ready AS (
       SELECT source_type, source_record_id
         FROM clinical_vector_source_events
        WHERE source_type = ?
          AND available_at <= NOW()
          AND dead_letter_at IS NULL
          AND (claimed_until IS NULL OR claimed_until < NOW())
        ORDER BY available_at, source_record_id
        LIMIT ? FOR UPDATE SKIP LOCKED
     )
     UPDATE clinical_vector_source_events q
        SET claimed_until = NOW() + INTERVAL '20 minutes',
            attempts = attempts + 1, updated_at = NOW()
       FROM ready r
      WHERE q.source_type = r.source_type
        AND q.source_record_id = r.source_record_id
     RETURNING q.source_type, q.source_record_id, q.revision, q.attempts`,
    [SOURCE_TYPE, Math.min(Math.max(Number(limit) || 2, 1), 10)],
  );
  return result?.rows || [];
}

async function processSummaryEvent(pool, event, options = {}) {
  const sourceId = event.source_record_id;
  const [scopeRows] = await pool.execute(
    `SELECT e.patient_id, l.practice_id
       FROM public.transcription_sessions ts
       JOIN public.clinical_notes cn ON cn.id = ts.note_id
       JOIN public.encounters e ON e.id = cn.encounter_id
       JOIN public.locations l ON l.id = e.location_id
      WHERE ts.id = ?
        AND COALESCE(e.is_delete, false) = false
        AND (cn.source IS NULL OR cn.source <> 'sticky_note')
        AND cn.status IN ('Final', 'Signed')
        AND COALESCE(ts.is_summary_deleted, false) = false
        AND NULLIF(BTRIM(ts.summarized_text), '') IS NOT NULL
      LIMIT 1`,
    [sourceId],
  );
  const scope = scopeRows?.[0];
  let source = null;
  let context = null;
  if (scope?.patient_id && scope?.practice_id) {
    context = {
      actorId: "clinical-vector-worker",
      patientId: String(scope.patient_id),
      practiceId: String(scope.practice_id),
    };
    source = await loadCurrentSummary(pool, context, sourceId);
  }

  if (!source) {
    await pool.execute(
      `UPDATE clinical_vector_passages SET deleted_at = NOW()
        WHERE source_type = ? AND source_record_id = ? AND deleted_at IS NULL`,
      [SOURCE_TYPE, sourceId],
    );
    return { indexed: false, tombstoned: true };
  }

  const [active] = await pool.execute(
    `SELECT practice_id, patient_id, source_version, embedding_model
       FROM clinical_vector_passages
      WHERE source_type = ? AND source_record_id = ? AND deleted_at IS NULL`,
    [SOURCE_TYPE, sourceId],
  );
  const current = active?.some((row) =>
    String(row.practice_id) === context.practiceId &&
    String(row.patient_id) === context.patientId &&
    row.source_version === source.version && row.embedding_model === MODEL);
  if (!current) {
    await (options.replaceSource || replaceClinicalSource)(pool, context, source, {
      embedDocument: options.embedDocument,
    });
  }
  await pool.execute(
    `UPDATE clinical_vector_passages SET deleted_at = NOW()
      WHERE source_type = ? AND source_record_id = ? AND deleted_at IS NULL
        AND (practice_id <> ? OR patient_id <> ? OR source_version <> ?
             OR embedding_model <> ?)`,
    [SOURCE_TYPE, sourceId, context.practiceId, context.patientId, source.version, MODEL],
  );
  return { indexed: !current, tombstoned: false };
}

async function runVectorWorkerOnce(pool, options = {}) {
  const events = await claimEvents(pool, options.limit || 2);
  for (const event of events) {
    try {
      if (event.source_type !== SOURCE_TYPE) throw new Error("UNSUPPORTED_SOURCE_TYPE");
      await processSummaryEvent(pool, event, options);
      await pool.execute(
        `DELETE FROM clinical_vector_source_events
          WHERE source_type = ? AND source_record_id = ? AND revision = ?`,
        [event.source_type, event.source_record_id, event.revision],
      );
      await pool.execute(
        `UPDATE clinical_vector_source_events SET claimed_until = NULL
          WHERE source_type = ? AND source_record_id = ? AND revision <> ?`,
        [event.source_type, event.source_record_id, event.revision],
      );
    } catch (error) {
      if (error instanceof RangeError &&
          error.message === "Clinical source exceeds the indexing limit") {
        await pool.execute(
          `UPDATE clinical_vector_passages SET deleted_at = NOW()
            WHERE source_type = ? AND source_record_id = ? AND deleted_at IS NULL`,
          [event.source_type, event.source_record_id],
        );
        await pool.execute(
          `UPDATE clinical_vector_source_events
              SET dead_letter_at = NOW(), claimed_until = NULL,
                  last_error_code = 'SOURCE_TOO_LARGE', updated_at = NOW()
            WHERE source_type = ? AND source_record_id = ? AND revision = ?`,
          [event.source_type, event.source_record_id, event.revision],
        );
        await pool.execute(
          `UPDATE clinical_vector_source_events SET claimed_until = NULL
            WHERE source_type = ? AND source_record_id = ? AND revision <> ?`,
          [event.source_type, event.source_record_id, event.revision],
        );
        console.error("Clinical vector source needs review", "SOURCE_TOO_LARGE");
        continue;
      }
      const delay = Math.min(5 * (2 ** Math.min(Number(event.attempts) || 1, 10)), 3600);
      await pool.execute(
        `UPDATE clinical_vector_source_events
            SET claimed_until = NULL,
                available_at = NOW() + (? * INTERVAL '1 second'),
                last_error_code = ?,
                updated_at = NOW()
          WHERE source_type = ? AND source_record_id = ? AND revision = ?`,
        [delay, String(error?.code || error?.name || "Error").slice(0, 80),
          event.source_type, event.source_record_id, event.revision],
      );
      await pool.execute(
        `UPDATE clinical_vector_source_events SET claimed_until = NULL
          WHERE source_type = ? AND source_record_id = ? AND revision <> ?`,
        [event.source_type, event.source_record_id, event.revision],
      );
      console.error("Clinical vector event retry scheduled", error?.code || error?.name || "Error");
    }
  }
  return events.length;
}

async function reconcileTrackedPatients(pool) {
  const [scopes] = await pool.execute(
    `SELECT practice_id, patient_id
       FROM clinical_vector_backfill_progress
      WHERE source_type = ?
      ORDER BY last_reconciled_at ASC NULLS FIRST
      LIMIT 5`,
    [SOURCE_TYPE],
  );
  for (const scope of scopes || []) {
    await pool.execute(
      `INSERT INTO clinical_vector_source_events (source_type, source_record_id)
       SELECT ?, source_record_id FROM (
         SELECT ts.id AS source_record_id
           FROM public.transcription_sessions ts
           JOIN public.clinical_notes cn ON cn.id = ts.note_id
           JOIN public.encounters e ON e.id = cn.encounter_id
           JOIN public.locations l ON l.id = e.location_id
          WHERE e.patient_id = ? AND l.practice_id = ?
         UNION
         SELECT DISTINCT source_record_id
           FROM clinical_vector_passages
          WHERE patient_id = ? AND practice_id = ?
            AND source_type = ? AND deleted_at IS NULL
       ) sources
       WHERE TRUE
       ON CONFLICT (source_type, source_record_id) DO UPDATE
         SET revision = clinical_vector_source_events.revision + 1,
             available_at = NOW(), attempts = 0,
             updated_at = NOW()
       WHERE clinical_vector_source_events.dead_letter_at IS NULL`,
      [SOURCE_TYPE, scope.patient_id, scope.practice_id,
        scope.patient_id, scope.practice_id, SOURCE_TYPE],
    );
    await pool.execute(
      `UPDATE clinical_vector_backfill_progress
          SET last_reconciled_at = NOW()
        WHERE practice_id = ? AND patient_id = ? AND source_type = ?`,
      [scope.practice_id, scope.patient_id, SOURCE_TYPE],
    );
  }
  return scopes?.length || 0;
}

function startClinicalVectorWorker() {
  if (process.env.CLINICAL_VECTOR_WORKER_ENABLED !== "true") return;
  let polling = false;
  let reconciling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try { await runVectorWorkerOnce(await db.getPool()); }
    catch (error) {
      console.error("Clinical vector worker unavailable", error?.code || error?.name || "Error");
    } finally { polling = false; }
  };
  const reconcile = async () => {
    if (reconciling) return;
    reconciling = true;
    try { await reconcileTrackedPatients(await db.getPool()); }
    catch (error) {
      console.error("Clinical vector reconciliation unavailable", error?.code || error?.name || "Error");
    } finally { reconciling = false; }
  };
  setTimeout(poll, 3000).unref();
  setInterval(poll, 10000).unref();
  setTimeout(reconcile, 30000).unref();
  setInterval(reconcile, 10 * 60 * 1000).unref();
}

module.exports = {
  schedulePatientIndexing,
  claimEvents,
  processSummaryEvent,
  runVectorWorkerOnce,
  reconcileTrackedPatients,
  startClinicalVectorWorker,
};
