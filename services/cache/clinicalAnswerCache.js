const { createHash } = require("node:crypto");
const { assertPatientInPractice } = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");

const TTL_SECONDS = 120;
const CACHE_VERSION = 1;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeQuestion(prompt) {
  return String(prompt || "").trim().toLowerCase()
    .replace(/[.!?]+$/g, "").replace(/\s+/g, " ");
}

const equivalentQuestions = new Map([
  ["summarize the patient's medical history", "medical_history_summary"],
  ["summarize this patient's medical history", "medical_history_summary"],
  ["give me this patient's medical history", "medical_history_summary"],
  ["what is this patient's medical history", "medical_history_summary"],
  ["show this patient's medical history", "medical_history_summary"],
  ["summarize this patient's consultation notes", "consultation_notes_summary"],
  ["summarize the patient's consultation notes", "consultation_notes_summary"],
  ["give me a summary of this patient's consultation notes", "consultation_notes_summary"],
]);

function cacheableQuestion(prompt, classification, history) {
  if (classification?.intent !== "CLINICAL_QA" ||
      classification?.methodName ||
      typeof prompt !== "string" || prompt.length > 300 || /[\r\n;]/.test(prompt)) return null;
  const normalized = normalizeQuestion(prompt);
  if (!normalized || /\b(and|also|what about|how about|this one|that one|same as before|continue)\b/.test(normalized) ||
      /\b(delete|add|change|update|prescribe|order|draft|write|send|submit|sign)\b/.test(normalized)) {
    return null;
  }
  const reviewed = equivalentQuestions.get(normalized);
  if (Array.isArray(history) && history.length && !reviewed) return null;
  if (!reviewed &&
      (!/^(what|which|when|where|how|summarize|list|show|tell me|give me)\b/.test(normalized) ||
       !/\b(patient|chart|note|visit|encounter|history|medication|allergy|diagnos|lab)\b/.test(normalized))) {
    return null;
  }
  return reviewed || `exact:${normalized}`;
}

async function chartFingerprint(pool, context, patientData) {
  if (!hasAuthorizedPatientScope(context)) return null;
  await assertPatientInPractice(pool, context.patientId, context.practiceId);
  const [rows] = await pool.execute(
    `SELECT MD5(COALESCE(STRING_AGG(
       ts.id::text || ':' || COALESCE(cn.status, '') || ':' ||
       COALESCE(cn.note_type, '') || ':' || COALESCE(cn.source, '') || ':' ||
       COALESCE(cn.updated_at::text, '') || ':' ||
       COALESCE(e.date_of_service::text, '') || ':' ||
       COALESCE(ts.is_summary_deleted::text, '') || ':' ||
       MD5(COALESCE(ts.summarized_text, '')),
       '|' ORDER BY ts.id), '')) AS summary_digest
       FROM public.transcription_sessions ts
       JOIN public.clinical_notes cn ON cn.id = ts.note_id
       JOIN public.encounters e ON e.id = cn.encounter_id
       JOIN public.locations l ON l.id = e.location_id
      WHERE e.patient_id = ? AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false`,
    [context.patientId, context.practiceId],
  );
  const { createdAt, updatedAt, ...chart } = patientData || {};
  return sha256(JSON.stringify({
    chart,
    summaries: rows?.[0]?.summary_digest || "",
  }));
}

function cacheKey(context, questionKey, fingerprint, preferences) {
  return `tia:clinical-answer:v${CACHE_VERSION}:${sha256(JSON.stringify({
    actorId: context.actorId,
    practiceId: context.practiceId,
    patientId: context.patientId,
    epoch: context.epoch,
    questionKey,
    fingerprint,
    preferences,
  }))}`;
}

async function readClinicalAnswer(key) {
  const redis = require("../../config/redis");
  if (!redis || redis.status !== "ready") return null;
  try {
    const raw = await redis.get(key);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    return entry?.version === CACHE_VERSION && typeof entry.answer === "string"
      ? entry.answer : null;
  } catch {
    return null;
  }
}

function isCacheableAnswer(answer, summaryReferences, usedToolNames) {
  return typeof answer === "string" && answer.length > 30 &&
    answer.length <= 12000 && Array.isArray(summaryReferences) &&
    summaryReferences.some((ref) => ref?.noteId && answer.includes(ref.noteId)) &&
    Array.isArray(usedToolNames) && usedToolNames.length > 0 &&
    usedToolNames.every((name) => name === "search_clinical_summaries_hybrid") &&
    !/\b(please try again|could not|unable to|chart changed|reselect the patient)\b/i.test(answer);
}

async function writeClinicalAnswer(key, answer, summaryReferences, usedToolNames) {
  const redis = require("../../config/redis");
  if (!isCacheableAnswer(answer, summaryReferences, usedToolNames) ||
      !redis || redis.status !== "ready") return false;
  try {
    await redis.set(key, JSON.stringify({ version: CACHE_VERSION, answer }),
      "EX", TTL_SECONDS);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  cacheableQuestion,
  chartFingerprint,
  cacheKey,
  readClinicalAnswer,
  writeClinicalAnswer,
  isCacheableAnswer,
};
