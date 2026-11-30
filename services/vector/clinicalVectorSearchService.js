const {
  AuthorizationError,
  assertPatientInPractice,
  hasRequestAuthorization,
} = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");
const { MODEL, validateEmbedding } = require("./clinicalEmbeddingService");
const { getOrEmbedQuery } = require("../cache/clinicalQueryEmbeddingCache");

async function searchSemanticCandidates(pool, clinicalContext, question, options = {}) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
  if (typeof question !== "string" || !question.trim()) {
    return [];
  }
  if (!hasRequestAuthorization(options.requestAuthz, clinicalContext)) {
    await assertPatientInPractice(pool, clinicalContext.patientId, clinicalContext.practiceId);
  }

  const [indexed] = await pool.execute(
    `SELECT 1 FROM clinical_vector_passages
      WHERE practice_id = ? AND patient_id = ?
        AND embedding_model = ? AND deleted_at IS NULL LIMIT 1`,
    [clinicalContext.practiceId, clinicalContext.patientId, MODEL],
  );
  if (!indexed?.length) return [];

  const embedQuery = options.embedQuery ||
    ((text) => getOrEmbedQuery(clinicalContext, text));
  const embedding = validateEmbedding(await embedQuery(question));
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit)) || 10, 1), 30);
  const [rows] = await pool.execute(
    `SELECT source_type, source_record_id, source_version, source_updated_at,
            encounter_id, passage_index, content_hash,
            embedding <=> ?::vector AS distance
       FROM clinical_vector_passages
      WHERE practice_id = ? AND patient_id = ?
        AND embedding_model = ? AND deleted_at IS NULL
      ORDER BY embedding <=> ?::vector
      LIMIT ?`,
    [JSON.stringify(embedding), clinicalContext.practiceId,
      clinicalContext.patientId, MODEL, JSON.stringify(embedding), limit],
  );
  // References only. The caller loads current summaries with the same patient and practice scope.
  return rows || [];
}

module.exports = { searchSemanticCandidates };
