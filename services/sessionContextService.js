// =====================================================
// SESSION CONTEXT KINDS (Universal AI Assistant — Phase 0)
// =====================================================
// Durable conversation scope. Does not grant authorization.
// Patient/encounter binding still goes through clinicalContextService.

const SESSION_CONTEXTS = Object.freeze({
  NONE: "NONE",
  PRACTICE: "PRACTICE",
  PATIENT: "PATIENT",
  ENCOUNTER: "ENCOUNTER",
  COLLECTION: "COLLECTION",
});

const SESSION_CONTEXT_SET = new Set(Object.values(SESSION_CONTEXTS));

/**
 * Normalize a stored / requested session context kind.
 * Unknown or empty → NONE.
 */
function normalizeSessionContext(value) {
  const raw = String(value || "")
    .trim()
    .toUpperCase();
  if (SESSION_CONTEXT_SET.has(raw)) return raw;
  return SESSION_CONTEXTS.NONE;
}

/**
 * Derive session context from explicit bindings.
 * Collection is only set when collectionIds are explicitly provided.
 */
function deriveSessionContext({
  patientId = null,
  encounterId = null,
  collectionIds = null,
  practiceOnly = false,
} = {}) {
  const hasCollection =
    Array.isArray(collectionIds) &&
    collectionIds.some((id) => id != null && String(id).trim() !== "");
  if (hasCollection) return SESSION_CONTEXTS.COLLECTION;

  const hasEncounter =
    encounterId != null && String(encounterId).trim() !== "";
  const hasPatient = patientId != null && String(patientId).trim() !== "";

  if (hasEncounter && hasPatient) return SESSION_CONTEXTS.ENCOUNTER;
  if (hasPatient) return SESSION_CONTEXTS.PATIENT;
  if (practiceOnly) return SESSION_CONTEXTS.PRACTICE;
  return SESSION_CONTEXTS.NONE;
}

/**
 * Read session context from Redis session metadata or durable DB row.
 */
function readSessionContext(sessionOrRow) {
  if (!sessionOrRow) return SESSION_CONTEXTS.NONE;
  const fromMeta = sessionOrRow?.metadata?.sessionContext;
  if (fromMeta) return normalizeSessionContext(fromMeta);
  const fromRow =
    sessionOrRow.session_context || sessionOrRow.sessionContext;
  if (fromRow) return normalizeSessionContext(fromRow);

  // Legacy inference from bindings only (never invent chart scope)
  return deriveSessionContext({
    patientId: sessionOrRow.patientId ?? sessionOrRow.patient_id ?? null,
    encounterId:
      sessionOrRow?.metadata?.encounterId ??
      sessionOrRow.encounter_id ??
      null,
  });
}

/**
 * True when the session may load chart tools / patient PHI.
 * NONE / PRACTICE / empty never inherit chart tools.
 */
function sessionAllowsChartTools(sessionContext) {
  const ctx = normalizeSessionContext(sessionContext);
  return (
    ctx === SESSION_CONTEXTS.PATIENT ||
    ctx === SESSION_CONTEXTS.ENCOUNTER ||
    ctx === SESSION_CONTEXTS.COLLECTION
  );
}

/**
 * Practice-scoped operations (worklists) — no patient chart required.
 */
function sessionIsPracticeScoped(sessionContext) {
  return normalizeSessionContext(sessionContext) === SESSION_CONTEXTS.PRACTICE;
}

module.exports = {
  SESSION_CONTEXTS,
  normalizeSessionContext,
  deriveSessionContext,
  readSessionContext,
  sessionAllowsChartTools,
  sessionIsPracticeScoped,
};
