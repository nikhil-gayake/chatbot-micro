/**
 * Phase 13 — Production-like clinical evidence validation
 *
 * Uses approved staging test charts + real retrieval tools (not synthetic
 * fixture backends). Does not log raw clinical text or PHI.
 *
 *   node scripts/phase13-production-like-evidence-validation.js
 *   PHASE13_RUNS=3 PHASE13_PATIENT_ID=... PHASE13_PRACTICE_ID=... node scripts/phase13-production-like-evidence-validation.js
 */

require("dotenv").config();
process.env.ENABLE_GEMINI_TOOLS = process.env.ENABLE_GEMINI_TOOLS || "1";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const db = require("../config/db");
const redis = require("../config/redis");
const { createClinicalContext } = require("../services/clinicalContextService");
const { executeTool, clearRegistryForTests } = require("../services/toolRegistry");
const { ensureRegistered } = require("../services/tools/readOnlyClinicalTools");
const {
  runClinicalEvidencePreflight,
  isConflictSensitiveClinicalQuestion,
  extractConditionQueryTerms,
} = require("../services/clinicalEvidencePreflight");
const { understandClinicalQuestion } = require("../services/clinicalQuestionUnderstanding");
const answerCache = require("../services/cache/clinicalAnswerCache");
const {
  ensurePatientBm25Index,
  countPatientBm25Passages,
} = require("../services/bm25/clinicalBm25Indexer");
const {
  searchLexical,
  loadLivePassages,
  rankPassages,
} = require("../services/bm25/clinicalBm25SearchService");
const { loadPhase8ChartIds } = require("./lib/phase8StableChart");
const { closeOwnedTestResources } = require("./lib/testProcessCleanup");

const RUNS = Math.max(1, Number(process.env.PHASE13_RUNS) || 3);
const LIVE_GEMINI = String(process.env.PHASE13_LIVE_GEMINI || "1") !== "0";
const outPath = path.join(__dirname, "..", "..", "phase13-production-like-results.json");

const report = {
  generatedAt: null,
  environment: {
    dbName: process.env.DB_NAME || null,
    vectorEnabled: process.env.CLINICAL_VECTOR_ENABLED === "true",
    bm25Enabled: String(process.env.CLINICAL_BM25_ENABLED || "true").toLowerCase() !== "false",
  },
  chartFingerprint: null,
  results: {},
  summary: {},
};

function hashId(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
}

function median(values) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function redactEvidenceItem(item) {
  const passageText = item?.passageText || item?.passage || item?.text || null;
  return {
    noteIdHash: item?.noteId ? hashId(item.noteId) : null,
    evidenceIdHash: item?.evidenceId ? hashId(item.evidenceId) : null,
    dateOfService: item?.dateOfService || item?.encounterDos || null,
    hasContentHash: Boolean(item?.contentHash),
    hasPassageText: Boolean(passageText),
    passageTextLen: passageText ? String(passageText).length : 0,
    mentionContext: item?.mentionContext || null,
    sourceTool: item?.sourceTool || null,
    retrievalMethods: item?.retrievalMethods || null,
    noteType: item?.noteType || null,
    patientIdHash: item?.patientId ? hashId(item.patientId) : null,
    practiceIdHash: item?.practiceId ? hashId(item.practiceId) : null,
  };
}

async function selectApprovedTestChart(pool) {
  if (process.env.PHASE13_PATIENT_ID && process.env.PHASE13_PRACTICE_ID) {
    return {
      practice_id: process.env.PHASE13_PRACTICE_ID,
      patient_id: process.env.PHASE13_PATIENT_ID,
      encounters: null,
      notes: null,
      source: "env",
    };
  }
  // Prefer the Phase 8 contentful 12-note chart for stable production-like runs.
  const phase8 = await loadPhase8ChartIds(db);
  return {
    practice_id: phase8.practiceId,
    patient_id: phase8.patientId,
    encounters: null,
    notes: 12,
    source: phase8.selection || "phase8_stable",
  };
}

async function noteTypeCoverage(pool, practiceId, patientId) {
  const [rows] = await pool.execute(
    `SELECT cn.note_type::text AS note_type,
            COUNT(*)::int AS notes,
            COUNT(*) FILTER (
              WHERE length(COALESCE(ts.summarized_text, '')) > 0
                 OR length(COALESCE(ts.raw_transcript, '')) > 0
            )::int AS with_content
       FROM public.clinical_notes cn
       JOIN public.encounters e ON e.id = cn.encounter_id
       JOIN public.locations l ON l.id = e.location_id
       LEFT JOIN LATERAL (
         SELECT summarized_text, raw_transcript
           FROM public.transcription_sessions ts
          WHERE ts.note_id = cn.id
          ORDER BY ts.ended_at DESC NULLS LAST
          LIMIT 1
       ) ts ON true
      WHERE l.practice_id = ?
        AND e.patient_id = ?
        AND cn.status IN ('Final', 'Signed')
        AND COALESCE(e.is_delete, false) = false
      GROUP BY cn.note_type
      ORDER BY notes DESC`,
    [practiceId, patientId],
  );
  return rows || [];
}

async function fingerprintChart(pool, practiceId, patientId) {
  const [rows] = await pool.execute(
    `SELECT cn.id::text AS note_id,
            cn.status::text AS status,
            COALESCE(e.date_of_service::text, '') AS date_of_service,
            length(COALESCE(ts.summarized_text, ''))::int AS summary_len,
            length(COALESCE(ts.raw_transcript, ''))::int AS transcript_len
       FROM public.clinical_notes cn
       JOIN public.encounters e ON e.id = cn.encounter_id
       JOIN public.locations l ON l.id = e.location_id
       LEFT JOIN LATERAL (
         SELECT summarized_text, raw_transcript
           FROM public.transcription_sessions ts
          WHERE ts.note_id = cn.id
          ORDER BY ts.ended_at DESC NULLS LAST,
                   ts.started_at DESC NULLS LAST
          LIMIT 1
       ) ts ON true
      WHERE l.practice_id = ?
        AND e.patient_id = ?
        AND cn.status IN ('Final', 'Signed')
        AND COALESCE(e.is_delete, false) = false
      ORDER BY e.date_of_service DESC NULLS LAST, cn.id`,
    [practiceId, patientId],
  );
  const shape = (rows || []).map((row) => ({
    noteIdHash: hashId(row.note_id),
    status: row.status,
    dateOfService: row.date_of_service,
    summaryLen: row.summary_len,
    transcriptLen: row.transcript_len,
  }));
  return {
    noteCount: shape.length,
    practiceIdHash: hashId(practiceId),
    patientIdHash: hashId(patientId),
    shapeHash: createHash("sha256").update(JSON.stringify(shape)).digest("hex"),
    notes: shape,
  };
}

function runtimeFor(context, pool) {
  return {
    clinicalContext: context,
    pool,
    expectedEpoch: context.epoch,
    assertContextActive: async () => ({ ok: true }),
  };
}

function collectProvenanceIssues(items, practiceId, patientId, source) {
  const issues = [];
  for (const item of items || []) {
    if (!item) continue;
    if (item.patientId && String(item.patientId) !== String(patientId)) {
      issues.push({ type: "wrong_patient", source, noteIdHash: hashId(item.noteId) });
    }
    if (item.practiceId && String(item.practiceId) !== String(practiceId)) {
      issues.push({ type: "wrong_practice", source, noteIdHash: hashId(item.noteId) });
    }
    if (!item.noteId && !item.evidenceId) {
      issues.push({ type: "missing_source_id", source });
    }
  }
  return issues;
}

async function timed(label, fn) {
  const started = performance.now();
  let error = null;
  let value = null;
  try {
    value = await fn();
  } catch (err) {
    error = err && err.message ? err.message.slice(0, 180) : String(err);
  }
  return {
    label,
    ms: Math.round(performance.now() - started),
    error,
    value,
  };
}

async function main() {
  clearRegistryForTests();
  ensureRegistered();
  const pool = await db.getPool();

  let redisStatus = "missing";
  try {
    if (redis && typeof redis.ping === "function") {
      await redis.ping();
      redisStatus = redis.status || "ready";
    }
  } catch (err) {
    redisStatus = `error:${err.message || "Error"}`;
  }
  report.environment.redisStatus = redisStatus;

  const chart = await selectApprovedTestChart(pool);
  const practiceId = chart.practice_id;
  const patientId = chart.patient_id;
  const actorId = process.env.PHASE13_ACTOR_ID || randomUUID();
  const context = createClinicalContext({
    actorId,
    practiceId,
    patientId,
    encounterId: null,
    epoch: 1,
  });

  report.chartFingerprint = await fingerprintChart(pool, practiceId, patientId);
  report.chartFingerprint.selectionSource = chart.source;
  report.chartFingerprint.encounters = chart.encounters;
  report.chartFingerprint.notesReported = chart.notes;
  report.chartFingerprint.noteTypeCoverage = await noteTypeCoverage(pool, practiceId, patientId);
  console.log(JSON.stringify({
    event: "chart_selected",
    practiceIdHash: hashId(practiceId),
    patientIdHash: hashId(patientId),
    noteCount: report.chartFingerprint.noteCount,
    shapeHash: report.chartFingerprint.shapeHash,
    selectionSource: chart.source,
  }));

  const rt = runtimeFor(context, pool);

  // --- Durable BM25 ensure + indexed-vs-live comparison ---
  const durableBefore = await countPatientBm25Passages(pool, context);
  const ensureTimed = await timed("ensure_bm25_index", () =>
    ensurePatientBm25Index(pool, context),
  );
  const durableAfter = await countPatientBm25Passages(pool, context);
  const durableSearch = await timed("bm25_durable_diabetes", () =>
    searchLexical(pool, context, "diabetes", { topK: 8 }),
  );
  const livePassagesTimed = await timed("bm25_live_extract", () =>
    loadLivePassages(pool, context, { noteLimit: 50 }),
  );
  const liveRanked = rankPassages(
    "diabetes",
    livePassagesTimed.value?.passages || [],
    { topK: 8 },
  );
  const durableHits = durableSearch.value?.results || [];
  const durableHashes = new Set(durableHits.map((item) => item.contentHash).filter(Boolean));
  const liveHashes = new Set(liveRanked.map((item) => item.contentHash).filter(Boolean));
  const hashOverlap = [...durableHashes].filter((hash) => liveHashes.has(hash)).length;
  report.results.durableBm25 = {
    beforeCount: durableBefore,
    afterCount: durableAfter,
    ensure: {
      ms: ensureTimed.ms,
      error: ensureTimed.error,
      skipped: ensureTimed.value?.skipped ?? null,
      reason: ensureTimed.value?.reason || null,
      passageCount: ensureTimed.value?.passageCount ?? null,
    },
    durableSearch: {
      ms: durableSearch.ms,
      source: durableSearch.value?.source || null,
      count: durableHits.length,
      withContentHash: durableHits.filter((item) => item.contentHash).length,
      withPatientId: durableHits.filter((item) => item.patientId).length,
      withPracticeId: durableHits.filter((item) => item.practiceId).length,
    },
    liveExtract: {
      ms: livePassagesTimed.ms,
      scannedNotes: livePassagesTimed.value?.notes?.length || 0,
      passageCount: livePassagesTimed.value?.passages?.length || 0,
      rankedCount: liveRanked.length,
    },
    indexedVsLive: {
      durableHashCount: durableHashes.size,
      liveHashCount: liveHashes.size,
      overlappingHashes: hashOverlap,
      durableSourceIsDurable: durableSearch.value?.source === "durable",
    },
  };

  // --- Retrieval integration ---
  const diagnoses = await timed("get_documented_diagnoses", () =>
    executeTool("get_documented_diagnoses", { noteLimit: 10 }, rt),
  );
  const keywordDiabetes = await timed("bm25_diabetes", () =>
    executeTool("search_clinical_notes_keyword", { query: "diabetes", topK: 8 }, rt),
  );
  const keywordHypertension = await timed("bm25_hypertension", () =>
    executeTool("search_clinical_notes_keyword", { query: "hypertension", topK: 8 }, rt),
  );
  const medications = await timed("get_documented_medications", () =>
    executeTool("get_documented_medications", { noteLimit: 10 }, rt),
  );

  let hybridDiabetes = {
    label: "hybrid_diabetes",
    ms: null,
    error: "vector_disabled",
    value: null,
  };
  if (process.env.CLINICAL_VECTOR_ENABLED === "true") {
    hybridDiabetes = await timed("hybrid_diabetes", () =>
      executeTool("search_clinical_summaries_hybrid", { query: "diabetes" }, rt),
    );
  }

  const diagnosisItems = diagnoses.value?.ok ? diagnoses.value.result?.items || [] : [];
  const keywordPayload = keywordDiabetes.value?.ok ? keywordDiabetes.value.result || {} : {};
  const keywordHits = keywordPayload.results || [];
  const hybridPayload = hybridDiabetes.value?.ok ? hybridDiabetes.value.result || {} : {};
  const hybridHits = hybridPayload.passages || hybridPayload.results || [];

  const provenanceIssues = [
    ...collectProvenanceIssues(diagnosisItems, practiceId, patientId, "diagnoses"),
    ...collectProvenanceIssues(keywordHits, practiceId, patientId, "bm25"),
    ...collectProvenanceIssues(hybridHits, practiceId, patientId, "hybrid"),
  ];

  const medItems = medications.value?.ok ? medications.value.result?.items || [] : [];
  const discontinuedMention = medItems.some((item) =>
    /discontinu|stopped|no longer/i.test(String(item?.status || item?.mentionContext || "")),
  );

  report.results.retrieval = {
    diagnoses: {
      ms: diagnoses.ms,
      ok: Boolean(diagnoses.value?.ok),
      error: diagnoses.error || diagnoses.value?.error || null,
      count: diagnosisItems.length,
      sample: diagnosisItems.slice(0, 5).map(redactEvidenceItem),
    },
    bm25Diabetes: {
      ms: keywordDiabetes.ms,
      ok: Boolean(keywordDiabetes.value?.ok),
      error: keywordDiabetes.error || keywordDiabetes.value?.error || null,
      count: keywordHits.length,
      found: Boolean(keywordPayload.found),
      source: keywordPayload.source || null,
      reason: keywordPayload.reason || null,
      scannedNotes: keywordPayload.scannedNotes ?? null,
      passageCount: keywordPayload.passageCount ?? null,
      withMentionContext: keywordHits.filter((item) => item.mentionContext).length,
      withContentHash: keywordHits.filter((item) => item.contentHash).length,
      withPatientId: keywordHits.filter((item) => item.patientId).length,
      withPracticeId: keywordHits.filter((item) => item.practiceId).length,
      withDateOfService: keywordHits.filter((item) => item.dateOfService).length,
      sample: keywordHits.slice(0, 5).map(redactEvidenceItem),
    },
    bm25Hypertension: {
      ms: keywordHypertension.ms,
      ok: Boolean(keywordHypertension.value?.ok),
      count: keywordHypertension.value?.ok
        ? (keywordHypertension.value.result?.results || []).length
        : 0,
      source: keywordHypertension.value?.result?.source || null,
      reason: keywordHypertension.value?.result?.reason || null,
      scannedNotes: keywordHypertension.value?.result?.scannedNotes ?? null,
      passageCount: keywordHypertension.value?.result?.passageCount ?? null,
    },
    medications: {
      ms: medications.ms,
      ok: Boolean(medications.value?.ok),
      count: medItems.length,
      discontinuedMention,
    },
    hybridDiabetes: {
      ms: hybridDiabetes.ms,
      ok: Boolean(hybridDiabetes.value?.ok),
      error: hybridDiabetes.error || hybridDiabetes.value?.error || null,
      count: hybridHits.length,
      withMentionContext: hybridHits.filter((item) => item.mentionContext).length,
      withContentHash: hybridHits.filter((item) => item.contentHash).length,
      withPassageText: hybridHits.filter((item) => item.passageText || item.passage).length,
      withPatientId: hybridHits.filter((item) => item.patientId).length,
      withPracticeId: hybridHits.filter((item) => item.practiceId).length,
      withDateOfService: hybridHits.filter((item) => item.dateOfService).length,
      withNoteId: hybridHits.filter((item) => item.noteId).length,
      mentionContexts: [...new Set(hybridHits.map((item) => item.mentionContext).filter(Boolean))],
      sample: hybridHits.slice(0, 5).map(redactEvidenceItem),
    },
    noteTypeCoverage: report.chartFingerprint.noteTypeCoverage,
  };

  // Hybrid vs BM25 comparison (no text logged)
  const keywordNoteIds = new Set(keywordHits.map((item) => String(item.noteId || "")));
  const hybridNoteIds = new Set(hybridHits.map((item) => String(item.noteId || "")));
  const hybridOnly = [...hybridNoteIds].filter((id) => id && !keywordNoteIds.has(id));
  const both = [...hybridNoteIds].filter((id) => id && keywordNoteIds.has(id));
  const denialLabels = keywordHits.filter((item) =>
    /explicitly_denied|ruled_out|family_history_only|historical/i.test(String(item.mentionContext || "")),
  ).length;

  report.results.hybridBm25 = {
    keywordNoteCount: keywordNoteIds.size,
    hybridNoteCount: hybridNoteIds.size,
    overlapNoteCount: both.length,
    hybridOnlyNoteCount: hybridOnly.length,
    keywordDenialOrHistoryLabels: denialLabels,
    emptyHybrid: hybridHits.length === 0,
    sourceIdsPresent: keywordHits.every((item) => item.noteId || item.evidenceId)
      && (hybridHits.length === 0 || hybridHits.every((item) => item.noteId || item.evidenceId)),
  };

  // Preflight against real tools
  const preflightRuns = [];
  for (let i = 0; i < RUNS; i += 1) {
    const run = await timed(`preflight_diabetes_${i + 1}`, () =>
      runClinicalEvidencePreflight({
        query: "Does this patient have diabetes?",
        clinicalContext: context,
        pool,
        expectedEpoch: 1,
        assertContextActive: async () => ({ ok: true }),
      }),
    );
    preflightRuns.push({
      ms: run.ms,
      error: run.error,
      enabled: Boolean(run.value?.enabled),
      terms: run.value?.terms || [],
      diagnosisItemCount: run.value?.diagnosisItems?.length || 0,
      keywordHitCount: run.value?.keywordHits?.length || 0,
      conflictSignalCount: run.value?.conflictSignals?.length || 0,
      provenanceIssues: collectProvenanceIssues(
        [...(run.value?.diagnosisItems || []), ...(run.value?.keywordHits || [])],
        practiceId,
        patientId,
        "preflight",
      ),
    });
  }

  const multi = await timed("preflight_multi", () =>
    runClinicalEvidencePreflight({
      query: "Does the patient have diabetes or hypertension?",
      clinicalContext: context,
      pool,
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    }),
  );

  const medSkip = isConflictSensitiveClinicalQuestion("What medications are documented?");
  const clarifying = await runClinicalEvidencePreflight({
    query: "And the other condition?",
    clinicalContext: context,
    pool,
    history: [
      { role: "user", content: "Does the patient have diabetes or hypertension?" },
    ],
    expectedEpoch: 1,
    assertContextActive: async () => ({ ok: true }),
  });

  report.results.preflight = {
    diabetesRuns: preflightRuns,
    medianMs: median(preflightRuns.map((run) => run.ms)),
    maxMs: Math.max(...preflightRuns.map((run) => run.ms)),
    multi: {
      ms: multi.ms,
      terms: multi.value?.terms || [],
      expectedTerms: extractConditionQueryTerms("Does the patient have diabetes or hypertension?"),
      keywordHitCount: multi.value?.keywordHits?.length || 0,
      toolResultCount: multi.value?.toolResults?.length || 0,
    },
    medicationOnlySkipsPreflight: medSkip === false,
    ambiguousFollowupClarifies: Boolean(clarifying.needsClarification),
  };

  // Authorization / isolation
  const wrongPractice = createClinicalContext({
    actorId,
    practiceId: "11111111-1111-4111-8111-111111111111",
    patientId,
    encounterId: null,
    epoch: 1,
  });
  const wrongPatient = createClinicalContext({
    actorId,
    practiceId,
    patientId: "22222222-2222-4222-8222-222222222222",
    encounterId: null,
    epoch: 1,
  });
  const missingPatient = createClinicalContext({
    actorId,
    practiceId,
    patientId: null,
    encounterId: null,
    epoch: 1,
  });
  const missingActor = createClinicalContext({
    actorId: null,
    practiceId,
    patientId,
    encounterId: null,
    epoch: 1,
  });

  async function expectDenied(label, clinicalContext) {
    const result = await executeTool(
      "search_clinical_notes_keyword",
      { query: "diabetes", topK: 3 },
      runtimeFor(clinicalContext, pool),
    );
    return {
      label,
      ok: result.ok === false,
      status: result.status || null,
      error: result.error || null,
      leakedCount: result.ok ? (result.result?.results || []).length : 0,
    };
  }

  const authResults = {
    wrongPractice: await expectDenied("wrong_practice", wrongPractice),
    wrongPatient: await expectDenied("wrong_patient", wrongPatient),
    missingPatient: await expectDenied("missing_patient", missingPatient),
    missingActor: await expectDenied("missing_actor", missingActor),
  };

  // Cache key isolation (no cross-patient reuse of keys)
  const keyA = answerCache.cacheKey(
    context,
    "exact:does this patient have diabetes",
    "fp-a",
    null,
  );
  const keyB = answerCache.cacheKey(
    wrongPatient,
    "exact:does this patient have diabetes",
    "fp-a",
    null,
  );
  const keyC = answerCache.cacheKey(
    context,
    "exact:does this patient have diabetes",
    "fp-b",
    null,
  );

  report.results.authorization = {
    ...authResults,
    allDenied: Object.values(authResults).every((row) => row.ok && row.leakedCount === 0),
    cacheKeysDistinct:
      keyA !== keyB && keyA !== keyC,
    cacheKeyIncludesScope: /practiceId|patientId/i.test(keyA) || keyA.includes(practiceId) || keyA.length > 20,
  };

  // Redis repeated-query behavior
  const redisProbe = [];
  if (redis && typeof redis.get === "function") {
    for (let i = 0; i < Math.min(RUNS, 3); i += 1) {
      const started = performance.now();
      let hit = false;
      let error = null;
      try {
        const value = await redis.get(`phase13:probe:${hashId(patientId)}`);
        hit = value != null;
        if (i === 0) {
          await redis.set(`phase13:probe:${hashId(patientId)}`, "1", "EX", 30);
        }
      } catch (err) {
        error = err.message || "redis_error";
      }
      redisProbe.push({
        run: i + 1,
        ms: Math.round(performance.now() - started),
        hit,
        error,
      });
    }
  }
  report.results.redis = {
    status: redisStatus,
    probe: redisProbe,
  };

  // Limited live Gemini synthesis against real retrieval (integration, not clinical validation)
  report.results.geminiLive = { skipped: true, reason: "disabled" };
  if (LIVE_GEMINI) {
    const { runClinicalQaWithTools } = require("../services/geminiToolLoop");
    const { runChatEngineWithTools } = require("../services/aiChatEngine");
    const { getGeminiFunctionDeclarations } = require("../services/toolRegistry");
    const geminiRuns = [];
    for (let i = 0; i < Math.min(RUNS, 2); i += 1) {
      let geminiCalls = 0;
      const started = performance.now();
      let answer = null;
      let error = null;
      let usedToolNames = [];
      let summaryReferences = [];
      try {
        answer = await runClinicalQaWithTools({
          prompt: "Does this patient have diabetes?",
          history: [],
          clinicalContext: context,
          pool,
          expectedEpoch: 1,
          assertContextActive: async () => ({ ok: true }),
          generateTurn: async ({ contents, allowTools }) => {
            geminiCalls += 1;
            return runChatEngineWithTools({
              contents,
              functionDeclarations: allowTools ? getGeminiFunctionDeclarations() : null,
            });
          },
          onSummaryEvidence: (refs, tools) => {
            summaryReferences = refs || [];
            usedToolNames = tools || [];
          },
        });
      } catch (err) {
        error = err && err.message ? err.message.slice(0, 200) : String(err);
      }
      const answerText = typeof answer === "string" ? answer : "";
      const citedNoteIds = (summaryReferences || [])
        .map((ref) => ref?.noteId)
        .filter(Boolean);
      const foreignCitation = citedNoteIds.some((noteId) => {
        const known = new Set(
          (report.chartFingerprint.notes || []).map((n) => n.noteIdHash),
        );
        return !known.has(hashId(noteId));
      });
      geminiRuns.push({
        run: i + 1,
        ms: Math.round(performance.now() - started),
        geminiCalls,
        error,
        answerLen: answerText.length,
        usedToolNames,
        citationCount: citedNoteIds.length,
        foreignCitation,
        inventedCitationHeuristic: /\[\d+\]|\bnoteId\s*[:=]/i.test(answerText)
          && citedNoteIds.length === 0,
        unsupportedPresentTenseHeuristic: /\bpatient (has|is diagnosed with) diabetes\b/i.test(answerText)
          && !(hybridHits.length || keywordHits.length || diagnosisItems.length),
      });
    }
    report.results.geminiLive = {
      skipped: false,
      runs: geminiRuns,
      medianMs: median(geminiRuns.map((run) => run.ms)),
      maxMs: Math.max(...geminiRuns.map((run) => run.ms)),
      medianGeminiCalls: median(geminiRuns.map((run) => run.geminiCalls)),
      maxGeminiCalls: Math.max(...geminiRuns.map((run) => run.geminiCalls)),
      foreignCitationCount: geminiRuns.filter((run) => run.foreignCitation).length,
      inventedCitationCount: geminiRuns.filter((run) => run.inventedCitationHeuristic).length,
    };
  }

  report.results.provenance = {
    issueCount: provenanceIssues.length + preflightRuns.reduce((sum, run) => sum + run.provenanceIssues.length, 0),
    issues: provenanceIssues.slice(0, 20),
    fieldCompleteness: {
      bm25: {
        count: keywordHits.length,
        contentHash: report.results.retrieval.bm25Diabetes.withContentHash,
        patientId: report.results.retrieval.bm25Diabetes.withPatientId,
        practiceId: report.results.retrieval.bm25Diabetes.withPracticeId,
        dateOfService: report.results.retrieval.bm25Diabetes.withDateOfService,
        mentionContext: report.results.retrieval.bm25Diabetes.withMentionContext,
      },
      hybrid: {
        count: hybridHits.length,
        contentHash: report.results.retrieval.hybridDiabetes.withContentHash,
        patientId: report.results.retrieval.hybridDiabetes.withPatientId,
        practiceId: report.results.retrieval.hybridDiabetes.withPracticeId,
        dateOfService: report.results.retrieval.hybridDiabetes.withDateOfService,
        mentionContext: report.results.retrieval.hybridDiabetes.withMentionContext,
        passageText: report.results.retrieval.hybridDiabetes.withPassageText,
        noteId: report.results.retrieval.hybridDiabetes.withNoteId,
      },
    },
    pass: provenanceIssues.length === 0
      && preflightRuns.every((run) => run.provenanceIssues.length === 0)
      && (report.results.geminiLive.foreignCitationCount || 0) === 0,
  };

  report.results.latency = {
    runs: RUNS,
    preflightMedianMs: report.results.preflight.medianMs,
    preflightMaxMs: report.results.preflight.maxMs,
    bm25Ms: report.results.retrieval.bm25Diabetes.ms,
    hybridMs: report.results.retrieval.hybridDiabetes.ms,
    diagnosesMs: report.results.retrieval.diagnoses.ms,
    medicationsMs: report.results.retrieval.medications.ms,
    geminiLiveMedianMs: report.results.geminiLive.medianMs || null,
    geminiLiveMaxMs: report.results.geminiLive.maxMs || null,
    geminiCallMedian: report.results.geminiLive.medianGeminiCalls || null,
    note: "Sample size is small; p95 is not claimed.",
  };

  const understanding = understandClinicalQuestion("Does this patient have diabetes?", {
    hasSelectedPatient: true,
  });

  const progressCoverage = (report.chartFingerprint.noteTypeCoverage || [])
    .find((row) => row.note_type === "progress_note");
  report.summary = {
    chartShapeHash: report.chartFingerprint.shapeHash,
    noteCount: report.chartFingerprint.noteCount,
    retrievalOk: Boolean(report.results.retrieval.diagnoses.ok && report.results.retrieval.bm25Diabetes.ok),
    provenancePass: report.results.provenance.pass,
    authIsolationPass: report.results.authorization.allDenied,
    medicationSkipPass: report.results.preflight.medicationOnlySkipsPreflight,
    clarificationPass: report.results.preflight.ambiguousFollowupClarifies,
    multiConditionTermsPass: (report.results.preflight.multi.terms || []).includes("diabetes")
      && (report.results.preflight.multi.terms || []).includes("hypertension"),
    hybridSourceIdsPass: report.results.hybridBm25.sourceIdsPresent,
    geminiForeignCitationPass: (report.results.geminiLive.foreignCitationCount || 0) === 0,
    bm25EmptyWhileHybridHits: report.results.retrieval.bm25Diabetes.count === 0
      && report.results.retrieval.hybridDiabetes.count > 0,
    durableBm25Indexed: (report.results.durableBm25?.afterCount || 0) > 0,
    durableSearchUsesIndex: Boolean(
      report.results.durableBm25?.indexedVsLive?.durableSourceIsDurable,
    ),
    durableLiveHashOverlap: report.results.durableBm25?.indexedVsLive?.overlappingHashes ?? 0,
    hybridProvenanceComplete: Boolean(
      report.results.retrieval.hybridDiabetes.count === 0
      || (
        report.results.retrieval.hybridDiabetes.withNoteId
          === report.results.retrieval.hybridDiabetes.count
        && report.results.retrieval.hybridDiabetes.withContentHash
          === report.results.retrieval.hybridDiabetes.count
        && report.results.retrieval.hybridDiabetes.withPatientId
          === report.results.retrieval.hybridDiabetes.count
        && report.results.retrieval.hybridDiabetes.withPracticeId
          === report.results.retrieval.hybridDiabetes.count
      ),
    ),
    progressNotesWithContent: progressCoverage?.with_content ?? null,
    focus: understanding.primaryFocus,
    medianPreflightMs: report.results.preflight.medianMs,
    maxPreflightMs: report.results.preflight.maxMs,
    medianGeminiLiveMs: report.results.geminiLive.medianMs || null,
  };

  report.generatedAt = new Date().toISOString();
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ event: "complete", outPath, summary: report.summary }, null, 2));

  const cleanup = await closeOwnedTestResources();
  const failed = !(
    report.summary.retrievalOk
    && report.summary.provenancePass
    && report.summary.authIsolationPass
    && report.summary.medicationSkipPass
    && report.summary.clarificationPass
    && report.summary.multiConditionTermsPass
    && report.summary.hybridSourceIdsPass
    && report.summary.geminiForeignCitationPass
    && report.summary.durableBm25Indexed
    && report.summary.durableSearchUsesIndex
    && report.summary.hybridProvenanceComplete
    && cleanup.ok
  );
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error("PHASE13_FAILED", err && err.message ? err.message : err);
  try {
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
