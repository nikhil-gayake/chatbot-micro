// =====================================================
// Patient-scoped clinical BM25 search (Slice 02 baseline)
// =====================================================
// Live-indexes authorized progress-note evidence, then ranks with
// true Okapi BM25. Durable table backfill can replace the live path later.

const {
  AuthorizationError,
  assertPatientInPractice,
} = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const {
  listAllEligibleProgressNotes,
} = require("../progressNoteService");
const {
  termFrequencies,
  scoreOkapiBm25,
} = require("./clinicalBm25Scorer");
const {
  tokenizeForSearch,
  clinicalQueryTerms,
  tokenStreamHasTerm,
} = require("./clinicalSearchText");
const { passagesFromEvidence } = require("./clinicalPassageExtractor");
const { noteReject, noteRetrieval } = require("../evidenceDiagnostics");
const { annotatePassageMentionContext } = require("../clinicalMentionContext");

const DEFAULT_TOP_K = 8;
const MAX_TOP_K = 20;

function isClinicalBm25Enabled() {
  return String(process.env.CLINICAL_BM25_ENABLED || "true").toLowerCase() !== "false";
}

function getTopK(topK) {
  const n = Number(topK);
  if (Number.isFinite(n) && n >= 1) return Math.min(Math.floor(n), MAX_TOP_K);
  return DEFAULT_TOP_K;
}

function requireReadablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function buildCorpusStats(passages) {
  const termDocFreq = new Map();
  let totalTokens = 0;
  for (const p of passages) {
    const tokens = p.tokens || tokenizeForSearch(p.searchableText);
    totalTokens += tokens.length;
    const seen = new Set(tokens);
    for (const t of seen) {
      termDocFreq.set(t, (termDocFreq.get(t) || 0) + 1);
    }
  }
  const docCount = Math.max(1, passages.length);
  return {
    docCount,
    avgDocLength: passages.length ? totalTokens / passages.length : 1,
    termDocFreq,
  };
}

/**
 * Rank in-memory passages with Okapi BM25 (unit-testable).
 */
function scorePassage(queryTokens, passage, corpus) {
  const tokens = passage.tokens || tokenizeForSearch(passage.searchableText);
  const tf = passage.termFreq
    ? new Map(Object.entries(passage.termFreq))
    : termFrequencies(tokens);
  const score = scoreOkapiBm25({
    queryTokens,
    docTermFreq: tf,
    docLength: tokens.length || passage.tokenCount || 1,
    avgDocLength: corpus.avgDocLength,
    docCount: corpus.docCount,
    termDocFreq: corpus.termDocFreq,
    fieldWeight: passage.fieldWeight || 1,
    docTokens: tokens,
  });
  return { score, tokens };
}

function passageEvidenceId(passage) {
  if (passage?.evidenceId) return passage.evidenceId;
  if (!passage?.noteId) return null;
  const source = passage.sourceType || "passage";
  const index = Number.isInteger(passage.passageIndex) ? passage.passageIndex : 0;
  return `clinical_note:${passage.noteId}:${source}:${index}`;
}

function toRankedPassage(passage, score, matchType) {
  return {
    id: passage.id || null,
    score,
    passageText: passage.passageText,
    heading: passage.heading || null,
    sourceType: passage.sourceType,
    sourceRecordId: passage.sourceRecordId,
    noteId: passage.noteId || null,
    encounterId: passage.encounterId || null,
    passageIndex: Number.isInteger(passage.passageIndex) ? passage.passageIndex : null,
    evidenceId: passageEvidenceId(passage),
    noteStatus: passage.noteStatus || null,
    dateOfService: passage.dateOfService || null,
    patientId: passage.patientId || null,
    practiceId: passage.practiceId || null,
    contentHash: passage.contentHash || null,
    algorithm: "okapi_bm25",
    matchType,
    retrievalSource: passage.retrievalSource || null,
  };
}

function passageKey(passage) {
  return [
    passage.sourceType || "",
    passage.sourceRecordId || "",
    passage.noteId || "",
    passage.contentHash || passage.passageText || "",
  ].join(":");
}

/**
 * When BM25 top-K is dominated by generic query words and contains none of the
 * clinical lexicon terms from the query, reserve trailing slots for the
 * highest-scoring passages that do carry those expanded terms. Okapi scores
 * themselves are unchanged; only the returned window is adjusted.
 */
function applyClinicalTermSupplement(queryTokens, passages, scored, limit, corpus) {
  const clinicalTerms = clinicalQueryTerms(queryTokens);
  if (!clinicalTerms.length || !scored.length) return scored.slice(0, limit);

  const kept = scored.slice(0, limit);
  const hasClinical = (item) => clinicalTerms.some((term) => {
    const tokens = item.tokens || tokenizeForSearch(item.passageText || "");
    return tokenStreamHasTerm(tokens, term);
  });
  if (kept.some(hasClinical)) return kept;

  const keptKeys = new Set(kept.map(passageKey));
  const supplements = [];
  for (const passage of passages) {
    const { score, tokens } = scorePassage(queryTokens, passage, corpus);
    if (score <= 0) continue;
    if (!clinicalTerms.some((term) => tokenStreamHasTerm(tokens, term))) continue;
    const item = toRankedPassage(passage, score, "clinical_term_supplement");
    item.tokens = tokens;
    if (keptKeys.has(passageKey(item))) continue;
    supplements.push(item);
  }
  supplements.sort((a, b) => b.score - a.score);
  if (!supplements.length) return kept;

  const reserve = Math.min(supplements.length, Math.max(1, Math.ceil(limit / 2)));
  const head = kept.slice(0, Math.max(0, limit - reserve));
  const chosen = supplements.slice(0, limit - head.length);
  noteReject("clinical_term_supplement", chosen.length);
  // Clinical-term evidence leads only when pure BM25 coverage was empty for
  // those terms. Relative BM25 order inside each group is preserved.
  return [...chosen, ...head].slice(0, limit);
}

function rankPassages(query, passages, { topK = DEFAULT_TOP_K } = {}) {
  const queryTokens = tokenizeForSearch(query);
  if (!queryTokens.length || !Array.isArray(passages) || !passages.length) {
    return [];
  }

  const corpus = buildCorpusStats(passages);
  const scored = [];

  for (const p of passages) {
    const { score, tokens } = scorePassage(queryTokens, p, corpus);
    if (score <= 0) {
      noteReject("zero_score");
      continue;
    }
    const item = toRankedPassage(p, score, "bm25");
    item.tokens = tokens;
    scored.push(item);
  }

  scored.sort((a, b) => b.score - a.score);
  const limit = getTopK(topK);
  if (scored.length > limit) noteReject("top_k", scored.length - limit);
  const kept = applyClinicalTermSupplement(queryTokens, passages, scored, limit, corpus);
  return kept.map((item) => {
    const { tokens, ...rest } = item;
    return rest;
  });
}

/**
 * Build live passages from ALL eligible progress notes (complete enumeration).
 * noteLimit is ignored as a corpus cap — older eligible notes must remain searchable.
 */
async function loadLivePassages(pool, clinicalContext, options = {}) {
  const enumerated = await listAllEligibleProgressNotes(pool, clinicalContext, {
    signedOnly: Boolean(options.signedOnly),
    pageSize: options.pageSize,
  });
  const notes = enumerated.notes;

  const passages = [];
  for (const evidence of notes) {
    const built = passagesFromEvidence(evidence, {
      patientId: clinicalContext.patientId,
      practiceId: clinicalContext.practiceId,
    });
    for (const p of built) {
      // Defense: never index another patient's evidence
      if (!passageMatchesScope(p, clinicalContext)) continue;
      passages.push(p);
    }
  }
  return { notes, passages, pageCount: enumerated.pageCount };
}

/**
 * Patient/practice-scoped keyword search over clinical note passages.
 *
 * @param {object} pool
 * @param {import('../clinicalContextService').ClinicalContext} clinicalContext
 * @param {string} query
 * @param {{ topK?: number, noteLimit?: number, signedOnly?: boolean }} [options]
 */
async function searchLexical(pool, clinicalContext, query, options = {}) {
  requireReadablePatientContext(clinicalContext);

  if (!isClinicalBm25Enabled()) {
    return finishLexical({
      found: false,
      results: [],
      reason: "disabled",
      algorithm: "okapi_bm25",
    });
  }

  const q = String(query || "").trim();
  if (q.length < 2) {
    return finishLexical({
      found: false,
      results: [],
      reason: "empty_query",
      algorithm: "okapi_bm25",
    });
  }

  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  // Prefer durable index when present; fall back to live note extraction.
  let passages = [];
  let scannedNotes = 0;
  let source = "live";
  let timing = { durableMetaMs: null, durableTextMs: null, scoreMs: null };

  try {
    const metaStarted = Date.now();
    // Phase 1: score using searchable_text only (full patient corpus, no truncation).
    const [rows] = await pool.execute(
      `
        SELECT
          p.id,
          p.patient_id,
          p.practice_id,
          p.encounter_id,
          p.note_id,
          p.note_status,
          p.source_type,
          p.source_record_id,
          p.heading,
          p.passage_index,
          p.searchable_text,
          p.token_count,
          p.content_hash,
          p.field_weight,
          e.date_of_service
        FROM clinical_bm25_passages p
        LEFT JOIN public.encounters e
          ON e.id = p.encounter_id
        WHERE p.patient_id = ?
          AND p.practice_id = ?
        ORDER BY p.note_id NULLS LAST, p.passage_index ASC, p.id ASC
      `,
      [clinicalContext.patientId, clinicalContext.practiceId],
    );
    timing.durableMetaMs = Date.now() - metaStarted;
    if (rows?.length) {
      source = "durable";
      passages = rows.map((r) => ({
        id: r.id,
        patientId: r.patient_id,
        practiceId: r.practice_id,
        encounterId: r.encounter_id,
        noteId: r.note_id,
        noteStatus: r.note_status,
        sourceType: r.source_type,
        sourceRecordId: r.source_record_id,
        heading: r.heading,
        passageIndex: Number(r.passage_index),
        passageText: null,
        searchableText: r.searchable_text,
        tokens: tokenizeForSearch(r.searchable_text || ""),
        tokenCount: r.token_count,
        contentHash: r.content_hash,
        fieldWeight: Number(r.field_weight) || 1,
        dateOfService: r.date_of_service || null,
        retrievalSource: "bm25_durable",
      }));
    }
  } catch {
    // Table may not exist yet — live path below.
  }

  if (!passages.length) {
    const live = await loadLivePassages(pool, clinicalContext, options);
    passages = live.passages.map((p) => ({
      ...p,
      retrievalSource: "bm25_live",
    }));
    scannedNotes = live.notes.length;
    source = "live";
  }

  if (!passages.length) {
    return finishLexical({
      found: false,
      results: [],
      scannedNotes,
      passageCount: 0,
      reason: scannedNotes === 0 ? "no_eligible_notes" : "no_passages",
      algorithm: "okapi_bm25",
      source,
      timing,
      message:
        scannedNotes === 0
          ? "No eligible progress notes were retrieved for keyword search."
          : "No searchable passages were extracted from the retrieved notes.",
    });
  }

  const scoreStarted = Date.now();
  let ranked = rankPassages(q, passages, { topK: options.topK });
  timing.scoreMs = Date.now() - scoreStarted;

  // Phase 2 (durable): load original passage_text only for accepted top-K rows.
  if (source === "durable" && ranked.length) {
    const textStarted = Date.now();
    const rankedIds = ranked.map((item) => item.id).filter((id) => id != null);
    if (rankedIds.length) {
      const [textRows] = await pool.execute(
        `
          SELECT id, passage_text
            FROM clinical_bm25_passages
           WHERE patient_id = ?
             AND practice_id = ?
             AND id = ANY(?::bigint[])
        `,
        [clinicalContext.patientId, clinicalContext.practiceId, rankedIds],
      );
      const textById = new Map(
        (textRows || []).map((row) => [String(row.id), row.passage_text]),
      );
      ranked = ranked.map((item) => ({
        ...item,
        passageText: textById.get(String(item.id)) || "",
      }));
    }
    timing.durableTextMs = Date.now() - textStarted;
  }

  const results = ranked.map((item) => {
    const { id, ...rest } = item;
    return annotatePassageMentionContext({
      ...rest,
      retrievalSource: rest.retrievalSource || (source === "durable" ? "bm25_durable" : "bm25_live"),
    }, q);
  });

  return finishLexical({
    found: results.length > 0,
    results,
    scannedNotes,
    passageCount: passages.length,
    algorithm: "okapi_bm25",
    source,
    timing,
    evidenceInterpretation:
      "mentionContext labels how the query term appears in the original passage text. " +
      "They are interpretation hints, not structured diagnoses. " +
      "searchExpansion tokens are not clinical evidence. " +
      "evidenceId is passage-level (note + sourceType + passageIndex).",
    message:
      results.length === 0
        ? "No keyword matches were found in the retrieved clinical passages."
        : undefined,
  });
}

function passageMatchesScope(passage, clinicalContext) {
  if (
    passage?.patientId &&
    String(passage.patientId) !== String(clinicalContext.patientId)
  ) {
    noteReject("other_patient");
    return false;
  }
  if (
    passage?.practiceId &&
    String(passage.practiceId) !== String(clinicalContext.practiceId)
  ) {
    noteReject("other_practice");
    return false;
  }
  return true;
}

function finishLexical(payload) {
  const method = payload.source === "durable"
    ? "bm25_durable"
    : payload.source === "live"
      ? "bm25_live"
      : `bm25_${payload.reason || "unavailable"}`;
  noteRetrieval({
    method,
    candidates: payload.passageCount ?? null,
    accepted: Array.isArray(payload.results) ? payload.results.length : 0,
  });
  return payload;
}

module.exports = {
  DEFAULT_TOP_K,
  MAX_TOP_K,
  isClinicalBm25Enabled,
  getTopK,
  buildCorpusStats,
  rankPassages,
  loadLivePassages,
  searchLexical,
  passageMatchesScope,
};
