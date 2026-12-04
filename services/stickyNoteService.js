// =====================================================
// STICKY NOTE READER
// =====================================================
// Practice-scoped sticky note for an encounter / patient.
// Prefer sticky_note_text; fall back to sticky-row raw_transcript
// (never progress_note NoteEditor transcripts from other patients).

const {
  AuthorizationError,
  assertPatientInPractice,
} = require("./authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("./clinicalContextService");

function requireReadablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function mapStickyRow(row) {
  if (!row) return null;
  const stickyCol = String(row.sticky_note_text || "").trim();
  const rawCol = String(row.raw_transcript || "").trim();
  // sticky_note_text is the clean sticky body; raw_transcript on sticky rows
  // includes the stamped patient header block — usable if sticky col empty.
  const stickyText = stickyCol || rawCol;
  return {
    noteId: row.note_id == null ? null : String(row.note_id),
    encounterId: String(row.encounter_id),
    stickyText,
    note_type: row.note_type || null,
    noteType: row.note_type || null,
    specialty: row.specialty || null,
    dos: row.dos || row.encounter_dos || null,
    status: row.status || null,
    mrn: row.encounter_mrn || null,
    visitStatus: row.visit_status || null,
  };
}

const STICKY_SELECT = `
  SELECT
    cn.id              AS note_id,
    cn.encounter_id,
    cn.note_type,
    cn.specialty,
    cn.dos,
    cn.status,
    cn.source,
    cn.updated_at,
    e.patient_id,
    e.mrn              AS encounter_mrn,
    e.date_of_service  AS encounter_dos,
    e.visit_status,
    l.practice_id,
    ts.id              AS transcription_session_id,
    ts.sticky_note_text,
    ts.raw_transcript
  FROM public.clinical_notes cn
  INNER JOIN public.encounters e
    ON e.id = cn.encounter_id
  INNER JOIN public.locations l
    ON l.id = e.location_id
  LEFT JOIN LATERAL (
    SELECT
      ts.id,
      ts.sticky_note_text,
      ts.raw_transcript
    FROM public.transcription_sessions ts
    WHERE ts.note_id = cn.id
    ORDER BY
      ts.ended_at DESC NULLS LAST,
      ts.started_at DESC NULLS LAST,
      ts.id DESC
    LIMIT 1
  ) ts ON true
`;

/**
 * Load the latest sticky note for an encounter under ClinicalContext.
 */
async function getStickyNoteForEncounter(pool, clinicalContext, encounterId) {
  requireReadablePatientContext(clinicalContext);

  const eid = String(encounterId || "").trim();
  if (!eid) {
    throw new AuthorizationError(400, "Encounter id is required");
  }

  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const sql = `
    ${STICKY_SELECT}
    WHERE cn.encounter_id = ?
      AND cn.source = 'sticky_note'
      AND e.patient_id = ?
      AND l.practice_id = ?
      AND COALESCE(e.is_delete, false) = false
    ORDER BY cn.updated_at DESC, cn.id DESC
    LIMIT 1
  `;

  const [rows] = await pool.execute(sql, [
    eid,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  ]);
  const mapped = mapStickyRow(rows?.[0]);
  if (!mapped) return null;
  if (!mapped.stickyText) {
    return { ...mapped, stickyText: "" };
  }
  return mapped;
}

/**
 * Most recent sticky note with content for this patient (any encounter).
 * Used when the resolved encounter has no sticky yet.
 */
async function getLatestStickyNoteForPatient(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const limit = Math.min(Math.max(Number(options.limit) || 10, 1), 25);
  const sql = `
    ${STICKY_SELECT}
    WHERE cn.source = 'sticky_note'
      AND e.patient_id = ?
      AND l.practice_id = ?
      AND COALESCE(e.is_delete, false) = false
      AND (
        NULLIF(TRIM(COALESCE(ts.sticky_note_text, '')), '') IS NOT NULL
        OR NULLIF(TRIM(COALESCE(ts.raw_transcript, '')), '') IS NOT NULL
      )
    ORDER BY
      e.date_of_service DESC NULLS LAST,
      cn.updated_at DESC,
      cn.id DESC
    LIMIT ?
  `;

  const [rows] = await pool.execute(sql, [
    clinicalContext.patientId,
    clinicalContext.practiceId,
    limit,
  ]);

  for (const row of rows || []) {
    const mapped = mapStickyRow(row);
    if (mapped?.stickyText) return mapped;
  }
  return null;
}

/**
 * Patient demographics for digest identity headers (trusted chart, not transcript).
 */
async function getPatientIdentityForDigest(pool, clinicalContext) {
  requireReadablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const sql = `
    SELECT
      p.id AS patient_id,
      p.first_name,
      p.last_name,
      p.dob,
      (
        SELECT e.mrn
        FROM public.encounters e
        INNER JOIN public.locations l ON l.id = e.location_id
        WHERE e.patient_id = p.id
          AND l.practice_id = ?
          AND COALESCE(e.is_delete, false) = false
          AND e.mrn IS NOT NULL
        ORDER BY e.date_of_service DESC NULLS LAST, e.created_at DESC
        LIMIT 1
      ) AS mrn
    FROM public.patients p
    WHERE p.id = ?
    LIMIT 1
  `;

  const [rows] = await pool.execute(sql, [
    clinicalContext.practiceId,
    clinicalContext.patientId,
  ]);
  const row = rows?.[0];
  if (!row) {
    return { name: "", mrn: "", dob: "" };
  }

  return {
    name: `${row.first_name || ""} ${row.last_name || ""}`.trim(),
    mrn: row.mrn ? String(row.mrn) : "",
    dob: row.dob ? String(row.dob) : "",
  };
}

module.exports = {
  getStickyNoteForEncounter,
  getLatestStickyNoteForPatient,
  getPatientIdentityForDigest,
};
