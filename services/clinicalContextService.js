// =====================================================
// CLINICAL CONTEXT SERVICE
// =====================================================
// Trusted ClinicalContext builder for chatbot reads/tools.
// Reuses authorizationService — does not reimplement membership SQL.
//
// Step 1.3: context epoch + patient-switch transition helpers.
// Future: explicit encounter selection, typed evidence, read-only tools.

const {
  AuthorizationError,
  resolvePracticeId,
  assertPracticeAccess,
  assertPatientInPractice,
} = require("./authorizationService");

/** First epoch assigned when a patient-bound session is created. */
const INITIAL_CONTEXT_EPOCH = 1;

/**
 * Minimal trusted clinical scope for a request.
 * Optional fields stay null until explicitly authorized/selected.
 *
 * @typedef {Object} ClinicalContext
 * @property {string|null} actorId
 * @property {string|null} practiceId
 * @property {string|null} patientId
 * @property {string|null} encounterId
 * @property {string|null} dateOfService  YYYY-MM-DD from encounters.date_of_service
 * @property {string|null} encounterLocation
 * @property {number|null} epoch
 */

/**
 * Create an immutable ClinicalContext. Never trust model-supplied IDs —
 * callers must pass only server-authorized values.
 *
 * @returns {ClinicalContext}
 */
function createClinicalContext({
  actorId = null,
  practiceId = null,
  patientId = null,
  encounterId = null,
  dateOfService = null,
  encounterLocation = null,
  epoch = null,
} = {}) {
  return Object.freeze({
    actorId: actorId == null || actorId === "" ? null : String(actorId),
    practiceId:
      practiceId == null || practiceId === "" ? null : String(practiceId),
    patientId:
      patientId == null || patientId === "" ? null : String(patientId),
    encounterId:
      encounterId == null || encounterId === "" ? null : String(encounterId),
    dateOfService:
      dateOfService == null || dateOfService === ""
        ? null
        : String(dateOfService).slice(0, 10),
    encounterLocation:
      encounterLocation == null || encounterLocation === ""
        ? null
        : String(encounterLocation),
    epoch: normalizeEpoch(epoch),
  });
}

/**
 * Decide which encounterId to authorize for this request.
 * Never invent / latest-fallback. Client ENCOUNTER bind wins; PATIENT
 * (or patientId without encounterId) clears sticky session encounter.
 *
 * @returns {string|null}
 */
function resolveRequestEncounterId({
  bodyEncounterId = null,
  bodyContextMode = null,
  sessionEncounterId = null,
  requestPatientId = null,
} = {}) {
  const mode = String(bodyContextMode || "")
    .trim()
    .toUpperCase();
  const bodyEnc =
    bodyEncounterId != null && String(bodyEncounterId).trim() !== ""
      ? String(bodyEncounterId).trim()
      : null;
  const sessionEnc =
    sessionEncounterId != null && String(sessionEncounterId).trim() !== ""
      ? String(sessionEncounterId).trim()
      : null;
  const hasRequestPatient =
    requestPatientId != null && String(requestPatientId).trim() !== "";

  if (bodyEnc) return bodyEnc;
  if (mode === "PATIENT") return null;
  if (mode === "ENCOUNTER") return null; // ENCOUNTER without id is invalid — do not inherit
  // Patient-bound request that omitted encounterId → clear sticky encounter
  if (hasRequestPatient) return null;
  return sessionEnc;
}

function normalizeEpoch(epoch) {
  if (epoch == null || epoch === "") return null;
  const n = Number(epoch);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return null;
  return n;
}

function initialEpoch() {
  return INITIAL_CONTEXT_EPOCH;
}

function incrementEpoch(current) {
  const n = normalizeEpoch(current);
  return (n || INITIAL_CONTEXT_EPOCH) + 1;
}

/**
 * Read epoch from Redis/session metadata. Legacy sessions without epoch
 * are treated as epoch 1 (fail closed for client-supplied older values).
 */
function readSessionEpoch(session) {
  return normalizeEpoch(session?.metadata?.contextEpoch) || INITIAL_CONTEXT_EPOCH;
}

/**
 * Optional client epoch from request body. When present it must match the
 * active session epoch; mismatch ⇒ stale request.
 */
function parseClientEpoch(body = {}) {
  return normalizeEpoch(body?.contextEpoch ?? body?.epoch);
}

/**
 * Resolve continue vs intentional patient switch vs stale epoch.
 *
 * Patient switches REQUIRE a client contextEpoch that matches the durable
 * session epoch. Missing/mismatched epoch ⇒ 409 (never an accidental switch).
 * Same-patient continue may omit clientEpoch for backward compatibility.
 *
 * @returns {{ type: 'continue'|'switch'|'stale', ... }}
 */
function resolvePatientContextTransition({
  sessionPatientId,
  requestPatientId,
  sessionEpoch,
  clientEpoch,
} = {}) {
  const currentEpoch = normalizeEpoch(sessionEpoch) || INITIAL_CONTEXT_EPOCH;
  const requestedClientEpoch = normalizeEpoch(clientEpoch);

  if (
    requestedClientEpoch != null &&
    requestedClientEpoch !== currentEpoch
  ) {
    return {
      type: "stale",
      status: 409,
      message: "Clinical context epoch is out of date",
      epoch: currentEpoch,
      patientId: sessionPatientId == null ? null : String(sessionPatientId),
    };
  }

  const hasRequestPatient =
    requestPatientId != null && String(requestPatientId).trim() !== "";

  if (
    hasRequestPatient &&
    String(requestPatientId) !== String(sessionPatientId)
  ) {
    // First bind onto a patient-free session (NONE/PRACTICE → PATIENT):
    // allow without client epoch so rounding-list / search selection works
    // even if the prior sessionId was reused without a cleared epoch.
    if (sessionPatientId == null || String(sessionPatientId).trim() === "") {
      return {
        type: "switch",
        fromPatientId: null,
        toPatientId: String(requestPatientId),
        previousEpoch: currentEpoch,
        nextEpoch: incrementEpoch(currentEpoch),
      };
    }

    // Hardening: patient-to-patient switch requires a matching epoch
    if (requestedClientEpoch == null) {
      return {
        type: "stale",
        status: 409,
        message: "contextEpoch is required to change patient context",
        epoch: currentEpoch,
        patientId: sessionPatientId == null ? null : String(sessionPatientId),
      };
    }

    return {
      type: "switch",
      fromPatientId:
        sessionPatientId == null ? null : String(sessionPatientId),
      toPatientId: String(requestPatientId),
      previousEpoch: currentEpoch,
      nextEpoch: incrementEpoch(currentEpoch),
    };
  }

  return {
    type: "continue",
    patientId: sessionPatientId == null ? null : String(sessionPatientId),
    epoch: currentEpoch,
  };
}

/**
 * Read durable epoch from a chatbot_sessions DB row.
 */
function readDurableEpoch(dbSessionRow) {
  return (
    normalizeEpoch(dbSessionRow?.context_epoch) ||
    normalizeEpoch(dbSessionRow?.contextEpoch) ||
    INITIAL_CONTEXT_EPOCH
  );
}

/**
 * Actor-only context (no practice/patient). For generic chatbot paths.
 * Fail closed if JWT identity is missing.
 *
 * @returns {ClinicalContext}
 */
function buildActorContext(req) {
  const actorId = req?.user?.id;
  if (!actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }

  return createClinicalContext({
    actorId,
    practiceId: null,
    patientId: null,
    encounterId: null,
    epoch: null,
  });
}

/**
 * Resolve and authorize practice from the authenticated request.
 * Patient / encounter remain null. Does not load charts.
 *
 * @returns {Promise<ClinicalContext>}
 */
async function buildAuthorizedPracticeContext(pool, req) {
  const actorId = req?.user?.id;
  if (!actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }

  const practiceId = resolvePracticeId(req);
  await assertPracticeAccess(pool, req.user, practiceId);

  return createClinicalContext({
    actorId,
    practiceId,
    patientId: null,
    encounterId: null,
    epoch: null,
  });
}

/**
 * Authorize a patient into an already practice-authorized context.
 * Epoch must be supplied by the caller (session create / continue / switch).
 *
 * @param {ClinicalContext} practiceContext
 * @param {string} patientId
 * @param {{ epoch?: number|null }} [options]
 * @returns {Promise<ClinicalContext>}
 */
/**
 * Validate encounter belongs to the authorized patient + practice.
 * Returns the encounter id string, or throws.
 */
async function assertEncounterInPatientPractice(
  pool,
  encounterId,
  patientId,
  practiceId,
) {
  const eid = encounterId == null || encounterId === "" ? null : String(encounterId);
  if (!eid) {
    throw new AuthorizationError(400, "Encounter selection is required");
  }

  const [rows] = await pool.execute(
    `
      SELECT e.id,
             e.date_of_service,
             COALESCE(l.location_name, '') AS location_name
      FROM public.encounters e
      INNER JOIN public.locations l ON l.id = e.location_id
      WHERE e.id = ?
        AND e.patient_id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false
      LIMIT 1
    `,
    [eid, patientId, practiceId],
  );

  if (!rows?.[0]?.id) {
    throw new AuthorizationError(404, "Encounter not found");
  }
  const dos = rows[0].date_of_service;
  return {
    id: String(rows[0].id),
    dateOfService:
      dos == null || dos === ""
        ? null
        : String(dos).slice(0, 10),
    location:
      rows[0].location_name == null || rows[0].location_name === ""
        ? null
        : String(rows[0].location_name),
  };
}

/**
 * Resolve patient_id from an encounter that belongs to the practice.
 * Used when the UI opens chat at encounter level but patientId was dropped
 * from the request body — never widens outside the authorized practice.
 *
 * @returns {Promise<string|null>}
 */
async function resolvePatientIdFromPracticeEncounter(
  pool,
  encounterId,
  practiceId,
) {
  const eid =
    encounterId == null || encounterId === "" ? null : String(encounterId);
  const pid =
    practiceId == null || practiceId === "" ? null : String(practiceId);
  if (!eid || !pid) return null;

  const [rows] = await pool.execute(
    `
      SELECT e.patient_id
      FROM public.encounters e
      INNER JOIN public.locations l ON l.id = e.location_id
      WHERE e.id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false
      LIMIT 1
    `,
    [eid, pid],
  );

  const patientId = rows?.[0]?.patient_id;
  return patientId == null || patientId === "" ? null : String(patientId);
}

async function authorizePatientInContext(
  pool,
  practiceContext,
  patientId,
  { epoch = null, encounterId = null } = {},
) {
  if (!practiceContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }

  if (!practiceContext?.practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }

  if (patientId == null || patientId === "") {
    throw new AuthorizationError(400, "Patient selection is required");
  }

  await assertPatientInPractice(
    pool,
    patientId,
    practiceContext.practiceId,
  );

  let trustedEncounterId = null;
  let trustedDos = null;
  let trustedLocation = null;
  if (encounterId != null && String(encounterId).trim() !== "") {
    const trusted = await assertEncounterInPatientPractice(
      pool,
      encounterId,
      patientId,
      practiceContext.practiceId,
    );
    // Back-compat: older callers may still expect a string id from assert*
    trustedEncounterId =
      trusted && typeof trusted === "object" ? trusted.id : String(trusted);
    trustedDos =
      trusted && typeof trusted === "object" ? trusted.dateOfService : null;
    trustedLocation =
      trusted && typeof trusted === "object" ? trusted.location : null;
  }

  return createClinicalContext({
    actorId: practiceContext.actorId,
    practiceId: practiceContext.practiceId,
    patientId,
    encounterId: trustedEncounterId,
    dateOfService: trustedDos,
    encounterLocation: trustedLocation,
    epoch: epoch == null ? practiceContext.epoch : epoch,
  });
}

/**
 * Full patient ClinicalContext from authenticated request + known patientId.
 *
 * @returns {Promise<ClinicalContext>}
 */
async function buildPatientClinicalContext(
  pool,
  req,
  patientId,
  { epoch = INITIAL_CONTEXT_EPOCH } = {},
) {
  const practiceContext = await buildAuthorizedPracticeContext(pool, req);
  return authorizePatientInContext(pool, practiceContext, patientId, {
    epoch,
  });
}

/**
 * True when context already carries a trusted actor + practice + patient.
 */
function hasAuthorizedPatientScope(clinicalContext) {
  return Boolean(
    clinicalContext?.actorId &&
      clinicalContext?.practiceId &&
      clinicalContext?.patientId,
  );
}

/**
 * True when context carries trusted actor + practice (patient optional).
 * Used for future practice-level worklists — never grants patient chart access.
 */
function hasAuthorizedPracticeScope(clinicalContext) {
  return Boolean(clinicalContext?.actorId && clinicalContext?.practiceId);
}

module.exports = {
  AuthorizationError,
  INITIAL_CONTEXT_EPOCH,
  createClinicalContext,
  normalizeEpoch,
  initialEpoch,
  incrementEpoch,
  readSessionEpoch,
  readDurableEpoch,
  parseClientEpoch,
  resolvePatientContextTransition,
  resolveRequestEncounterId,
  buildActorContext,
  buildAuthorizedPracticeContext,
  authorizePatientInContext,
  assertEncounterInPatientPractice,
  resolvePatientIdFromPracticeEncounter,
  buildPatientClinicalContext,
  hasAuthorizedPatientScope,
  hasAuthorizedPracticeScope,
};
