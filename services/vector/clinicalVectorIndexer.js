const { createHash } = require("node:crypto");
const { AuthorizationError, assertPatientInPractice } = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");
const { splitIntoPassages } = require("../bm25/clinicalPassageExtractor");
const { MODEL, embedClinicalText, validateEmbedding } = require("./clinicalEmbeddingService");
const MAX_SOURCE_CHARS = 60000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE_TYPES = new Set([
  "clinical_note", "transcription_summary", "transcription_raw", "encounter",
  "patient_vital", "patient_medication", "prescription", "patient_allergy",
  "patient_condition", "lab_order", "lab_result", "immunization",
  "patient_document",
]);

function chunkClinicalText(text) {
  return splitIntoPassages(text, { passageChars: 1200, overlapChars: 150 })
    .map(({ passageText }) => passageText);
}

async function assertIndexScope(pool, context, source) {
  if (!context?.actorId) throw new AuthorizationError(401, "Unauthorized");
  if (!hasAuthorizedPatientScope(context)) throw new AuthorizationError(403, "Access denied");
  if (source.patientId !== context.patientId || source.practiceId !== context.practiceId) {
    throw new AuthorizationError(403, "Access denied");
  }
  if (!UUID.test(String(source.recordId || "")) ||
      !SOURCE_TYPES.has(source.type) || !source.version) {
    throw new TypeError("Source identity and version are required");
  }
  await assertPatientInPractice(pool, context.patientId, context.practiceId);
}

async function replaceClinicalSource(pool, context, source, options = {}) {
  await assertIndexScope(pool, context, source);
  if (String(source.text || "").length > MAX_SOURCE_CHARS) {
    throw new RangeError("Clinical source exceeds the indexing limit");
  }
  const chunks = chunkClinicalText(source.text);
  const embedDocument = options.embedDocument ||
    ((text) => embedClinicalText(text, "RETRIEVAL_DOCUMENT"));
  const rows = [];
  for (let index = 0; index < chunks.length; index += 1) {
    rows.push({
      index,
      text: chunks[index],
      hash: createHash("sha256").update(chunks[index]).digest("hex"),
      vector: validateEmbedding(await embedDocument(chunks[index])),
    });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE clinical_vector_passages SET deleted_at = NOW()
        WHERE practice_id = ? AND patient_id = ?
          AND source_type = ? AND source_record_id = ? AND deleted_at IS NULL`,
      [context.practiceId, context.patientId, source.type, source.recordId],
    );
    for (const row of rows) {
      await connection.execute(
        `INSERT INTO clinical_vector_passages
          (practice_id, patient_id, encounter_id, source_type, source_record_id,
           source_version, source_updated_at, passage_index, passage_text,
           content_hash, embedding_model, embedding, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::vector, NULL)
         ON CONFLICT (practice_id, patient_id, source_type, source_record_id,
                      source_version, passage_index)
         DO UPDATE SET passage_text = EXCLUDED.passage_text,
           content_hash = EXCLUDED.content_hash, embedding_model = EXCLUDED.embedding_model,
           embedding = EXCLUDED.embedding, source_updated_at = EXCLUDED.source_updated_at,
           deleted_at = NULL, indexed_at = NOW()`,
        [context.practiceId, context.patientId, source.encounterId || null,
          source.type, source.recordId, source.version, source.updatedAt || null,
          row.index, row.text, row.hash, MODEL, JSON.stringify(row.vector)],
      );
    }
    await connection.commit();
    return { passageCount: rows.length, sourceVersion: source.version };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = { MAX_SOURCE_CHARS, chunkClinicalText, replaceClinicalSource };
