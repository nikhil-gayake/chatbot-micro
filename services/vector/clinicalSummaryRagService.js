const { createHash } = require("node:crypto");
const {
  AuthorizationError,
  assertPatientInPractice,
  hasRequestAuthorization,
  issueRequestAuthorization,
  isUuid,
} = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");
const { normalizeClinicalHtml, splitIntoPassages } = require("../bm25/clinicalPassageExtractor");
const { rankPassages } = require("../bm25/clinicalBm25SearchService");
const { MAX_SOURCE_CHARS, replaceClinicalSource } = require("./clinicalVectorIndexer");
const { MODEL } = require("./clinicalEmbeddingService");
const { searchSemanticCandidates } = require("./clinicalVectorSearchService");
const { noteReject } = require("../evidenceDiagnostics");

const ELIGIBLE_STATUSES = ["Final", "Signed"];

async function checkContext(pool, context, requestAuthz) {
  if (!context?.actorId) throw new AuthorizationError(401, "Unauthorized");
  if (!hasAuthorizedPatientScope(context)) throw new AuthorizationError(403, "Access denied");
  if (hasRequestAuthorization(requestAuthz, context)) return requestAuthz;
  await assertPatientInPractice(pool, context.patientId, context.practiceId);
  return issueRequestAuthorization(context);
}

function sourceFromRow(row, context) {
  if (!row) {
    noteReject("missing_row");
    return null;
  }
  if (row.is_summary_deleted) {
    noteReject("deleted_summary");
    return null;
  }
  if (!ELIGIBLE_STATUSES.includes(row.note_status)) {
    noteReject("ineligible_status");
    return null;
  }
  const text = normalizeClinicalHtml(row.summarized_text);
  if (!text) {
    noteReject("empty_summary");
    return null;
  }
  const version = createHash("sha256")
    .update(`${row.note_status}\0${row.note_type || ""}\0${text}`)
    .digest("hex");
  return {
    type: "transcription_summary",
    recordId: String(row.transcription_id),
    noteId: String(row.note_id),
    patientId: context.patientId,
    practiceId: context.practiceId,
    encounterId: String(row.encounter_id),
    dateOfService: row.date_of_service || null,
    updatedAt: row.note_updated_at || row.summary_updated_at || null,
    noteStatus: row.note_status,
    noteType: row.note_type || null,
    version,
    text,
  };
}

const SUMMARY_FROM = `FROM public.transcription_sessions ts
  JOIN public.clinical_notes cn ON cn.id = ts.note_id
  JOIN public.encounters e ON e.id = cn.encounter_id
  JOIN public.locations l ON l.id = e.location_id`;
const SUMMARY_SCOPE = `e.patient_id = ? AND l.practice_id = ?
  AND COALESCE(e.is_delete, false) = false
  AND (cn.source IS NULL OR cn.source <> 'sticky_note')`;
const SUMMARY_COLUMNS = `ts.id AS transcription_id, cn.id AS note_id,
  cn.encounter_id, e.date_of_service, cn.note_type,
  cn.status AS note_status, cn.updated_at AS note_updated_at,
  ts.ended_at AS summary_updated_at, ts.summarized_text,
  COALESCE(ts.is_summary_deleted, false) AS is_summary_deleted`;

async function loadCurrentSummariesByIds(pool, context, transcriptionIds, requestAuthz) {
  const authz = await checkContext(pool, context, requestAuthz);
  const ids = [...new Set(
    (transcriptionIds || [])
      .map((id) => String(id || "").trim())
      .filter((id) => isUuid(id)),
  )];
  const sources = new Map();
  if (!ids.length) return sources;
  const [rows] = await pool.execute(
    `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_FROM}
     WHERE ${SUMMARY_SCOPE} AND ts.id = ANY(?::uuid[])`,
    [context.patientId, context.practiceId, ids],
  );
  const found = new Set();
  for (const row of rows || []) {
    const id = String(row.transcription_id);
    found.add(id);
    sources.set(id, sourceFromRow(row, context));
  }
  for (const id of ids) {
    if (!found.has(id)) sources.set(id, null);
  }
  return { sources, requestAuthz: authz };
}

async function loadCurrentSummary(pool, context, transcriptionId) {
  const { sources } = await loadCurrentSummariesByIds(
    pool, context, [transcriptionId],
  );
  return sources.get(String(transcriptionId || "").trim()) || null;
}

async function indexPatientSummaryBatch(pool, context, options = {}) {
  await checkContext(pool, context);
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit)) || 20, 1), 50);
  const [rows] = await pool.execute(
    `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_FROM}
     WHERE ${SUMMARY_SCOPE} AND ts.id > ?::uuid
     ORDER BY ts.id LIMIT ?`,
    [context.patientId, context.practiceId,
      options.afterId || "00000000-0000-0000-0000-000000000000", limit],
  );
  let indexed = 0;
  let unchanged = 0;
  let oversized = 0;
  for (const row of rows || []) {
    const source = sourceFromRow(row, context);
    if (!source) continue;
    if (source.text.length > MAX_SOURCE_CHARS) {
      await pool.execute(
        `UPDATE clinical_vector_passages SET deleted_at = NOW()
          WHERE practice_id = ? AND patient_id = ? AND source_type = ?
            AND source_record_id = ? AND deleted_at IS NULL`,
        [context.practiceId, context.patientId, source.type, source.recordId],
      );
      oversized += 1;
      continue;
    }
    const [existing] = await pool.execute(
      `SELECT 1 FROM clinical_vector_passages
        WHERE practice_id = ? AND patient_id = ? AND source_type = ?
          AND source_record_id = ? AND source_version = ?
          AND embedding_model = ?
          AND deleted_at IS NULL LIMIT 1`,
      [context.practiceId, context.patientId, source.type,
        source.recordId, source.version, MODEL],
    );
    if (existing?.length) {
      unchanged += 1;
      continue;
    }
    await replaceClinicalSource(pool, context, source, {
      embedDocument: options.embedDocument,
    });
    indexed += 1;
  }
  return {
    indexed,
    unchanged,
    oversized,
    scanned: rows?.length || 0,
    nextAfterId: rows?.length ? rows[rows.length - 1].transcription_id : null,
  };
}

async function tombstoneUnavailableSummaries(pool, context) {
  await checkContext(pool, context);
  const [result] = await pool.execute(
    `UPDATE clinical_vector_passages p SET deleted_at = NOW()
      WHERE p.practice_id = ? AND p.patient_id = ?
        AND p.source_type = 'transcription_summary' AND p.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 ${SUMMARY_FROM}
          WHERE ts.id = p.source_record_id AND ${SUMMARY_SCOPE}
            AND cn.status IN ('Final', 'Signed')
            AND COALESCE(ts.is_summary_deleted, false) = false
            AND NULLIF(BTRIM(ts.summarized_text), '') IS NOT NULL
        )`,
    [context.practiceId, context.patientId, context.patientId, context.practiceId],
  );
  return result?.affectedRows || 0;
}

async function searchCurrentSummaryLexical(pool, context, question, options = {}) {
  await checkContext(pool, context, options.requestAuthz);
  const noteLimit = Math.min(Math.max(Number(options.noteLimit) || 20, 1), 50);
  const [rows] = await pool.execute(
    `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_FROM}
      WHERE ${SUMMARY_SCOPE} AND cn.status IN ('Final', 'Signed')
        AND COALESCE(ts.is_summary_deleted, false) = false
      ORDER BY cn.updated_at DESC NULLS LAST, ts.id DESC LIMIT ?`,
    [context.patientId, context.practiceId, noteLimit],
  );
  const passages = [];
  const sources = new Map();
  for (const row of rows || []) {
    const source = sourceFromRow(row, context);
    if (row?.transcription_id) sources.set(String(row.transcription_id), source);
    if (!source) continue;
    for (const section of splitIntoPassages(source.text, {
      passageChars: 1200, overlapChars: 150,
    })) {
      passages.push({
        passageText: section.passageText,
        searchableText: section.searchableText,
        heading: section.heading,
        contentHash: section.contentHash,
        sourceType: source.type,
        sourceRecordId: source.recordId,
        noteId: source.noteId,
        encounterId: source.encounterId,
        noteStatus: source.noteStatus,
        dateOfService: source.dateOfService,
        patientId: context.patientId,
        practiceId: context.practiceId,
      });
    }
  }
  const results = rankPassages(question, passages, { topK: options.topK });
  return { found: results.length > 0, results, sources };
}

function evidenceFromSemanticCandidates(candidates, sources) {
  const evidence = [];
  for (const hit of candidates || []) {
    if (hit.source_type !== "transcription_summary") {
      noteReject("wrong_source_type");
      continue;
    }
    const source = sources.get(String(hit.source_record_id || "").trim());
    if (!source) {
      noteReject("missing_source");
      continue;
    }
    if (source.version !== hit.source_version) {
      noteReject("version_mismatch");
      continue;
    }
    const section = splitIntoPassages(source.text, { passageChars: 1200, overlapChars: 150 })[hit.passage_index];
    const passage = section?.passageText;
    if (!passage) {
      noteReject("missing_passage");
      continue;
    }
    const hash = createHash("sha256").update(passage).digest("hex");
    if (hash !== hit.content_hash) {
      noteReject("content_hash_mismatch");
      continue;
    }
    evidence.push({
      patientId: source.patientId || null,
      practiceId: source.practiceId || null,
      noteId: source.noteId,
      encounterId: source.encounterId,
      dateOfService: source.dateOfService,
      transcriptionId: source.recordId,
      evidenceId: source.noteId ? `clinical_note:${source.noteId}` : null,
      passageIndex: hit.passage_index,
      sectionHeading: section.heading || null,
      sourceVersion: source.version,
      sourceUpdatedAt: source.updatedAt,
      noteStatus: source.noteStatus,
      noteType: source.noteType,
      contentHash: hash,
      passage,
      distance: Number(hit.distance),
      retrievalSource: "semantic",
    });
  }
  return evidence;
}

async function searchCurrentSummaries(pool, context, question, options = {}) {
  const authz = await checkContext(pool, context, options.requestAuthz);
  const candidates = await searchSemanticCandidates(pool, context, question, {
    ...options,
    requestAuthz: authz,
  });
  const ids = (candidates || [])
    .filter((hit) => hit.source_type === "transcription_summary" && hit.source_record_id)
    .map((hit) => hit.source_record_id);
  const { sources } = await loadCurrentSummariesByIds(pool, context, ids, authz);
  return evidenceFromSemanticCandidates(candidates, sources);
}

async function summariesStillCurrent(pool, context, references) {
  const refs = references || [];
  if (!refs.length) return true;
  for (const ref of refs) {
    if (!ref?.transcriptionId || !ref?.sourceVersion ||
        !Number.isInteger(ref.passageIndex) || !ref.passage) return false;
  }
  const { sources } = await loadCurrentSummariesByIds(
    pool,
    context,
    refs.map((ref) => ref.transcriptionId),
  );
  for (const ref of refs) {
    const source = sources.get(String(ref.transcriptionId).trim());
    if (!source || source.version !== ref.sourceVersion) return false;
    const current = splitIntoPassages(source.text, {
      passageChars: 1200, overlapChars: 150,
    })[ref.passageIndex];
    if (current?.passageText !== ref.passage) return false;
  }
  return true;
}

module.exports = {
  sourceFromRow,
  checkContext,
  loadCurrentSummary,
  loadCurrentSummariesByIds,
  evidenceFromSemanticCandidates,
  indexPatientSummaryBatch,
  tombstoneUnavailableSummaries,
  searchCurrentSummaryLexical,
  searchCurrentSummaries,
  summariesStillCurrent,
};
