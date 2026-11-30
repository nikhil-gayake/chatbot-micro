// =====================================================
// ENCOUNTER LIST READER
// =====================================================
// Practice-scoped encounter listing for the active patient.
// Reuses authorizationService via ClinicalContext — no model IDs.

const {
  AuthorizationError,
  assertPatientInPractice,
} = require("./authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("./clinicalContextService");

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 50;

function clampLimit(limit, fallback = DEFAULT_LIST_LIMIT) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), MAX_LIST_LIMIT);
}

function requireReadablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

/**
 * List non-deleted encounters for an authorized ClinicalContext.
 * Ordering: date_of_service DESC, created_at DESC, id DESC.
 *
 * @returns {Promise<object[]>}
 */
async function listPatientEncounters(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);

  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const limit = clampLimit(options.limit, DEFAULT_LIST_LIMIT);

  const sql = `
    SELECT
      e.id,
      e.date_of_service,
      e.visit_status,
      e.visit_type,
      e.provider_id,
      e.fin,
      e.mrn,
      e.bed_assignment,
      e.is_signed_notes,
      e.created_at,
      l.location_name,
      l.practice_id,
      TRIM(
        COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')
      ) AS provider_name
    FROM public.encounters e
    INNER JOIN public.locations l
      ON l.id = e.location_id
    LEFT JOIN public.users u
      ON u.id = e.provider_id
    WHERE e.patient_id = ?
      AND l.practice_id = ?
      AND COALESCE(e.is_delete, false) = false
    ORDER BY
      e.date_of_service DESC NULLS LAST,
      e.created_at DESC NULLS LAST,
      e.id DESC
    LIMIT ?
  `;

  const [rows] = await pool.execute(sql, [
    clinicalContext.patientId,
    clinicalContext.practiceId,
    limit,
  ]);

  return (rows || []).map((row) => ({
    encounterId: row.id == null ? null : String(row.id),
    dateOfService: row.date_of_service == null ? null : String(row.date_of_service),
    visitStatus: row.visit_status == null ? null : String(row.visit_status),
    visitType: row.visit_type == null ? null : String(row.visit_type),
    location: row.location_name == null ? null : String(row.location_name),
    providerId: row.provider_id == null ? null : String(row.provider_id),
    providerName: String(row.provider_name || "").trim() || null,
    fin: row.fin == null ? null : String(row.fin),
    mrn: row.mrn == null ? null : String(row.mrn),
    bedAssignment:
      row.bed_assignment == null ? null : String(row.bed_assignment),
    notesSigned:
      row.is_signed_notes == null ? null : Boolean(row.is_signed_notes),
    practiceId: row.practice_id == null ? null : String(row.practice_id),
  }));
}

module.exports = {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  clampLimit,
  listPatientEncounters,
};
