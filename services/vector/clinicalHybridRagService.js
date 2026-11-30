const { createHash } = require("node:crypto");
const { splitIntoPassages } = require("../bm25/clinicalPassageExtractor");
const { searchSemanticCandidates } = require("./clinicalVectorSearchService");
const {
  checkContext,
  loadCurrentSummary,
  loadCurrentSummariesByIds,
  evidenceFromSemanticCandidates,
  searchCurrentSummaries,
  searchCurrentSummaryLexical,
} = require("./clinicalSummaryRagService");

const { noteReject } = require("../evidenceDiagnostics");

const RRF_CONSTANT = 60;

function lexicalEvidence(hit, source) {
  if (hit?.sourceType !== "transcription_summary" || !hit.sourceRecordId) {
    noteReject("wrong_source_type");
    return null;
  }
  if (!source) {
    noteReject("missing_source");
    return null;
  }
  const passages = splitIntoPassages(source.text, { passageChars: 1200, overlapChars: 150 });
  const passageIndex = passages.findIndex((passage) => {
    const hash = createHash("sha256").update(passage.passageText).digest("hex");
    return hash === hit.contentHash;
  });
  if (passageIndex < 0) {
    noteReject("content_hash_mismatch");
    return null;
  }
  const passageText = passages[passageIndex].passageText;
  return {
    patientId: source.patientId || null,
    practiceId: source.practiceId || null,
    noteId: source.noteId,
    encounterId: source.encounterId,
    dateOfService: source.dateOfService,
    transcriptionId: source.recordId,
    evidenceId: source.noteId ? `clinical_note:${source.noteId}` : null,
    sourceVersion: source.version,
    sourceUpdatedAt: source.updatedAt,
    noteStatus: source.noteStatus,
    noteType: source.noteType,
    passageIndex,
    sectionHeading: passages[passageIndex].heading || null,
    contentHash: hit.contentHash || createHash("sha256").update(passageText).digest("hex"),
    passage: passageText,
    distance: null,
    retrievalSource: "bm25",
  };
}

function mergeHybridEvidence(semanticEvidence, lexicalEvidenceItems) {
  const merged = new Map();
  function add(evidence, method, rank) {
    const key = `${evidence.transcriptionId}:${evidence.passageIndex}`;
    const existing = merged.get(key);
    if (existing) {
      existing.rankScore += 1 / (RRF_CONSTANT + rank);
      if (!existing.retrievalMethods.includes(method)) existing.retrievalMethods.push(method);
      for (const [field, value] of Object.entries(evidence)) {
        if (existing[field] == null && value != null) existing[field] = value;
      }
    } else {
      merged.set(key, {
        ...evidence,
        rankScore: 1 / (RRF_CONSTANT + rank),
        retrievalMethods: [method],
      });
    }
  }

  semanticEvidence.forEach((item, index) => add(item, "semantic", index + 1));
  lexicalEvidenceItems.forEach((item, index) => add(item, "bm25", index + 1));
  return [...merged.values()].sort((a, b) => b.rankScore - a.rankScore);
}

function attachAuthorizedScope(evidence, context) {
  if (!evidence || !context) return evidence;
  if (evidence.patientId && String(evidence.patientId) !== String(context.patientId)) {
    noteReject("other_patient");
    return null;
  }
  if (evidence.practiceId && String(evidence.practiceId) !== String(context.practiceId)) {
    noteReject("other_practice");
    return null;
  }
  return {
    ...evidence,
    patientId: evidence.patientId || context.patientId || null,
    practiceId: evidence.practiceId || context.practiceId || null,
    evidenceId: evidence.evidenceId
      || (evidence.noteId ? `clinical_note:${evidence.noteId}` : null),
    contentHash: evidence.contentHash
      || (evidence.passage
        ? createHash("sha256").update(evidence.passage).digest("hex")
        : null),
    retrievalSource: evidence.retrievalSource
      || (Array.isArray(evidence.retrievalMethods) && evidence.retrievalMethods.length
        ? evidence.retrievalMethods.join("+")
        : null),
  };
}

function scopeHybridEvidence(items, context) {
  const out = [];
  for (const item of items || []) {
    const scoped = attachAuthorizedScope(item, context);
    if (scoped) out.push(scoped);
  }
  return out;
}

async function searchHybridCurrentSummaries(pool, context, question, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 15, 1), 30);
  const semanticSearch = options.semanticSearch || searchCurrentSummaries;
  const lexicalSearch = options.lexicalSearch || searchCurrentSummaryLexical;
  const loadSource = options.loadSource || loadCurrentSummary;
  const injected = Boolean(
    options.semanticSearch || options.lexicalSearch || options.loadSource,
  );

  if (injected) {
    const [semanticResult, lexicalResult] = await Promise.allSettled([
      semanticSearch(pool, context, question, { limit }),
      lexicalSearch(pool, context, question, { topK: limit }),
    ]);
    if (semanticResult.status === "rejected" && lexicalResult.status === "rejected") {
      throw new Error("Clinical retrieval is unavailable");
    }
    const lexicalItems = [];
    if (lexicalResult.status === "fulfilled") {
      const sourceCache = new Map();
      for (const hit of lexicalResult.value?.results || []) {
        if (hit.sourceType !== "transcription_summary" || !hit.sourceRecordId) continue;
        const id = String(hit.sourceRecordId);
        if (!sourceCache.has(id)) sourceCache.set(id, await loadSource(pool, context, id));
        const item = lexicalEvidence(hit, sourceCache.get(id));
        if (item) lexicalItems.push(item);
      }
    }
    return scopeHybridEvidence(
      mergeHybridEvidence(
        semanticResult.status === "fulfilled" ? semanticResult.value : [],
        lexicalItems,
      ),
      context,
    );
  }

  const requestAuthz = await checkContext(pool, context);
  const [semanticResult, lexicalResult] = await Promise.allSettled([
    searchSemanticCandidates(pool, context, question, {
      limit,
      requestAuthz,
      embedQuery: options.embedQuery,
    }),
    lexicalSearch(pool, context, question, { topK: limit, requestAuthz }),
  ]);
  if (semanticResult.status === "rejected" && lexicalResult.status === "rejected") {
    throw new Error("Clinical retrieval is unavailable");
  }

  const candidates = semanticResult.status === "fulfilled" ? semanticResult.value || [] : [];
  const lexicalHits = lexicalResult.status === "fulfilled" ? lexicalResult.value?.results || [] : [];
  const loadedSources = lexicalResult.status === "fulfilled" && lexicalResult.value?.sources instanceof Map
    ? lexicalResult.value.sources
    : new Map();
  const ids = [
    ...candidates
      .filter((hit) => hit.source_type === "transcription_summary" && hit.source_record_id)
      .map((hit) => hit.source_record_id),
    ...lexicalHits
      .filter((hit) => hit.sourceType === "transcription_summary" && hit.sourceRecordId)
      .map((hit) => hit.sourceRecordId),
  ].filter((id) => !loadedSources.has(String(id).trim()));
  const { sources: fetchedSources } = ids.length
    ? await loadCurrentSummariesByIds(pool, context, ids, requestAuthz)
    : { sources: new Map() };
  const sources = new Map(loadedSources);
  for (const [id, source] of fetchedSources) sources.set(id, source);
  const lexicalItems = [];
  for (const hit of lexicalHits) {
    const item = lexicalEvidence(hit, sources.get(String(hit.sourceRecordId || "").trim()));
    if (item) lexicalItems.push(item);
  }
  return scopeHybridEvidence(
    mergeHybridEvidence(
      evidenceFromSemanticCandidates(candidates, sources),
      lexicalItems,
    ),
    context,
  );
}

module.exports = {
  searchHybridCurrentSummaries,
  mergeHybridEvidence,
  lexicalEvidence,
  attachAuthorizedScope,
  scopeHybridEvidence,
};
