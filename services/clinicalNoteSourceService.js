// =====================================================
// MAIN CLINICAL NOTE READER (NoteEditor source of truth)
// =====================================================
// Matches Tiamd-plus-backend getClinicalNoteByEncounter:
// clinical_notes where source IS NULL OR source <> 'sticky_note'
// → latest transcription_sessions.raw_transcript
//
// This is what NoteEditor sends to notes-builder /generate.

const {
  AuthorizationError,
  assertPatientInPractice,
} = require("./authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("./clinicalContextService");
const {
  getStickyNoteForEncounter,
} = require("./stickyNoteService");

function requireReadablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function stripHtmlToPlain(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Load main (non-sticky) clinical note original text for an encounter.
 * Same document NoteEditor uses for Summarize.
 */
async function getMainClinicalNoteForEncounter(
  pool,
  clinicalContext,
  encounterId,
) {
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
    SELECT
      cn.id              AS note_id,
      cn.encounter_id,
      cn.note_type,
      cn.specialty,
      cn.dos,
      cn.status,
      COALESCE(cn.is_finalize, false) AS is_finalize,
      cn.source,
      cn.updated_at,
      e.patient_id,
      e.mrn              AS encounter_mrn,
      e.date_of_service  AS encounter_dos,
      e.visit_status,
      l.practice_id,
      ts.id              AS transcription_session_id,
      ts.raw_transcript,
      ts.summarized_text,
      COALESCE(ts.is_original_deleted, false) AS is_original_deleted,
      COALESCE(ts.is_summary_deleted, false)  AS is_summary_deleted
    FROM public.clinical_notes cn
    INNER JOIN public.encounters e
      ON e.id = cn.encounter_id
    INNER JOIN public.locations l
      ON l.id = e.location_id
    LEFT JOIN LATERAL (
      SELECT
        ts.id,
        ts.raw_transcript,
        ts.summarized_text,
        ts.is_original_deleted,
        ts.is_summary_deleted
      FROM public.transcription_sessions ts
      WHERE ts.note_id = cn.id
      ORDER BY
        ts.ended_at DESC NULLS LAST,
        ts.started_at DESC NULLS LAST,
        ts.id DESC
      LIMIT 1
    ) ts ON true
    WHERE cn.encounter_id = ?
      AND (cn.source IS NULL OR cn.source <> 'sticky_note')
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
  const row = rows?.[0];
  if (!row) return null;

  const originalDeleted = Boolean(row.is_original_deleted);
  const summaryDeleted = Boolean(row.is_summary_deleted);
  const rawHtml = originalDeleted ? "" : String(row.raw_transcript || "");
  const summaryHtml = summaryDeleted
    ? ""
    : String(row.summarized_text || "");

  return {
    noteId: row.note_id == null ? null : String(row.note_id),
    encounterId: String(row.encounter_id),
    noteType: row.note_type || null,
    specialty: row.specialty || null,
    dos: row.dos || row.encounter_dos || null,
    status: row.status || null,
    isFinalize: Boolean(row.is_finalize),
    mrn: row.encounter_mrn || null,
    visitStatus: row.visit_status || null,
    rawTranscript: stripHtmlToPlain(rawHtml),
    summarizedText: stripHtmlToPlain(summaryHtml),
    // Raw HTML retained for section copy / attestation extraction (read-only)
    rawTranscriptHtml: rawHtml,
    summarizedTextHtml: summaryHtml,
  };
}

/**
 * Build the text NoteEditor-equivalent summarize input for chat:
 * 1) main note raw_transcript (primary)
 * 2) sticky body if present and not already contained in main
 * 3) clinician addendum from chat
 *
 * @returns {Promise<{
 *   ok: boolean,
 *   text?: string,
 *   noteId?: string|null,
 *   encounterId?: string|null,
 *   specialty?: string|null,
 *   dos?: string|null,
 *   mrn?: string|null,
 *   noteType?: string|null,
 *   sources?: string[],
 *   error?: string,
 * }>}
 */
async function buildNoteDigestSourceText({
  pool,
  clinicalContext,
  encounterId,
  addendum = "",
} = {}) {
  const main = encounterId
    ? await getMainClinicalNoteForEncounter(
        pool,
        clinicalContext,
        encounterId,
      )
    : null;

  let sticky = null;
  try {
    sticky = encounterId
      ? await getStickyNoteForEncounter(pool, clinicalContext, encounterId)
      : null;
  } catch {
    sticky = null;
  }

  const mainBody = String(main?.rawTranscript || "").trim();
  const stickyBody = String(sticky?.stickyText || "").trim();
  const extra = String(addendum || "").trim();

  const parts = [];
  const sources = [];

  if (mainBody) {
    parts.push(mainBody);
    sources.push("main_raw_transcript");
  }

  // Only append sticky if it adds content not already merged into main
  if (stickyBody) {
    const stickyPlain = stripHtmlToPlain(stickyBody);
    const alreadyInMain =
      mainBody &&
      stickyPlain &&
      mainBody.replace(/\s+/g, " ").includes(
        stickyPlain.replace(/\s+/g, " ").slice(0, Math.min(120, stickyPlain.length)),
      );
    if (!alreadyInMain) {
      parts.push(stickyPlain);
      sources.push("sticky_note");
    }
  }

  if (extra) {
    parts.push(extra);
    sources.push("chat_addendum");
  }

  const text = parts.filter(Boolean).join("\n\n").trim();
  if (!text) {
    return {
      ok: false,
      error:
        "No note content found for this encounter. Open NoteEditor or Sticky, add text, " +
        "or say `add: your text` and ask me to summarize.",
      encounterId: encounterId || null,
      noteId: main?.noteId || sticky?.noteId || null,
      sources: [],
    };
  }

  return {
    ok: true,
    text,
    noteId: main?.noteId || sticky?.noteId || null,
    encounterId: main?.encounterId || sticky?.encounterId || encounterId || null,
    specialty: main?.specialty || sticky?.specialty || null,
    dos: main?.dos || sticky?.dos || null,
    mrn: main?.mrn || sticky?.mrn || null,
    noteType: main?.noteType || null,
    sources,
  };
}

module.exports = {
  stripHtmlToPlain,
  getMainClinicalNoteForEncounter,
  buildNoteDigestSourceText,
};
