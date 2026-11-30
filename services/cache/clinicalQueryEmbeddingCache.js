const { createHash } = require("node:crypto");
const { MODEL, embedClinicalText, validateEmbedding } = require("../vector/clinicalEmbeddingService");

const TTL_SECONDS = 600;

function embeddingKey(context, text) {
  const digest = createHash("sha256").update(JSON.stringify({
    model: MODEL,
    location: process.env.CLINICAL_EMBEDDING_LOCATION || "us",
    actorId: context.actorId,
    practiceId: context.practiceId,
    patientId: context.patientId,
    text,
  })).digest("hex");
  return `tia:query-embedding:${digest}`;
}

async function getOrEmbedQuery(context, text) {
  const redis = require("../../config/redis");
  const key = embeddingKey(context, text);
  if (redis?.status === "ready") {
    try {
      const cached = await redis.get(key);
      if (cached) return validateEmbedding(JSON.parse(cached));
    } catch {
      // An invalid or unavailable cache entry never controls retrieval.
    }
  }
  const vector = validateEmbedding(await embedClinicalText(text, "RETRIEVAL_QUERY"));
  if (redis?.status === "ready") {
    try { await redis.set(key, JSON.stringify(vector), "EX", TTL_SECONDS); }
    catch { /* Cache is optional. */ }
  }
  return vector;
}

module.exports = { embeddingKey, getOrEmbedQuery };
