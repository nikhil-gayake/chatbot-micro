/**
 * Phase 18 — Clinician-reviewed clinical answer evaluation harness.
 *
 * Builds review packets through the EXISTING production-like pipeline
 * (routing/preflight → tools → BM25/hybrid → Gemini). Automated triage may
 * assist packet preparation; it is NEVER clinician gold.
 *
 * Clinician judgments are loaded only from
 *   scripts/fixtures/phase18-clinician-reviews.json
 * If that file has no completed reviews, clinician metrics remain zero.
 *
 * Usage:
 *   node scripts/phase18-clinician-review-eval.js
 *   PHASE18_SPLIT=development PHASE18_RUNS=1 node scripts/phase18-clinician-review-eval.js
 *   PHASE18_SKIP_GEMINI=1 node scripts/phase18-clinician-review-eval.js
 *
 * Does not write clinical source records. Does not invent clinician judgments.
 */

require("dotenv").config();
process.env.ENABLE_GEMINI_TOOLS = process.env.ENABLE_GEMINI_TOOLS || "1";
process.env.GEMINI_USAGE_TRACE = process.env.GEMINI_USAGE_TRACE || "1";
process.env.EVIDENCE_TRACE = process.env.EVIDENCE_TRACE || "1";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const { createClinicalContext } = require("../services/clinicalContextService");
const { understandClinicalQuestion } = require("../services/clinicalQuestionUnderstanding");
const {
  runToolCallingLoop,
  prepareClinicalQaContents,
  drainToolBatchEvents,
} = require("../services/geminiToolLoop");
const { runChatEngineWithTools } = require("../services/aiChatEngine");
const { drainUsageEvents } = require("../services/aiChatVertexService");
const { getGeminiFunctionDeclarations } = require("../services/toolRegistry");
const {
  installSyntheticBackend,
  uninstallSyntheticBackend,
  createCountingPool,
  fingerprintNotes,
  getSqlCount,
} = require("./lib/phase10SyntheticBackend");
const { scoreAnswer } = require("./lib/phase10AnswerScore");
const {
  datasetFingerprint,
  countByCategory,
  splitCounts,
  aggregateClinicianReviews,
  redactAnswer,
} = require("./lib/phase18ClinicianReview");
const { closeOwnedTestResources } = require("./lib/testProcessCleanup");

const ROOT = __dirname;
const datasetPath = path.join(ROOT, "fixtures", "phase18-clinician-review-dataset.json");
const reviewsPath = path.join(ROOT, "fixtures", "phase18-clinician-review-reviews.json");
const reviewsPathAlt = path.join(ROOT, "fixtures", "phase18-clinician-reviews.json");
const casePath = path.join(ROOT, "fixtures", "phase9-clinical-context-cases.json");
const outPath = path.join(ROOT, "..", "..", "phase18-clinician-review-results.json");
const packetPath = path.join(ROOT, "..", "..", "phase18-clinician-review-packets.json");

const dataset = JSON.parse(fs.readFileSync(datasetPath, "utf8"));
const casesDoc = JSON.parse(fs.readFileSync(casePath, "utf8"));
const caseById = new Map(casesDoc.cases.map((item) => [item.id, item]));
const reviewsFile = fs.existsSync(reviewsPath) ? reviewsPath : reviewsPathAlt;
const reviewsDoc = JSON.parse(fs.readFileSync(reviewsFile, "utf8"));

const RUNS = Math.max(1, Number(process.env.PHASE18_RUNS) || 1);
const SPLIT = String(process.env.PHASE18_SPLIT || "all").toLowerCase();
const SKIP_GEMINI = String(process.env.PHASE18_SKIP_GEMINI || "0") === "1";
const ONLY = new Set(
  String(process.env.PHASE18_CASE || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

function resolveNotes(caseItem) {
  const notes = [];
  for (const id of caseItem.noteCaseIds || []) {
    const item = caseById.get(id);
    if (!item) throw new Error(`Unknown note case id: ${id}`);
    notes.push({
      noteId: item.noteId,
      evidenceId: item.evidenceId,
      dateOfService: item.dateOfService || "2026-01-15",
      passageText: item.passageText,
    });
  }
  for (const note of caseItem.inlineNotes || []) notes.push(note);
  return notes;
}

function collectEvidenceNoteIds(contents) {
  const ids = new Set();
  for (const turn of contents || []) {
    for (const part of turn.parts || []) {
      const output = part?.functionResponse?.response?.output;
      if (!output || typeof output !== "object") continue;
      const lists = [
        output.results,
        output.passages,
        output.items,
        output.evidence,
        output.diagnoses,
        output.medications,
      ];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const row of list) {
          if (row?.noteId) ids.add(String(row.noteId));
        }
      }
      if (output.evidence?.noteId) ids.add(String(output.evidence.noteId));
    }
  }
  return [...ids];
}

function hashId(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
}

async function runCase(caseItem) {
  const notes = resolveNotes(caseItem);
  const chartFp = fingerprintNotes(notes);
  const scope = {
    practiceId: dataset.syntheticPracticeId,
    patientId: dataset.syntheticPatientId,
  };
  const clinicalContext = createClinicalContext({
    actorId: dataset.syntheticActorId,
    practiceId: scope.practiceId,
    patientId: scope.patientId,
    encounterId: null,
    epoch: 1,
  });

  const understanding = understandClinicalQuestion(caseItem.question, {
    history: caseItem.history || [],
  });

  const packet = {
    caseId: caseItem.id,
    split: caseItem.split,
    category: caseItem.category,
    question: caseItem.question,
    chartFingerprint: chartFp,
    noteIdHashes: notes.map((n) => hashId(n.noteId)),
    evidenceIdHashes: notes.map((n) => hashId(n.evidenceId)),
    routingFocus: understanding?.focus || null,
    automatedTriage: null,
    modelAnswerRedacted: null,
    retrievedEvidenceNoteIdHashes: [],
    geminiSkipped: SKIP_GEMINI,
    latencyMs: null,
    clinicianReviewAttached: false,
    error: null,
  };

  if (SKIP_GEMINI) {
    packet.automatedTriage = {
      note: "Gemini skipped; packet prepared for clinician review without a model answer.",
      notClinicianGold: true,
    };
    return packet;
  }

  installSyntheticBackend(notes, scope);
  const pool = createCountingPool();
  const started = Date.now();
  let answer = "";
  let capturedContents = [];
  let preflightNoteIds = [];

  try {
    const generateTurn = async ({ contents, allowTools }) => {
      capturedContents = contents;
      return runChatEngineWithTools({
        contents,
        functionDeclarations: allowTools ? getGeminiFunctionDeclarations() : null,
      });
    };

    const prepared = await prepareClinicalQaContents({
      prompt: caseItem.question,
      history: caseItem.history || [],
      clinicalContext,
      pool,
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    capturedContents = prepared.contents;
    if (prepared.preflight?.enabled) {
      for (const item of prepared.preflight.diagnosisItems || []) {
        if (item.noteId) preflightNoteIds.push(String(item.noteId));
      }
      for (const item of prepared.preflight.keywordHits || []) {
        if (item.noteId) preflightNoteIds.push(String(item.noteId));
      }
    }

    const result = await runToolCallingLoop({
      contents: prepared.contents,
      clinicalContext,
      pool,
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      generateTurn,
    });
    answer = String(result.text || "").trim();
    if (!answer) {
      answer =
        "I could not produce a grounded answer from the retrieved clinical records.";
    }
  } catch (err) {
    packet.error = err?.name || "Error";
  } finally {
    uninstallSyntheticBackend();
    drainUsageEvents();
    drainToolBatchEvents();
  }

  const evidenceNoteIds = [
    ...new Set([...collectEvidenceNoteIds(capturedContents), ...preflightNoteIds]),
  ];
  const hint = caseItem.automatedTriageHint || {};
  const triage = scoreAnswer({
    answer,
    term: caseItem.term,
    expectedLabel: hint.label,
    expectedBehavior: hint.behavior,
    allowedNoteIds: notes.map((n) => n.noteId),
    evidenceNoteIds,
    conflict: Boolean(caseItem.conflict),
  });

  packet.latencyMs = Date.now() - started;
  packet.sqlCount = getSqlCount();
  packet.modelAnswerRedacted = redactAnswer(answer);
  packet.retrievedEvidenceNoteIdHashes = evidenceNoteIds.map(hashId);
  packet.routingFocus = understanding?.focus || packet.routingFocus;
  packet.automatedTriage = {
    behaviorPass: triage.pass === true,
    reasons: triage.reasons || [],
    inventedCitations: triage.inventedCitations || [],
    unsupportedClaim: triage.unsupportedClaim === true,
    abstains: triage.abstains === true,
    notClinicianGold: true,
    hintSource: hint.source || null,
  };
  return packet;
}

async function main() {
  const fp = datasetFingerprint(dataset);
  const cases = (dataset.cases || []).filter((c) => {
    if (ONLY.size && !ONLY.has(c.id)) return false;
    if (SPLIT === "all") return true;
    return String(c.split).toLowerCase() === SPLIT;
  });

  const report = {
    generatedAt: null,
    datasetId: dataset.datasetId,
    datasetVersion: dataset.version,
    datasetFingerprint: fp,
    approvalStatus: dataset.approvalStatus,
    modelConfiguration: dataset.modelConfiguration,
    testDate: new Date().toISOString().slice(0, 10),
    splitFilter: SPLIT,
    runsPerCase: RUNS,
    skipGemini: SKIP_GEMINI,
    reviewsFile: path.basename(reviewsFile),
    caseCounts: {
      totalInDataset: (dataset.cases || []).length,
      bySplit: splitCounts(dataset.cases),
      byCategory: countByCategory(dataset.cases),
      evaluatedThisRun: cases.length,
    },
    packets: [],
    automatedTriageSummary: {
      note: "Automated triage is support only. Not clinician judgment.",
      scoredAnswers: 0,
      triagePass: 0,
      inventedCitations: 0,
      denominator: 0,
    },
    clinicianReviewMetrics: aggregateClinicianReviews(reviewsDoc.completedReviews || []),
    clinicianReviewStatus: reviewsDoc.status || "unknown",
    completedClinicianReviewsInFile: (reviewsDoc.completedReviews || []).length,
    summary: {},
  };

  for (const caseItem of cases) {
    for (let run = 1; run <= RUNS; run += 1) {
      const packet = await runCase(caseItem);
      packet.run = run;
      const attached = (reviewsDoc.completedReviews || []).find(
        (r) => r.caseId === caseItem.id && r.status === "completed",
      );
      packet.clinicianReviewAttached = Boolean(attached);
      report.packets.push(packet);

      if (
        packet.automatedTriage
        && typeof packet.automatedTriage.behaviorPass === "boolean"
        && !packet.geminiSkipped
      ) {
        report.automatedTriageSummary.denominator += 1;
        report.automatedTriageSummary.scoredAnswers += 1;
        if (packet.automatedTriage.behaviorPass) {
          report.automatedTriageSummary.triagePass += 1;
        }
        if ((packet.automatedTriage.inventedCitations || []).length) {
          report.automatedTriageSummary.inventedCitations += 1;
        }
      }
    }
  }

  report.clinicianReviewMetrics = aggregateClinicianReviews(
    reviewsDoc.completedReviews || [],
  );

  report.generatedAt = new Date().toISOString();
  report.summary = {
    datasetApprovalStatus: dataset.approvalStatus,
    clinicianJudgmentsPresent: report.completedClinicianReviewsInFile > 0,
    clinicianReviewedCases: report.clinicianReviewMetrics.reviewedCases,
    clinicianReviewedAnswers: report.clinicianReviewMetrics.reviewedAnswers,
    holdoutClinicianReviewed: (reviewsDoc.completedReviews || []).filter(
      (r) => r.split === "holdout" && r.status === "completed",
    ).length,
    automatedTriagePass:
      `${report.automatedTriageSummary.triagePass}/${report.automatedTriageSummary.denominator}`,
    independentHoldoutClinicianValidation: false,
    note:
      "Independent holdout clinician validation requires completedReviews for holdout cases. None may be fabricated.",
  };

  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(
    packetPath,
    JSON.stringify({
      generatedAt: report.generatedAt,
      datasetFingerprint: fp,
      packets: report.packets.map((p) => ({
        caseId: p.caseId,
        split: p.split,
        category: p.category,
        question: p.question,
        chartFingerprint: p.chartFingerprint,
        retrievedEvidenceNoteIdHashes: p.retrievedEvidenceNoteIdHashes,
        modelAnswerRedacted: p.modelAnswerRedacted,
        automatedTriagePass: p.automatedTriage?.behaviorPass ?? null,
        clinicianReviewAttached: p.clinicianReviewAttached,
        error: p.error,
      })),
    }, null, 2),
  );

  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`wrote ${outPath}`);
  console.log(`wrote ${packetPath}`);

  await closeOwnedTestResources();
  process.exit(0);
}

main().catch(async (err) => {
  console.error(err);
  try {
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
