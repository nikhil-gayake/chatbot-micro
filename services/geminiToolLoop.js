// =====================================================
// GEMINI READ-ONLY TOOL-CALLING LOOP
// =====================================================
// Backend validates and executes tools. Gemini never talks to SQL/Redis.

require("./tools/readOnlyClinicalTools");

const {
  MAX_TOOL_ROUNDS,
  MAX_TOOL_CALLS,
  getGeminiFunctionDeclarations,
  executeTool,
} = require("./toolRegistry");
const { runChatEngineWithTools } = require("./aiChatEngine");
const { logInfo, logError } = require("../utils/safeLog");
const { SYSTEM_IDENTITY } = require("../prompts/systemPrompt");
const { truncateHistoryForPrompt } = require("../utils/conversationHistory");
const { summariesStillCurrent } = require("./vector/clinicalSummaryRagService");
const {
  evidenceTraceEnabled,
  beginRequest,
  runTraced,
  beginCall,
  runCall,
} = require("./evidenceDiagnostics");
const {
  understandClinicalQuestion,
} = require("./clinicalQuestionUnderstanding");
const {
  runClinicalEvidencePreflight,
  seedConversationWithPreflight,
  preflightGuidanceBlock,
} = require("./clinicalEvidencePreflight");

const DEFAULT_TIMEOUT_MS = Number(process.env.GEMINI_TOOL_TIMEOUT_MS) || 45000;
// The pool allows 10 connections. One request keeps 4 so other requests can still query.
const TOOL_PARALLEL_LIMIT = 4;

const batchEvents = [];

function noteBatch(event) {
  if (process.env.GEMINI_USAGE_TRACE !== "1") return;
  if (batchEvents.length > 40) batchEvents.shift();
  batchEvents.push(event);
}

function drainToolBatchEvents() {
  return batchEvents.splice(0, batchEvents.length);
}

function cloneData(value) {
  if (value == null || typeof value !== "object") return value;
  return JSON.parse(JSON.stringify(value));
}

function stableArgs(args) {
  const clean = {};
  const source = args && typeof args === "object" ? args : {};
  for (const key of Object.keys(source).sort()) {
    if (
      key === "patientId" ||
      key === "patient_id" ||
      key === "practiceId" ||
      key === "practice_id" ||
      key === "actorId" ||
      key === "userId" ||
      key === "epoch" ||
      key === "contextEpoch"
    ) {
      continue;
    }
    clean[key] = source[key];
  }
  return clean;
}

function duplicateKey(name, args) {
  return `${name}\n${JSON.stringify(stableArgs(args))}`;
}

function runWithLimit(limit, factories) {
  const results = new Array(factories.length);
  let cursor = 0;
  const workers = Math.min(limit, factories.length) || 0;
  const worker = async () => {
    while (cursor < factories.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await factories[index]();
    }
  };
  return Promise.all(Array.from({ length: workers }, () => worker())).then(() => results);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}_TIMEOUT`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function buildToolSystemPreamble({
  clinicalContext,
  history,
  clinicalUnderstanding = null,
  preflight = null,
}) {
  const understanding =
    clinicalUnderstanding ||
    understandClinicalQuestion("", { hasSelectedPatient: true });

  const budgeted = truncateHistoryForPrompt(history || [], {
    maxMessages: 8,
    maxItemChars: 500,
  });
  const historyBlock = budgeted.length
    ? budgeted.map((m) => `${m.role}: ${m.content}`).join("\n")
    : "(none)";

  const preferred =
    Array.isArray(understanding.preferredTools) &&
    understanding.preferredTools.length
      ? understanding.preferredTools.join(", ")
      : "(any read-only clinical tool)";

  const preflightBlock = preflightGuidanceBlock(preflight);

  return `${SYSTEM_IDENTITY}

==================================================
TASK: CLINICAL Q&A WITH READ-ONLY TOOLS
==================================================

You answer the doctor's clinical question using only retrieved tool evidence
and the trusted session context below. You may call read-only tools when needed.

DETECTED FOCUS: ${understanding.primaryFocus || "medical_history"}
PREFERRED TOOLS (try these first): ${preferred}
SOURCE GUIDANCE: ${understanding.sourceGuidance || "Use only retrieved clinical records."}
${preflightBlock}
RULES:
- Never invent clinical facts, citations, or note content.
- If a tool returns found:false or empty evidence, say the information was
  not found in the retrieved records.
- If a clinical retrieval tool fails, say the chart evidence could not be
  verified for this request; do not substitute a patient-specific guess.
- Cite the note ID and date of service for each claim drawn from a note-summary
  passage. Say "saved note summary" so historical documentation is clear.
- A medication or allergy mentioned in a saved note is documented history;
  do not present it as the current structured medication or allergy list.
- Distinguish originalTranscript vs generatedSummary when citing notes.
- Do not claim write actions or change clinical records.
- Patient/practice identity is fixed by the session — do not ask tools for
  a different patient or practice (those arguments are ignored).
- If you need several independent read-only evidence sources, request those
  function calls together in one response. Do not call every tool. After the
  results come back, you may request another tool when the evidence is still
  insufficient.
- A keyword hit or search-token expansion is only a mention. It is not proof
  of a current diagnosis. Read the original passage text and any
  mentionContext hint before answering.
- Distinguish confirmed, explicitly denied, ruled out, suspected or uncertain,
  family history only, historical, screening or monitoring, incidental
  mention, and not documented. Do not convert family history, screening,
  negation, or concatenated incidental text into a confirmed diagnosis.
- Diagnosis/medication section extractors return structured lines only. Before
  affirming a present diagnosis—or concluding there is no conflict—also run a
  keyword or hybrid search for the condition term so denials, family history,
  historical mentions, and incidental text are considered.
- When notes conflict, report the conflict with citations instead of silently
  collapsing them. If evidence is insufficient, abstain.
- When orchestrator preflight tool results are already present in this
  conversation, treat them as retrieved evidence. Do not ignore keyword denials,
  family history, historical, or incidental hits in favor of assessment lines alone.

TRUSTED SESSION SCOPE (server-authorized):
- actorId: ${clinicalContext.actorId}
- practiceId: ${clinicalContext.practiceId}
- patientId: ${clinicalContext.patientId}
- encounterId: ${clinicalContext.encounterId || "null"}
- epoch: ${clinicalContext.epoch}

RECENT CHAT (budgeted):
${historyBlock}
`;
}

/**
 * Multi-round tool loop with hard caps.
 * @param {object} opts
 * @param {Function} [opts.generateTurn] - injectable for tests
 */
async function runToolCallingLoop({
  contents,
  clinicalContext,
  pool,
  authorizedPatientData = null,
  expectedEpoch = null,
  assertContextActive = null,
  generateTurn = null,
  maxRounds = MAX_TOOL_ROUNDS,
  maxCalls = MAX_TOOL_CALLS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  _evidenceTraced = false,
} = {}) {
  if (evidenceTraceEnabled() && !_evidenceTraced) {
    const bucket = beginRequest();
    const result = await runTraced(bucket, () => runToolCallingLoop({
      contents,
      clinicalContext,
      pool,
      authorizedPatientData,
      expectedEpoch,
      assertContextActive,
      generateTurn,
      maxRounds,
      maxCalls,
      timeoutMs,
      _evidenceTraced: true,
    }));
    result.retrievalTrace = bucket.calls.map((call) => ({
      tool: call.tool,
      method: call.method,
      durationMs: call.durationMs,
      candidates: call.candidates,
      accepted: call.accepted,
      rejected: call.rejected,
    }));
    logInfo("tools.loop.retrieval", { calls: result.retrievalTrace });
    return result;
  }

  const declarations = getGeminiFunctionDeclarations();
  const runtime = {
    clinicalContext,
    pool,
    authorizedPatientData,
    expectedEpoch,
    assertContextActive,
  };

  const turn =
    generateTurn ||
    (async ({ contents: c, allowTools }) =>
      runChatEngineWithTools({
        contents: c,
        functionDeclarations: allowTools ? declarations : null,
      }));

  let rounds = 0;
  let totalCalls = 0;
  let parallelBatches = 0;
  const summaryReferences = [];
  const usedToolNames = [];
  const evidenceTrace = [];
  const conversation = Array.isArray(contents) ? [...contents] : [];

  while (rounds < maxRounds) {
    rounds += 1;
    const allowTools = totalCalls < maxCalls;

    let response;
    try {
      response = await withTimeout(
        turn({ contents: conversation, allowTools }),
        timeoutMs,
        "GEMINI_TOOL_ROUND",
      );
    } catch (err) {
      logError("tools.loop.round", err, {
        rounds,
        totalCalls,
      });
      throw err;
    }

    const calls = Array.isArray(response?.functionCalls)
      ? response.functionCalls
      : [];

    if (!calls.length) {
      logInfo("tools.loop.complete", {
        rounds,
        toolCallCount: totalCalls,
        ok: true,
      });
      return {
        text: String(response?.text || "").trim(),
        toolCallCount: totalCalls,
        rounds,
        parallelBatches,
        summaryReferences,
        usedToolNames,
        evidenceTrace,
      };
    }

    if (response.modelContent) {
      conversation.push(response.modelContent);
    } else {
      conversation.push({
        role: "model",
        parts: calls.map((fc) => ({
          functionCall: {
            name: fc.name,
            args: fc.args && typeof fc.args === "object" ? cloneData(fc.args) : {},
            ...(fc.id ? { id: fc.id } : {}),
          },
        })),
      });
    }

    const accepted = [];
    const responseParts = new Array(calls.length);
    calls.forEach((fc, index) => {
      if (totalCalls >= maxCalls) {
        responseParts[index] = functionResponsePart(fc, {
          ok: false,
          error: "Maximum tool calls exceeded for this request",
        });
        return;
      }
      totalCalls += 1;
      usedToolNames.push(fc.name || "unknown");
      accepted.push({ fc, index, args: cloneData(fc.args) || {} });
    });

    const startedBatch = Date.now();
    const shared = new Map();
    await runWithLimit(TOOL_PARALLEL_LIMIT, accepted.map((item) => () => {
      const key = duplicateKey(item.fc.name || "unknown", item.args);
      let pending = shared.get(key);
      if (!pending) {
        const call = beginCall(item.fc.name || "unknown");
        const started = Date.now();
        const invoke = () => withTimeout(
          executeTool(item.fc.name, item.args, runtime),
          timeoutMs,
          "TOOL_EXECUTE",
        ).catch((err) => ({
          ok: false,
          toolName: item.fc.name || "unknown",
          error: err.message || "Tool execution failed",
        })).finally(() => {
          if (call) call.durationMs = Date.now() - started;
        });
        pending = runCall(call, invoke);
        shared.set(key, pending);
      }
      return pending.then((exec) => {
        responseParts[item.index] = functionResponsePart(item.fc, exec);
      });
    }));

    if (accepted.length > 1) parallelBatches += 1;
    for (const item of accepted) {
      const part = responseParts[item.index];
      const trace = evidenceTraceFromResponse(item.fc.name, part);
      evidenceTrace.push(trace);
      if (evidenceTraceEnabled()) logInfo("tools.loop.evidence", trace);
    }
    const batchWallMs = Date.now() - startedBatch;
    noteBatch({
      size: accepted.length,
      unique: shared.size,
      wallMs: batchWallMs,
      tools: accepted.map((item) => item.fc.name || "unknown"),
    });
    logInfo("tools.loop.batch", {
      size: accepted.length,
      unique: shared.size,
      wallMs: batchWallMs,
      parallel: accepted.length > 1,
    });

    for (const part of responseParts) {
      const output = part?.functionResponse?.response?.output;
      if (part?.functionResponse?.name !== "search_clinical_summaries_hybrid") continue;
      for (const passage of output?.passages || []) {
        summaryReferences.push({
          noteId: passage.noteId,
          transcriptionId: passage.transcriptionId,
          sourceVersion: passage.sourceVersion,
          passageIndex: passage.passageIndex,
          passage: passage.passage,
        });
      }
    }

    conversation.push({ role: "user", parts: responseParts });
  }

  // Caps hit — one final synthesis without tools
  let finalResponse;
  try {
    finalResponse = await withTimeout(
      turn({ contents: conversation, allowTools: false }),
      timeoutMs,
      "GEMINI_TOOL_FINAL",
    );
  } catch (err) {
    logError("tools.loop.final", err, { rounds, totalCalls });
    throw err;
  }

  logInfo("tools.loop.complete", {
    rounds,
    toolCallCount: totalCalls,
    ok: true,
    capped: true,
  });

  return {
    text: String(finalResponse?.text || "").trim(),
    toolCallCount: totalCalls,
    rounds,
    parallelBatches,
    summaryReferences,
    usedToolNames,
    evidenceTrace,
  };
}

function evidenceTraceFromResponse(toolName, part) {
  const body = part?.functionResponse?.response || {};
  const output = body.output && typeof body.output === "object" ? body.output : null;
  const list = output?.passages || output?.results || output?.items || output?.evidence || [];
  const rows = Array.isArray(list) ? list : [];
  return {
    tool: toolName || "unknown",
    ok: !body.error,
    found: Boolean(output?.found),
    accepted: rows.length,
    withSourceId: rows.filter((row) => row?.noteId || row?.encounterId || row?.evidenceId).length,
    candidateCount: output?.candidateCount ?? output?.passageCount ?? output?.scannedNotes ?? null,
    method: output?.source || output?.algorithm || null,
  };
}

function functionResponsePart(fc, exec) {
  const name = fc?.name || "unknown";
  return {
    functionResponse: {
      name,
      ...(fc?.id ? { id: fc.id } : {}),
      response: exec?.ok
        ? { output: cloneData(exec.result) }
        : { error: exec?.error || "Tool execution failed" },
    },
  };
}

/**
 * CLINICAL_QA path using read-only tools. Falls back caller-side on throw.
 */
/**
 * Build CLINICAL_QA contents with optional deterministic evidence preflight.
 * Shared by production CLINICAL_QA and the live evaluation harness.
 */
async function prepareClinicalQaContents({
  prompt,
  history = [],
  clinicalContext,
  pool,
  patientData = null,
  expectedEpoch = null,
  assertContextActive = null,
  clinicalUnderstanding = null,
} = {}) {
  const understanding =
    clinicalUnderstanding ||
    understandClinicalQuestion(prompt, { hasSelectedPatient: true });

  const preflight = await runClinicalEvidencePreflight({
    query: prompt,
    clinicalContext,
    pool,
    authorizedPatientData: patientData,
    expectedEpoch,
    assertContextActive,
    understanding,
    history,
  });

  const preamble = buildToolSystemPreamble({
    clinicalContext,
    history,
    clinicalUnderstanding: understanding,
    preflight,
  });
  let contents = [
    {
      role: "user",
      parts: [
        {
          text: `${preamble}\n\nCLINICAL QUESTION:\n${String(prompt || "").trim()}`,
        },
      ],
    },
  ];
  contents = seedConversationWithPreflight(contents, preflight);

  return { understanding, preflight, contents };
}

async function runClinicalQaWithTools({
  prompt,
  history = [],
  clinicalContext,
  pool,
  patientData = null,
  expectedEpoch = null,
  assertContextActive = null,
  generateTurn = null,
  clinicalUnderstanding = null,
  onSummaryEvidence = null,
} = {}) {
  const prepared = await prepareClinicalQaContents({
    prompt,
    history,
    clinicalContext,
    pool,
    patientData,
    expectedEpoch,
    assertContextActive,
    clinicalUnderstanding,
  });

  const result = await runToolCallingLoop({
    contents: prepared.contents,
    clinicalContext,
    pool,
    authorizedPatientData: patientData,
    expectedEpoch,
    assertContextActive,
    generateTurn,
  });

  if (prepared.preflight?.enabled) {
    for (const name of prepared.preflight.tools || []) {
      if (!result.usedToolNames.includes(name)) {
        result.usedToolNames.unshift(name);
      }
    }
    result.preflight = {
      enabled: true,
      term: prepared.preflight.term,
      conflictSignalCount: prepared.preflight.conflictSignals.length,
      diagnosisItemCount: prepared.preflight.diagnosisItems.length,
      keywordHitCount: prepared.preflight.keywordHits.length,
    };
  }

  try {
    if (!await summariesStillCurrent(pool, clinicalContext, result.summaryReferences)) {
      return "The chart changed while I was answering. Please ask again so I can use the current note.";
    }
  } catch {
    return "I could not verify the current note after retrieval. Please try again.";
  }

  if (!result.text) {
    return (
      "I could not produce a grounded answer from the retrieved clinical records. " +
      "Please try rephrasing the question."
    );
  }

  if (typeof onSummaryEvidence === "function") {
    onSummaryEvidence(result.summaryReferences, result.usedToolNames);
  }

  return result.text;
}

module.exports = {
  runToolCallingLoop,
  runClinicalQaWithTools,
  prepareClinicalQaContents,
  buildToolSystemPreamble,
  drainToolBatchEvents,
  TOOL_PARALLEL_LIMIT,
  MAX_TOOL_ROUNDS,
  MAX_TOOL_CALLS,
};
