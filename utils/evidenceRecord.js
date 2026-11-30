// =====================================================
// EVIDENCE RECORD
// =====================================================
// Stable, source-backed clinical evidence representation.
// Separate from Gemini prompt formatting. No invented citations.

/**
 * @typedef {Object} EvidenceRecord
 * @property {string} evidenceId
 * @property {string} evidenceType
 * @property {string|null} patientId
 * @property {string|null} practiceId
 * @property {string|null} encounterId
 * @property {string|null} noteId
 * @property {string|null} noteType
 * @property {string|null} specialty
 * @property {string|null} noteStatus
 * @property {string|null} dateOfService
 * @property {string|null} updatedAt
 * @property {string|null} sourceType
 * @property {string|null} originalTranscript
 * @property {string|null} generatedSummary
 * @property {boolean|null} originalDeleted
 * @property {boolean|null} summaryDeleted
 * @property {boolean|null} encounterSigned
 * @property {string|null} transcriptionSessionId
 */

function createEvidenceRecord(fields = {}) {
  return Object.freeze({
    evidenceId: fields.evidenceId == null ? null : String(fields.evidenceId),
    evidenceType:
      fields.evidenceType == null ? null : String(fields.evidenceType),
    patientId: fields.patientId == null ? null : String(fields.patientId),
    practiceId: fields.practiceId == null ? null : String(fields.practiceId),
    encounterId:
      fields.encounterId == null ? null : String(fields.encounterId),
    noteId: fields.noteId == null ? null : String(fields.noteId),
    noteType: fields.noteType == null ? null : String(fields.noteType),
    specialty: fields.specialty == null ? null : String(fields.specialty),
    noteStatus: fields.noteStatus == null ? null : String(fields.noteStatus),
    dateOfService:
      fields.dateOfService == null ? null : String(fields.dateOfService),
    updatedAt: fields.updatedAt == null ? null : String(fields.updatedAt),
    sourceType: fields.sourceType == null ? null : String(fields.sourceType),
    originalTranscript:
      fields.originalTranscript == null
        ? null
        : String(fields.originalTranscript),
    generatedSummary:
      fields.generatedSummary == null ? null : String(fields.generatedSummary),
    originalDeleted:
      fields.originalDeleted == null ? null : Boolean(fields.originalDeleted),
    summaryDeleted:
      fields.summaryDeleted == null ? null : Boolean(fields.summaryDeleted),
    encounterSigned:
      fields.encounterSigned == null ? null : Boolean(fields.encounterSigned),
    transcriptionSessionId:
      fields.transcriptionSessionId == null
        ? null
        : String(fields.transcriptionSessionId),
  });
}

/**
 * Build an EvidenceRecord from a progress-note reader SQL row.
 * Preserves original transcript and generated summary separately —
 * does not pick a canonical answer text.
 */
function evidenceFromProgressNoteRow(row, { patientId, practiceId } = {}) {
  const noteId = row?.note_id || row?.id || null;
  const sessionId = row?.transcription_session_id || null;

  const evidenceId = sessionId
    ? `clinical_note:${noteId}:transcription_session:${sessionId}`
    : `clinical_note:${noteId}`;

  const originalDeleted = Boolean(row?.is_original_deleted);
  const summaryDeleted = Boolean(row?.is_summary_deleted);

  return createEvidenceRecord({
    evidenceId,
    evidenceType: "progress_note",
    patientId: patientId || row?.patient_id || null,
    practiceId: practiceId || row?.practice_id || null,
    encounterId: row?.encounter_id || null,
    noteId,
    noteType: row?.note_type || null,
    specialty: row?.specialty || null,
    noteStatus: row?.status || null,
    dateOfService: row?.dos || row?.date_of_service || null,
    updatedAt: row?.updated_at || null,
    sourceType: row?.source || "clinical_note",
    // Preserve content channels separately; soft-deleted sections stay flagged
    originalTranscript: originalDeleted ? null : row?.raw_transcript || null,
    generatedSummary: summaryDeleted ? null : row?.summarized_text || null,
    originalDeleted,
    summaryDeleted,
    encounterSigned:
      row?.is_signed_notes == null ? null : Boolean(row.is_signed_notes),
    transcriptionSessionId: sessionId,
  });
}

module.exports = {
  createEvidenceRecord,
  evidenceFromProgressNoteRow,
};
