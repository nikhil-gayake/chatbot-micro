const { AuthorizationError, assertPatientInPractice } = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");
const {
  indexPatientSummaryBatch,
  tombstoneUnavailableSummaries,
} = require("./clinicalSummaryRagService");

const SOURCE_TYPE = "transcription_summary";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

function clampInteger(value, fallback, max) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? Math.min(number, max) : fallback;
}

/**
 * Resume a bounded, patient-scoped indexing sweep. The advisory lock prevents
 * overlapping sweeps for this patient; the progress row survives process exit.
 * A completed sweep can be restarted to pick up new or changed summaries.
 */
async function runPatientSummaryBackfill(pool, context, options = {}) {
  if (!context?.actorId) throw new AuthorizationError(401, "Unauthorized");
  if (!hasAuthorizedPatientScope(context)) throw new AuthorizationError(403, "Access denied");
  await assertPatientInPractice(pool, context.patientId, context.practiceId);

  const batchSize = clampInteger(options.batchSize, 10, 50);
  const maxBatches = clampInteger(options.maxBatches, 2, 25);
  const indexBatch = options.indexBatch || indexPatientSummaryBatch;
  const tombstone = options.tombstone || tombstoneUnavailableSummaries;
  const connection = await pool.getConnection();
  let locked = false;
  try {
    const [lockRows] = await connection.execute(
      "SELECT pg_try_advisory_lock(hashtext(?), hashtext(?)) AS locked",
      [context.practiceId, context.patientId],
    );
    locked = lockRows?.[0]?.locked === true;
    if (!locked) return { busy: true, complete: false };

    await connection.execute(
      `INSERT INTO clinical_vector_backfill_progress
        (practice_id, patient_id, source_type)
       VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
      [context.practiceId, context.patientId, SOURCE_TYPE],
    );
    if (options.restart === true) {
      await connection.execute(
        `UPDATE clinical_vector_backfill_progress
           SET last_source_id = ?::uuid, state = 'pending',
               scanned_count = 0, indexed_count = 0,
               completed_at = NULL, updated_at = NOW()
         WHERE practice_id = ? AND patient_id = ? AND source_type = ?`,
        [ZERO_UUID, context.practiceId, context.patientId, SOURCE_TYPE],
      );
    }

    const [progressRows] = await connection.execute(
      `SELECT last_source_id, state, scanned_count, indexed_count
         FROM clinical_vector_backfill_progress
        WHERE practice_id = ? AND patient_id = ? AND source_type = ?`,
      [context.practiceId, context.patientId, SOURCE_TYPE],
    );
    const progress = progressRows?.[0];
    if (progress?.state === "complete") {
      return { busy: false, complete: true, scanned: Number(progress.scanned_count),
        indexed: Number(progress.indexed_count), nextAfterId: null };
    }

    let afterId = progress?.last_source_id || ZERO_UUID;
    let scanned = Number(progress?.scanned_count || 0);
    let indexed = Number(progress?.indexed_count || 0);
    let oversized = 0;
    for (let batchNumber = 0; batchNumber < maxBatches; batchNumber += 1) {
      const batch = await indexBatch(pool, context, {
        afterId, limit: batchSize, embedDocument: options.embedDocument,
      });
      afterId = batch.nextAfterId || afterId;
      scanned += batch.scanned;
      indexed += batch.indexed;
      oversized += batch.oversized || 0;
      const complete = batch.scanned < batchSize;
      if (complete) await tombstone(pool, context);
      await connection.execute(
        `UPDATE clinical_vector_backfill_progress
            SET last_source_id = ?::uuid, state = ?, scanned_count = ?,
                indexed_count = ?, completed_at = CASE WHEN ? THEN NOW() ELSE NULL END,
                updated_at = NOW()
          WHERE practice_id = ? AND patient_id = ? AND source_type = ?`,
        [afterId, complete ? "complete" : "pending", scanned, indexed,
          complete, context.practiceId, context.patientId, SOURCE_TYPE],
      );
      if (complete) {
        return { busy: false, complete: true, scanned, indexed, oversized,
          nextAfterId: null };
      }
    }
    return { busy: false, complete: false, scanned, indexed, oversized,
      nextAfterId: afterId };
  } finally {
    if (locked) {
      try {
        await connection.execute(
          "SELECT pg_advisory_unlock(hashtext(?), hashtext(?))",
          [context.practiceId, context.patientId],
        );
      } finally {
        connection.release();
      }
    } else {
      connection.release();
    }
  }
}

module.exports = { runPatientSummaryBackfill };
