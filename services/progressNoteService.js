// =====================================================
// PROGRESS NOTE READER
// =====================================================
// Focused, practice-scoped progress-note retrieval.
// Reuses authorizationService via ClinicalContext.
// Does NOT substitute encounter_final_notes.
// Does NOT choose canonical answer text (summary vs original).

const {
  AuthorizationError,
  assertPatientInPractice,
} = require("./authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("./clinicalContextService");
const {
  evidenceFromProgressNoteRow,
} = require("../utils/evidenceRecord");

const DEFAULT_LIST_LIMIT = 10;
const MAX_LIST_LIMIT = 50;
/** Internal page size for complete enumeration — not a corpus cap. */
const COMPLETE_PAGE_SIZE = 100;

const ELIGIBLE_STATUSES = ["Final", "Signed"];

function clampLimit(limit, fallback = DEFAULT_LIST_LIMIT) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), MAX_LIST_LIMIT);
}

function clampPageSize(pageSize) {
  const n = Number(pageSize);
  if (!Number.isFinite(n) || n < 1) return COMPLETE_PAGE_SIZE;
  return Math.min(Math.floor(n), 500);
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
 * True when both content channels are unusable (deleted or blank).
 */
function isEmptyNoteContent(row) {
  const originalDeleted = Boolean(row?.is_original_deleted);
  const summaryDeleted = Boolean(row?.is_summary_deleted);
  const original =
    !originalDeleted && String(row?.raw_transcript || "").trim() !== "";
  const summary =
    !summaryDeleted && String(row?.summarized_text || "").trim() !== "";
  return !original && !summary;
}

/**
 * Build WHERE clause fragments for clinical-note eligibility.
 * Default note type remains progress_note (BM25 / legacy tools).
 * Pass noteTypes (string[]) or anyNoteType:true to include other categories
 * (e.g. imc_consult_note, consultation_note, soap).
 * Draft excluded by default. Sticky excluded. Optional signed-only / encounter / FIN.
 */
function buildProgressNoteFilters({
  includeDraft = false,
  signedOnly = false,
  statuses = null,
  noteTypes = null,
  anyNoteType = false,
  encounterId = null,
  fin = null,
} = {}) {
  const filters = [
    `(cn.source IS NULL OR cn.source <> 'sticky_note')`,
    `COALESCE(e.is_delete, false) = false`,
    `e.patient_id = ?`,
    `l.practice_id = ?`,
  ];

  if (anyNoteType) {
    // no note_type constraint — all non-sticky clinical notes
  } else if (Array.isArray(noteTypes) && noteTypes.length) {
    filters.push(`cn.note_type = ANY(?::text[])`);
  } else {
    filters.push(`cn.note_type = 'progress_note'`);
  }

  if (Array.isArray(statuses) && statuses.length) {
    filters.push(
      `cn.status = ANY(?::text[])`,
    );
  } else if (!includeDraft) {
    filters.push(`cn.status = ANY(?::text[])`);
  }

  if (signedOnly) {
    filters.push(`COALESCE(e.is_signed_notes, false) = true`);
  }

  if (encounterId) {
    filters.push(`cn.encounter_id = ?`);
  }

  if (fin != null && String(fin).trim() !== "") {
    filters.push(`LOWER(TRIM(COALESCE(e.fin, ''))) = LOWER(TRIM(?))`);
  }

  return filters;
}

/**
 * Focused progress-note SQL — does not load the full chart.
 */
function buildProgressNoteQuery({
  includeDraft = false,
  signedOnly = false,
  statuses = null,
  noteTypes = null,
  anyNoteType = false,
  encounterId = null,
  fin = null,
  limit = DEFAULT_LIST_LIMIT,
} = {}) {
  const filters = buildProgressNoteFilters({
    includeDraft,
    signedOnly,
    statuses,
    noteTypes,
    anyNoteType,
    encounterId,
    fin,
  });

  const sql = `
    SELECT
      cn.id              AS note_id,
      cn.encounter_id,
      cn.note_type,
      cn.specialty,
      cn.dos,
      cn.status,
      cn.source,
      cn.updated_at,
      cn.created_at,
      e.patient_id,
      e.fin              AS encounter_fin,
      e.mrn              AS encounter_mrn,
      e.date_of_service  AS encounter_dos,
      e.is_signed_notes,
      l.practice_id,
      ts.id              AS transcription_session_id,
      ts.raw_transcript,
      ts.summarized_text,
      COALESCE(ts.is_original_deleted, false) AS is_original_deleted,
      COALESCE(ts.is_summary_deleted, false)  AS is_summary_deleted,
      ts.ended_at        AS session_ended_at,
      ts.started_at      AS session_started_at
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
        ts.is_summary_deleted,
        ts.ended_at,
        ts.started_at
      FROM public.transcription_sessions ts
      WHERE ts.note_id = cn.id
      ORDER BY
        ts.ended_at DESC NULLS LAST,
        ts.started_at DESC NULLS LAST,
        ts.id DESC
      LIMIT 1
    ) ts ON true
    WHERE ${filters.join("\n      AND ")}
    ORDER BY
      cn.dos DESC NULLS LAST,
      cn.updated_at DESC,
      cn.id DESC
    LIMIT ?
  `;

  return sql;
}

function buildQueryParams(clinicalContext, options = {}) {
  const {
    includeDraft = false,
    signedOnly = false,
    statuses = null,
    noteTypes = null,
    anyNoteType = false,
    encounterId = null,
    fin = null,
    limit = DEFAULT_LIST_LIMIT,
  } = options;

  const params = [clinicalContext.patientId, clinicalContext.practiceId];

  if (!anyNoteType && Array.isArray(noteTypes) && noteTypes.length) {
    params.push(noteTypes);
  }

  if (Array.isArray(statuses) && statuses.length) {
    params.push(statuses);
  } else if (!includeDraft) {
    params.push(ELIGIBLE_STATUSES);
  }

  if (encounterId) {
    params.push(String(encounterId));
  }

  if (fin != null && String(fin).trim() !== "") {
    params.push(String(fin).trim());
  }

  params.push(clampLimit(limit, DEFAULT_LIST_LIMIT));
  return params;
}

function rowsToEvidence(rows, clinicalContext) {
  const evidence = [];
  for (const row of rows || []) {
    if (isEmptyNoteContent(row)) continue;
    evidence.push(
      evidenceFromProgressNoteRow(row, {
        patientId: clinicalContext.patientId,
        practiceId: clinicalContext.practiceId,
      }),
    );
  }
  return evidence;
}

/**
 * List recent eligible progress notes for an authorized ClinicalContext.
 * Returns EvidenceRecord[]. Empty array when none found.
 * Capped at MAX_LIST_LIMIT for chat/tool "recent notes" use cases.
 *
 * @param {object} pool
 * @param {import('./clinicalContextService').ClinicalContext} clinicalContext
 * @param {{ limit?: number, includeDraft?: boolean, signedOnly?: boolean, statuses?: string[] }} [options]
 */
async function listProgressNotes(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);

  // Reuse existing authz helper — fail closed for cross-practice/patient
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const sql = buildProgressNoteQuery(options);
  const params = buildQueryParams(clinicalContext, options);

  const [rows] = await pool.execute(sql, params);
  return rowsToEvidence(rows, clinicalContext);
}

/**
 * One page of eligible progress notes with keyset cursor.
 * pageSize is an I/O batch size only — not a completeness ceiling.
 *
 * Cursor fields mirror ORDER BY: dos DESC NULLS LAST, updated_at DESC, id DESC.
 */
async function listEligibleProgressNotesPage(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const pageSize = clampPageSize(options.pageSize || COMPLETE_PAGE_SIZE);
  const includeDraft = Boolean(options.includeDraft);
  const signedOnly = Boolean(options.signedOnly);
  const statuses = options.statuses || null;
  const cursor = options.cursor || null;

  const filters = buildProgressNoteFilters({
    includeDraft,
    signedOnly,
    statuses,
  });

  const params = [clinicalContext.patientId, clinicalContext.practiceId];
  if (Array.isArray(statuses) && statuses.length) {
    params.push(statuses);
  } else if (!includeDraft) {
    params.push(ELIGIBLE_STATUSES);
  }

  if (cursor?.noteId) {
    // Stable keyset: next page is strictly after the cursor in DESC order.
    filters.push(`(
      COALESCE(cn.dos, DATE '0001-01-01'),
      COALESCE(cn.updated_at, TIMESTAMPTZ '1970-01-01'),
      cn.id
    ) < (
      COALESCE(?::date, DATE '0001-01-01'),
      COALESCE(?::timestamptz, TIMESTAMPTZ '1970-01-01'),
      ?::uuid
    )`);
    params.push(cursor.dos || null, cursor.updatedAt || null, cursor.noteId);
  }

  params.push(pageSize);

  const sql = `
    SELECT
      cn.id              AS note_id,
      cn.encounter_id,
      cn.note_type,
      cn.specialty,
      cn.dos,
      cn.status,
      cn.source,
      cn.updated_at,
      cn.created_at,
      e.patient_id,
      e.date_of_service  AS encounter_dos,
      e.is_signed_notes,
      l.practice_id,
      ts.id              AS transcription_session_id,
      ts.raw_transcript,
      ts.summarized_text,
      COALESCE(ts.is_original_deleted, false) AS is_original_deleted,
      COALESCE(ts.is_summary_deleted, false)  AS is_summary_deleted,
      ts.ended_at        AS session_ended_at,
      ts.started_at      AS session_started_at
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
        ts.is_summary_deleted,
        ts.ended_at,
        ts.started_at
      FROM public.transcription_sessions ts
      WHERE ts.note_id = cn.id
      ORDER BY
        ts.ended_at DESC NULLS LAST,
        ts.started_at DESC NULLS LAST,
        ts.id DESC
      LIMIT 1
    ) ts ON true
    WHERE ${filters.join("\n      AND ")}
    ORDER BY
      COALESCE(cn.dos, DATE '0001-01-01') DESC,
      COALESCE(cn.updated_at, TIMESTAMPTZ '1970-01-01') DESC,
      cn.id DESC
    LIMIT ?
  `;

  const [rows] = await pool.execute(sql, params);
  const rawRows = rows || [];
  const notes = rowsToEvidence(rawRows, clinicalContext);

  let nextCursor = null;
  if (rawRows.length === pageSize) {
    const last = rawRows[rawRows.length - 1];
    nextCursor = {
      noteId: String(last.note_id),
      dos: last.dos || null,
      updatedAt: last.updated_at || null,
    };
  }

  return {
    notes,
    rawCount: rawRows.length,
    pageSize,
    nextCursor,
    exhausted: nextCursor == null,
  };
}

/**
 * Enumerate EVERY eligible progress note for BM25 indexing/assessment.
 * Uses keyset pagination so completeness is not capped at MAX_LIST_LIMIT.
 * Deduplicates by note id across pages.
 */
async function listAllEligibleProgressNotes(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const pageSize = clampPageSize(options.pageSize || COMPLETE_PAGE_SIZE);
  const maxPages = Math.max(1, Number(options.maxPages) || 10000);
  const seen = new Set();
  const all = [];
  let cursor = null;
  let pages = 0;
  let exhausted = false;

  while (pages < maxPages) {
    pages += 1;
    const page = await listEligibleProgressNotesPage(pool, clinicalContext, {
      ...options,
      pageSize,
      cursor,
    });
    for (const note of page.notes) {
      const id = String(note.noteId || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      all.push(note);
    }
    if (!page.nextCursor) {
      exhausted = true;
      break;
    }
    cursor = page.nextCursor;
  }

  if (!exhausted) {
    const err = new Error("BM25_ELIGIBLE_NOTE_ENUMERATION_INCOMPLETE");
    err.code = "BM25_ELIGIBLE_NOTE_ENUMERATION_INCOMPLETE";
    err.pages = pages;
    err.noteCount = all.length;
    throw err;
  }

  return {
    notes: all,
    pageCount: pages,
    exhausted: true,
  };
}

/**
 * Latest eligible progress note, or null when none.
 */
async function getLatestProgressNote(pool, clinicalContext, options = {}) {
  const list = await listProgressNotes(pool, clinicalContext, {
    ...options,
    limit: 1,
  });
  return list[0] || null;
}

/**
 * List clinical notes with optional note-type / encounter / FIN filters.
 * Reuses the same authorized SQL path as progress-note tools.
 */
async function listClinicalNotes(pool, clinicalContext, options = {}) {
  return listProgressNotes(pool, clinicalContext, options);
}

async function getLatestClinicalNote(pool, clinicalContext, options = {}) {
  const list = await listClinicalNotes(pool, clinicalContext, {
    ...options,
    limit: 1,
  });
  return list[0] || null;
}

module.exports = {
  ELIGIBLE_STATUSES,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  COMPLETE_PAGE_SIZE,
  clampLimit,
  clampPageSize,
  isEmptyNoteContent,
  buildProgressNoteFilters,
  buildProgressNoteQuery,
  buildQueryParams,
  listProgressNotes,
  listClinicalNotes,
  listEligibleProgressNotesPage,
  listAllEligibleProgressNotes,
  getLatestProgressNote,
  getLatestClinicalNote,
};
