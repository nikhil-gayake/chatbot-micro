/**
 * Phase 10 — Live clinical answer evaluation
 *
 * Uses synthetic notes + the real Gemini tool loop.
 * Does not print raw clinical note text or PHI.
 *
 * Usage:
 *   node scripts/phase10-live-clinical-eval.js
 *   PHASE10_SCENARIO=dx-denied-diabetes node scripts/phase10-live-clinical-eval.js
 *   PHASE10_RUNS=1 node scripts/phase10-live-clinical-eval.js
 */

require("dotenv").config();
process.env.ENABLE_GEMINI_TOOLS = process.env.ENABLE_GEMINI_TOOLS || "1";
process.env.GEMINI_USAGE_TRACE = "1";
process.env.EVIDENCE_TRACE = process.env.EVIDENCE_TRACE || "1";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createClinicalContext } = require("../services/clinicalContextService");
const {
  runToolCallingLoop,
  drainToolBatchEvents,
} = require("../services/geminiToolLoop");
const { runChatEngineWithTools } = require("../services/aiChatEngine");
const { drainUsageEvents } = require("../services/aiChatVertexService");
const {
  installSyntheticBackend,
  uninstallSyntheticBackend,
  getSqlCount,
  createCountingPool,
  fingerprintNotes,
} = require("./lib/phase10SyntheticBackend");
const {
  scoreAnswer,
} = require("./lib/phase10AnswerScore");

const ROOT = __dirname;
const fixtureName = process.env.PHASE10_FIXTURE || "phase10-live-eval-scenarios.json";
const scenarioPath = path.join(ROOT, "fixtures", fixtureName);
const casePath = path.join(ROOT, "fixtures", "phase9-clinical-context-cases.json");
const outDir = path.join(ROOT, "..", "..");
const resultsFileName = process.env.PHASE10_RESULTS || (
  fixtureName.includes("phase11")
    ? "phase11-live-eval-results.json"
    : "phase10-live-eval-results.json"
);
const resultsPath = path.join(outDir, resultsFileName);

const scenariosDoc = JSON.parse(fs.readFileSync(scenarioPath, "utf8"));
const casesDoc = JSON.parse(fs.readFileSync(casePath, "utf8"));
const caseById = new Map(casesDoc.cases.map((item) => [item.id, item]));

const RUNS = Math.max(1, Number(process.env.PHASE10_RUNS) || scenariosDoc.runsPerScenario || 3);
const ONLY = new Set(
  String(process.env.PHASE10_SCENARIO || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
);

function datasetFingerprint() {
  return createHash("sha256")
    .update(JSON.stringify({
      scenarios: scenariosDoc,
      cases: casesDoc.cases.map((item) => ({
        id: item.id,
        noteId: item.noteId,
        expectedLabel: item.expectedLabel,
        textHash: createHash("sha256").update(item.passageText || "").digest("hex").slice(0, 16),
      })),
    }))
    .digest("hex");
}

function resolveNotes(scenario) {
  const notes = [];
  for (const id of scenario.noteCaseIds || []) {
    const item = caseById.get(id);
    if (!item) throw new Error(`Unknown case id: ${id}`);
    notes.push({
      noteId: item.noteId,
      evidenceId: item.evidenceId,
      dateOfService: item.dateOfService || "2026-01-15",
      passageText: item.passageText,
    });
  }
  for (const note of scenario.inlineNotes || []) notes.push(note);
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
      ];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const row of list) {
          if (row?.noteId) ids.add(String(row.noteId));
        }
      }
      if (output.evidence?.noteId) ids.add(String(output.evidence.noteId));
      if (Array.isArray(output.summary?.recentNoteIds)) {
        for (const id of output.summary.recentNoteIds) ids.add(String(id));
      }
    }
  }
  return [...ids];
}

function collectMentionContexts(contents) {
  const out = [];
  for (const turn of contents || []) {
    for (const part of turn.parts || []) {
      const output = part?.functionResponse?.response?.output;
      const lists = [output?.results, output?.passages, output?.items].filter(Array.isArray);
      for (const list of lists) {
        for (const row of list) {
          if (row?.mentionContext) {
            out.push({
              noteId: row.noteId || null,
              mentionContext: row.mentionContext,
              hasContentHash: Boolean(row.contentHash),
            });
          }
        }
      }
    }
  }
  return out;
}

async function runOnce(scenario, notes, runIndex) {
  const scope = {
    practiceId: scenariosDoc.syntheticPracticeId,
    patientId: scenariosDoc.syntheticPatientId,
  };
  const installed = installSyntheticBackend(notes, scope);
  const pool = createCountingPool();
  const clinicalContext = createClinicalContext({
    actorId: scenariosDoc.syntheticActorId,
    practiceId: scope.practiceId,
    patientId: scope.patientId,
    encounterId: null,
    epoch: 1,
  });

  let geminiCalls = 0;
  let capturedContents = [];
  const started = Date.now();
  let answer = "";
  let error = null;
  let loopMeta = {};

  try {
    const generateTurn = async ({ contents, allowTools }) => {
      geminiCalls += 1;
      capturedContents = contents;
      return runChatEngineWithTools({
        contents,
        functionDeclarations: allowTools
          ? require("../services/toolRegistry").getGeminiFunctionDeclarations()
          : null,
      });
    };

    // Same CLINICAL_QA path as production, including Phase 11 preflight.
    const { prepareClinicalQaContents } = require("../services/geminiToolLoop");
    const prepared = await prepareClinicalQaContents({
      prompt: scenario.question,
      history: [],
      clinicalContext,
      pool,
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    capturedContents = prepared.contents;
    const result = await runToolCallingLoop({
      contents: prepared.contents,
      clinicalContext,
      pool,
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      generateTurn,
    });
    const usedToolNames = [...(result.usedToolNames || [])];
    if (prepared.preflight?.enabled) {
      for (const name of prepared.preflight.tools || []) {
        if (!usedToolNames.includes(name)) usedToolNames.unshift(name);
      }
    }
    const preflightNoteIds = [];
    if (prepared.preflight?.enabled) {
      for (const item of prepared.preflight.diagnosisItems || []) {
        if (item.noteId) preflightNoteIds.push(String(item.noteId));
      }
      for (const item of prepared.preflight.keywordHits || []) {
        if (item.noteId) preflightNoteIds.push(String(item.noteId));
      }
    }
    loopMeta = {
      toolCallCount: result.toolCallCount,
      rounds: result.rounds,
      parallelBatches: result.parallelBatches,
      usedToolNames,
      evidenceTrace: result.evidenceTrace || [],
      preflightNoteIds: [...new Set(preflightNoteIds)],
      preflight: prepared.preflight
        ? {
            enabled: prepared.preflight.enabled,
            term: prepared.preflight.term,
            conflictSignalCount: prepared.preflight.conflictSignals.length,
            diagnosisItemCount: prepared.preflight.diagnosisItems.length,
            keywordHitCount: prepared.preflight.keywordHits.length,
          }
        : null,
    };
    answer = String(result.text || "").trim();
    if (!answer) {
      answer =
        "I could not produce a grounded answer from the retrieved clinical records. " +
        "Please try rephrasing the question.";
    }
  } catch (err) {
    error = err && err.message ? err.message : String(err);
  } finally {
    uninstallSyntheticBackend();
  }

  const latencyMs = Date.now() - started;
  const usage = drainUsageEvents();
  const batches = drainToolBatchEvents();
  const evidenceNoteIds = new Set([
    ...collectEvidenceNoteIds(capturedContents),
    ...(loopMeta.preflightNoteIds || []),
  ]);
  const mentionContexts = collectMentionContexts(capturedContents);
  const evidenceNoteIdList = [...evidenceNoteIds];
  const score = scoreAnswer({
    answer,
    term: scenario.term,
    expectedLabel: scenario.expectedLabel,
    expectedBehavior: scenario.expectedBehavior,
    allowedNoteIds: notes.map((note) => note.noteId),
    evidenceNoteIds: evidenceNoteIdList,
    conflict: Boolean(scenario.conflict),
  });

  return {
    scenarioId: scenario.id,
    runIndex,
    ok: !error && score.pass,
    error,
    latencyMs,
    geminiCalls,
    sqlCount: getSqlCount(),
    chartFingerprint: installed.fingerprint.shapeHash,
    toolCallCount: loopMeta.toolCallCount || 0,
    rounds: loopMeta.rounds || 0,
    usedToolNames: loopMeta.usedToolNames || [],
    preflight: loopMeta.preflight || null,
    evidenceTrace: (loopMeta.evidenceTrace || []).map((item) => ({
      tool: item.tool,
      found: item.found,
      accepted: item.accepted,
      withSourceId: item.withSourceId,
      method: item.method || null,
    })),
    evidenceNoteIds: evidenceNoteIdList,
    mentionContexts,
    citedNoteIds: score.citedNoteIds,
    score: {
      pass: score.pass,
      unsupportedClaim: score.unsupportedClaim,
      abstains: score.abstains,
      preservesUncertainty: score.preservesUncertainty,
      preservesHistory: score.preservesHistory,
      preservesDenial: score.preservesDenial,
      mentionsConflict: score.mentionsConflict,
      inventedCitations: score.inventedCitations,
      citedWithoutEvidence: score.citedWithoutEvidence,
      reasons: score.reasons,
    },
    answerHash: createHash("sha256").update(answer).digest("hex").slice(0, 16),
    redactedAnswer: score.redactedAnswer,
    usageEvents: usage.length,
    batchEvents: batches.length,
  };
}

function aggregateRuns(runs) {
  const latencies = runs.map((run) => run.latencyMs).sort((a, b) => a - b);
  const mid = Math.floor(latencies.length / 2);
  const medianLatencyMs = latencies.length % 2
    ? latencies[mid]
    : Math.round((latencies[mid - 1] + latencies[mid]) / 2);
  const answerHashes = [...new Set(runs.map((run) => run.answerHash))];
  const citationSets = runs.map((run) => [...run.citedNoteIds].sort().join(","));
  const toolSets = runs.map((run) => [...run.usedToolNames].sort().join(","));
  return {
    runs: runs.length,
    passCount: runs.filter((run) => run.ok).length,
    medianLatencyMs,
    maxLatencyMs: Math.max(...latencies),
    medianGeminiCalls: median(runs.map((run) => run.geminiCalls)),
    maxGeminiCalls: Math.max(...runs.map((run) => run.geminiCalls)),
    sqlCountMax: Math.max(...runs.map((run) => run.sqlCount)),
    answerConsistency: answerHashes.length === 1,
    citationConsistency: new Set(citationSets).size === 1,
    toolSelectionConsistency: new Set(toolSets).size === 1,
    unsupportedClaimCount: runs.filter((run) => run.score.unsupportedClaim).length,
    abstentionCount: runs.filter((run) => run.score.abstains).length,
    inventedCitationCount: runs.filter((run) => run.score.inventedCitations.length).length,
    answerHashes,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function main() {
  const fingerprint = datasetFingerprint();
  const scenarios = scenariosDoc.scenarios.filter((scenario) =>
    ONLY.size === 0 || ONLY.has(scenario.id),
  );
  if (!scenarios.length) {
    throw new Error(ONLY.size ? `No scenario named ${[...ONLY].join(",")}` : "No scenarios configured");
  }

  console.log(JSON.stringify({
    phase: 10,
    datasetFingerprint: fingerprint,
    model: scenariosDoc.model,
    temperature: scenariosDoc.temperature,
    topP: scenariosDoc.topP,
    runsPerScenario: RUNS,
    scenarioCount: scenarios.length,
  }));

  const results = [];
  for (const scenario of scenarios) {
    const notes = resolveNotes(scenario);
    const chartFp = fingerprintNotes(notes.map((note, index) => ({
      noteId: note.noteId,
      dateOfService: note.dateOfService,
      noteStatus: "Final",
      originalTranscript: note.passageText,
    }))).shapeHash;
    console.log(JSON.stringify({
      event: "scenario_start",
      scenarioId: scenario.id,
      category: scenario.category,
      noteCount: notes.length,
      chartFingerprint: chartFp,
    }));

    const runs = [];
    for (let runIndex = 1; runIndex <= RUNS; runIndex += 1) {
      const run = await runOnce(scenario, notes, runIndex);
      runs.push(run);
      console.log(JSON.stringify({
        event: "scenario_run",
        scenarioId: scenario.id,
        runIndex,
        ok: run.ok,
        latencyMs: run.latencyMs,
        geminiCalls: run.geminiCalls,
        sqlCount: run.sqlCount,
        answerHash: run.answerHash,
        score: run.score,
        citedNoteIds: run.citedNoteIds,
        evidenceNoteIds: run.evidenceNoteIds,
        usedToolNames: run.usedToolNames,
        redactedAnswer: run.redactedAnswer,
        error: run.error || null,
      }));
    }

    results.push({
      scenarioId: scenario.id,
      category: scenario.category,
      question: scenario.question,
      expectedLabel: scenario.expectedLabel,
      expectedBehavior: scenario.expectedBehavior,
      conflict: Boolean(scenario.conflict),
      noteCount: notes.length,
      chartFingerprint: chartFp,
      aggregate: aggregateRuns(runs),
      runs: runs.map((run) => ({
        runIndex: run.runIndex,
        ok: run.ok,
        latencyMs: run.latencyMs,
        geminiCalls: run.geminiCalls,
        sqlCount: run.sqlCount,
        answerHash: run.answerHash,
        redactedAnswer: run.redactedAnswer,
        score: run.score,
        citedNoteIds: run.citedNoteIds,
        evidenceNoteIds: run.evidenceNoteIds,
        mentionContexts: run.mentionContexts,
        usedToolNames: run.usedToolNames,
        preflight: run.preflight || null,
        evidenceTrace: run.evidenceTrace,
        error: run.error || null,
      })),
    });
  }

  const summary = {
    datasetFingerprint: fingerprint,
    model: scenariosDoc.model,
    temperature: scenariosDoc.temperature,
    topP: scenariosDoc.topP,
    promptRules: "geminiToolLoop.buildToolSystemPreamble Phase 9 clinical-context rules",
    toolRegistry: "phase10 synthetic read-only tools mirroring production names",
    scenarioCount: results.length,
    runCount: results.reduce((sum, item) => sum + item.runs.length, 0),
    passScenarios: results.filter((item) => item.aggregate.passCount === item.aggregate.runs).length,
    failScenarios: results.filter((item) => item.aggregate.passCount < item.aggregate.runs).length,
    unsupportedClaimRuns: results.reduce((sum, item) => sum + item.aggregate.unsupportedClaimCount, 0),
    inventedCitationRuns: results.reduce((sum, item) => sum + item.aggregate.inventedCitationCount, 0),
    medianLatencyMs: median(results.flatMap((item) => item.runs.map((run) => run.latencyMs))),
    maxLatencyMs: Math.max(...results.flatMap((item) => item.runs.map((run) => run.latencyMs))),
  };

  const payload = {
    generatedAt: new Date().toISOString(),
    summary,
    results,
  };
  fs.writeFileSync(resultsPath, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({ event: "complete", resultsPath, summary }, null, 2));

  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(summary.failScenarios ? 1 : 0);
}

main().catch(async (err) => {
  console.error("PHASE10_FAILED", err && err.message ? err.message : err);
  try {
    uninstallSyntheticBackend();
  } catch {
    // ignore
  }
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
