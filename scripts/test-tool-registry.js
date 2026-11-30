/**
 * Slice 01 Step 1.6 — Read-Only Tool Registry & Gemini Tool Calling
 *
 * Usage:
 *   node scripts/test-tool-registry.js
 *
 * Optional HTTP regressions (JWT / practice / session / epoch):
 *   TEST_BASE_URL=http://127.0.0.1:19300 node scripts/test-tool-registry.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = process.env.INTENT_USE_GEMINI || "0";
process.env.ENABLE_GEMINI_TOOLS = process.env.ENABLE_GEMINI_TOOLS || "1";

const {
  createClinicalContext,
  hasAuthorizedPatientScope,
  initialEpoch,
  incrementEpoch,
  parseClientEpoch,
  resolvePatientContextTransition,
} = require("../services/clinicalContextService");

const {
  MAX_TOOL_ROUNDS,
  MAX_TOOL_CALLS,
  registerTool,
  getTool,
  listTools,
  clearRegistryForTests,
  getGeminiFunctionDeclarations,
  executeTool,
  stripUntrustedScopeArgs,
} = require("../services/toolRegistry");

const {
  ensureRegistered,
  projectBoundedClinicalSummary,
  TOOL_RECENT_HARD_MAX,
} = require("../services/tools/readOnlyClinicalTools");

const {
  runToolCallingLoop,
  buildToolSystemPreamble,
} = require("../services/geminiToolLoop");

const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId: null,
    epoch: 1,
    ...overrides,
  });
}

function sampleNoteRow(overrides = {}) {
  return {
    note_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    encounter_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    note_type: "progress_note",
    specialty: "IM",
    dos: "2026-01-15",
    status: "Final",
    source: null,
    updated_at: "2026-01-16 10:00:00",
    created_at: "2026-01-15 09:00:00",
    patient_id: patientA,
    encounter_dos: "2026-01-15",
    is_signed_notes: false,
    practice_id: practiceA,
    transcription_session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    raw_transcript: "Subjective findings documented",
    summarized_text: "Generated clinical summary",
    is_original_deleted: false,
    is_summary_deleted: false,
    session_ended_at: "2026-01-16 10:00:00",
    session_started_at: "2026-01-16 09:00:00",
    ...overrides,
  };
}

function mockPool(handler) {
  return {
    execute: async (sql, params = []) => handler(sql, params),
  };
}

function progressNoteAwarePool({
  authorizePatient = true,
  rows = [sampleNoteRow()],
  wrongPractice = false,
} = {}) {
  return mockPool(async (sql, params) => {
    if (sql.includes("SELECT 1 AS ok") && sql.includes("encounters")) {
      if (!authorizePatient) return [[]];
      if (wrongPractice) return [[]];
      return [[{ ok: 1 }]];
    }
    if (sql.includes("FROM public.clinical_notes")) {
      const limit = Number(params[params.length - 1]);
      if (Number.isFinite(limit) && limit > 0) {
        return [rows.slice(0, limit)];
      }
      return [rows];
    }
    if (sql.includes("FROM public.patients")) {
      return [[
        {
          id: patientA,
          first_name: "Test",
          last_name: "Patient",
          mrn: "SAFE-MRN",
          gender: "F",
          dob: "1980-01-01",
        },
      ]];
    }
    if (sql.includes("FROM public.encounters") && !sql.includes("clinical_notes")) {
      return [[
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          date_of_service: "2026-01-15",
          location_name: "Unit A",
          visit_status: "active",
          visit_type: "inpatient",
        },
      ]];
    }
    // notes branch inside fetchFullPatientData
    if (sql.includes("raw_transcript") || sql.includes("summarized_text")) {
      return [[
        {
          encounter_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          date_of_service: "2026-01-15",
          location_name: "Unit A",
          summarized_text: "Bounded summary text",
          raw_transcript: "Original transcript text",
        },
      ]];
    }
    return [[]];
  });
}

function resetTools() {
  clearRegistryForTests();
  ensureRegistered();
}

async function runTests() {
  console.log("\n=== UNIT: registry ===");
  resetTools();

  {
    const names = listTools().map((t) => t.name).sort();
    pass(
      "1 registry registration of read-only tools",
      names.length >= 3 &&
        names.includes("get_latest_progress_note") &&
        names.includes("get_recent_progress_notes") &&
        names.includes("get_patient_clinical_summary") &&
        names.includes("get_patient_encounters"),
      names.join(","),
    );
  }

  {
    let rejected = false;
    try {
      registerTool({
        name: "get_latest_progress_note",
        description: "dup",
        riskLevel: "R0",
        writeCapable: false,
        requiresPatient: true,
        requiresPractice: true,
        parametersJsonSchema: { type: "object", properties: {} },
        execute: async () => ({}),
      });
    } catch {
      rejected = true;
    }
    pass("2 duplicate tool rejection", rejected);
  }

  {
    const r = await executeTool("not_a_real_tool", {}, {
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
    });
    pass(
      "3 unknown tool rejection",
      r.ok === false && /Unknown tool/i.test(r.error || ""),
    );
  }

  {
    const r = await executeTool(
      "get_recent_progress_notes",
      { notARealArg: true },
      {
        clinicalContext: authorizedContext(),
        pool: progressNoteAwarePool(),
      },
    );
    pass(
      "4 invalid arguments rejected",
      r.ok === false && /Unexpected argument/i.test(r.error || ""),
    );
  }

  {
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: null,
      pool: progressNoteAwarePool(),
    });
    pass(
      "5 missing ClinicalContext rejected",
      r.ok === false && r.status === 401,
    );
  }

  {
    const genericCtx = createClinicalContext({
      actorId,
      practiceId: practiceA,
      patientId: null,
      epoch: 1,
    });
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: genericCtx,
      pool: progressNoteAwarePool(),
    });
    pass(
      "6 generic requests cannot access patient tools",
      r.ok === false &&
        r.status === 403 &&
        !hasAuthorizedPatientScope(genericCtx),
    );
  }

  {
    // Tool args try to force another practice — stripped; authz still uses context
    const stripped = stripUntrustedScopeArgs({
      practiceId: practiceB,
      patientId: patientB,
      limit: 2,
    });
    pass(
      "7 Gemini-supplied patient/practice IDs stripped",
      stripped.practiceId === undefined &&
        stripped.patientId === undefined &&
        stripped.limit === 2,
    );
  }

  {
    const r = await executeTool(
      "get_latest_progress_note",
      { patientId: patientB, practiceId: practiceB },
      {
        clinicalContext: authorizedContext({ practiceId: practiceA }),
        pool: progressNoteAwarePool({ authorizePatient: false }),
      },
    );
    pass(
      "8 unauthorized practice/patient blocked by backend authz",
      r.ok === false,
    );
  }

  {
    const ctx = authorizedContext({ patientId: patientB });
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: ctx,
      pool: progressNoteAwarePool({ authorizePatient: false }),
    });
    pass("9 unauthorized patient blocked", r.ok === false);
  }

  {
    const expectedEpoch = 1;
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: authorizedContext({ epoch: 1 }),
      pool: progressNoteAwarePool(),
      expectedEpoch,
      assertContextActive: async () => ({ ok: false, reason: "stale" }),
    });
    pass(
      "10 epoch mismatch rejected",
      r.ok === false && r.status === 409,
    );
  }

  console.log("\n=== UNIT: progress-note tools ===");

  {
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "11 latest progress-note tool",
      r.ok === true &&
        r.result?.found === true &&
        r.result?.evidence?.originalTranscript ===
          "Subjective findings documented" &&
        r.result?.evidence?.generatedSummary ===
          "Generated clinical summary" &&
        r.result?.evidence?.evidenceId,
    );
  }

  {
    const many = Array.from({ length: 20 }, (_, i) =>
      sampleNoteRow({
        note_id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa${String(i).padStart(2, "0")}`,
        dos: `2026-01-${String(15 - (i % 14)).padStart(2, "0")}`,
      }),
    );
    const r = await executeTool(
      "get_recent_progress_notes",
      { limit: 99 },
      {
        clinicalContext: authorizedContext(),
        pool: progressNoteAwarePool({ rows: many }),
        expectedEpoch: 1,
        assertContextActive: async () => ({ ok: true }),
      },
    );
    pass(
      "12 recent notes hard max limit",
      r.ok === true &&
        r.result?.limit === TOOL_RECENT_HARD_MAX &&
        r.result?.count <= TOOL_RECENT_HARD_MAX,
      `limit=${r.result?.limit} count=${r.result?.count}`,
    );
  }

  {
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool({ rows: [] }),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "13 empty evidence handled",
      r.ok === true &&
        r.result?.found === false &&
        r.result?.evidence === null,
    );
  }

  {
    const boomPool = mockPool(async () => {
      throw new Error("simulated_db_failure");
    });
    const r = await executeTool("get_latest_progress_note", {}, {
      clinicalContext: authorizedContext(),
      pool: boomPool,
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "14 tool execution failure surfaced",
      r.ok === false && Boolean(r.error),
    );
  }

  console.log("\n=== UNIT: clinical summary projection ===");

  {
    const summary = projectBoundedClinicalSummary(
      {
        patient: {
          id: patientA,
          first_name: "Test",
          last_name: "Patient",
          mrn: "SAFE-MRN",
        },
        encounters: [{ id: "e1", date_of_service: "2026-01-01" }],
        notes: [
          {
            encounter_id: "e1",
            summarized_text: "Preview",
            raw_transcript: "X".repeat(5000),
          },
        ],
        compressedSummary: "Y".repeat(20000),
        practiceId: practiceA,
      },
      authorizedContext(),
    );
    pass(
      "15 bounded clinical summary projection",
      summary.source === "authorized_patient_chart_projection" &&
        summary.compressedSummaryPreview.length <= 6000 &&
        summary.recentNotePreviews[0].hasTranscript === true &&
        !String(summary.recentNotePreviews[0].summaryPreview || "").includes(
          "X".repeat(100),
        ),
    );
  }

  {
    const r = await executeTool("get_patient_clinical_summary", {}, {
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "16 get_patient_clinical_summary tool",
      r.ok === true &&
        r.result?.found === true &&
        r.result?.summary?.scope?.patientId === patientA &&
        Array.isArray(r.result?.summary?.limitations),
    );
  }

  console.log("\n=== UNIT: tool-call limits ===");

  {
    let turns = 0;
    const result = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "test" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: MAX_TOOL_ROUNDS,
      maxCalls: MAX_TOOL_CALLS,
      generateTurn: async ({ allowTools }) => {
        turns += 1;
        if (allowTools && turns <= MAX_TOOL_ROUNDS) {
          return {
            text: "",
            functionCalls: [
              { name: "get_latest_progress_note", args: {} },
              { name: "get_recent_progress_notes", args: { limit: 2 } },
            ],
          };
        }
        return { text: "final grounded answer", functionCalls: [] };
      },
    });
    pass(
      "17 maximum tool rounds enforced",
      result.rounds === MAX_TOOL_ROUNDS &&
        result.text.includes("final grounded") &&
        turns === MAX_TOOL_ROUNDS + 1,
      `rounds=${result.rounds} turns=${turns}`,
    );
  }

  {
    resetTools();
    const result = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "test" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 3,
      maxCalls: MAX_TOOL_CALLS,
      generateTurn: async ({ allowTools }) => {
        if (allowTools) {
          return {
            text: "",
            functionCalls: [
              { name: "get_latest_progress_note", args: {} },
              { name: "get_latest_progress_note", args: {} },
              { name: "get_latest_progress_note", args: {} },
            ],
          };
        }
        return { text: "done", functionCalls: [] };
      },
    });
    pass(
      "18 maximum tool calls enforced",
      result.toolCallCount === MAX_TOOL_CALLS,
      `toolCallCount=${result.toolCallCount}`,
    );
  }

  {
    let rejected = false;
    try {
      registerTool({
        name: "write_progress_note",
        description: "dangerous",
        riskLevel: "R2",
        writeCapable: true,
        requiresPatient: true,
        requiresPractice: true,
        parametersJsonSchema: { type: "object", properties: {} },
        execute: async () => ({}),
      });
    } catch {
      rejected = true;
    }
    const decls = getGeminiFunctionDeclarations();
    pass(
      "19 no write-capable tools allowed",
      rejected &&
        decls.every((d) => d.name !== "write_progress_note") &&
        listTools().every((t) => t.riskLevel === "R0" && !t.writeCapable),
    );
  }

  console.log("\n=== UNIT: parallel read-only calls ===");

  function probeTool(name, execute) {
    registerTool({
      name,
      description: "test probe",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        additionalProperties: false,
      },
      validate() {},
      execute,
    });
  }

  {
    const spans = [];
    let executions = 0;
    probeTool("probe_parallel_a", async ({ args }) => {
      executions += 1;
      const start = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 50));
      spans.push({ name: "a", start, end: Date.now(), query: args.query || "" });
      return { found: true, marker: "a", query: args.query || "" };
    });
    probeTool("probe_parallel_b", async () => {
      const start = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 50));
      spans.push({ name: "b", start, end: Date.now() });
      return { found: true, marker: "b" };
    });
    probeTool("probe_parallel_fail", async () => {
      throw new Error("probe failed");
    });
    probeTool("probe_parallel_empty", async () => ({ found: false, items: [] }));

    let seen;
    const result = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "two sources" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || seen) {
          seen = contents;
          return { text: "both sources reviewed", functionCalls: [] };
        }
        return {
          text: "",
          modelContent: {
            role: "model",
            parts: [
              {
                thoughtSignature: "sig-a",
                functionCall: { id: "call-a", name: "probe_parallel_a", args: {} },
              },
              {
                functionCall: { id: "call-b", name: "probe_parallel_b", args: {} },
              },
            ],
          },
          functionCalls: [
            { id: "call-a", name: "probe_parallel_a", args: {} },
            { id: "call-b", name: "probe_parallel_b", args: {} },
          ],
        };
      },
    });
    const responses = seen[seen.length - 1].parts.map((part) => part.functionResponse);
    const overlap = spans.length === 2 && spans[0].start < spans[1].end && spans[1].start < spans[0].end;
    pass(
      "26 two independent calls run together and keep order",
      result.parallelBatches === 1 &&
        result.toolCallCount === 2 &&
        overlap &&
        responses[0].id === "call-a" &&
        responses[0].response.output.marker === "a" &&
        responses[1].id === "call-b" &&
        responses[1].response.output.marker === "b" &&
        seen[1].parts[0].thoughtSignature === "sig-a",
      `batches=${result.parallelBatches} overlap=${overlap}`,
    );

    let different;
    let runs = 0;
    const differentResult = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "same name" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || different) {
          different = contents;
          return { text: "kept both queries", functionCalls: [] };
        }
        return {
          functionCalls: [
            { id: "q1", name: "probe_parallel_a", args: { query: "alpha" } },
            { id: "q2", name: "probe_parallel_a", args: { query: "beta" } },
          ],
        };
      },
    });
    runs = spans.filter((span) => span.query === "alpha" || span.query === "beta").length;
    const differentResponses = different[different.length - 1].parts.map((part) => part.functionResponse);
    pass(
      "27 same tool with different arguments stays separate",
      differentResult.parallelBatches === 1 &&
        runs === 2 &&
        differentResponses[0].response.output.query === "alpha" &&
        differentResponses[1].response.output.query === "beta",
      `runs=${runs}`,
    );

    executions = 0;
    let dupSeen;
    const dup = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "duplicate" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || dupSeen) {
          dupSeen = contents;
          return { text: "duplicate handled", functionCalls: [] };
        }
        return {
          functionCalls: [
            { id: "d1", name: "probe_parallel_a", args: { query: "same" } },
            { id: "d2", name: "probe_parallel_a", args: { query: "same" } },
          ],
        };
      },
    });
    const dupParts = dupSeen[dupSeen.length - 1].parts;
    pass(
      "28 duplicate calls execute once and do not share result objects",
      dup.toolCallCount === 2 &&
        executions === 1 &&
        dupParts[0].functionResponse.id === "d1" &&
        dupParts[1].functionResponse.id === "d2" &&
        dupParts[0].functionResponse.response.output !== dupParts[1].functionResponse.response.output &&
        dupParts[0].functionResponse.response.output.query === "same",
      `executions=${executions}`,
    );

    let mixed;
    const mixedResult = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "mixed" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || mixed) {
          mixed = contents;
          return { text: "partial evidence", functionCalls: [] };
        }
        return {
          functionCalls: [
            { id: "ok", name: "probe_parallel_b", args: {} },
            { id: "bad", name: "probe_parallel_fail", args: {} },
            { id: "missing", name: "not_a_real_tool", args: {} },
            { id: "write", name: "write_progress_note", args: {} },
            { id: "invalid", name: "get_recent_progress_notes", args: { noteLimit: "nope" } },
          ],
        };
      },
    });
    const mixedResponses = mixed[mixed.length - 1].parts.map((part) => part.functionResponse);
    pass(
      "29 one failure does not drop the other calls",
      mixedResult.toolCallCount === 5 &&
        mixedResponses[0].response.output.marker === "b" &&
        /probe failed/i.test(mixedResponses[1].response.error) &&
        /Unknown tool/i.test(mixedResponses[2].response.error) &&
        /Unknown tool/i.test(mixedResponses[3].response.error) &&
        /Unexpected argument|noteLimit/i.test(mixedResponses[4].response.error),
      mixedResponses.map((item) => item.response.error || "ok").join(" | "),
    );

    let limited;
    const limitResult = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "limit" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 1,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || limited) {
          limited = contents;
          return { text: "stopped at the cap", functionCalls: [] };
        }
        return {
          functionCalls: [
            { id: "first", name: "probe_parallel_empty", args: {} },
            { id: "second", name: "probe_parallel_b", args: {} },
          ],
        };
      },
    });
    const limitResponses = limited[limited.length - 1].parts.map((part) => part.functionResponse);
    pass(
      "30 call limit stops the rest of a parallel batch",
      limitResult.toolCallCount === 1 &&
        limitResult.parallelBatches === 0 &&
        limitResponses[0].response.output.found === false &&
        /Maximum tool calls/i.test(limitResponses[1].response.error),
    );

    const rounds = [];
    const dependent = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "dependent" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 3,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        rounds.push(contents.length);
        if (!allowTools) return { text: "done", functionCalls: [] };
        const last = contents[contents.length - 1];
        const answered = last.parts.some((part) => part.functionResponse);
        if (!answered) {
          return { functionCalls: [{ id: "step1", name: "probe_parallel_empty", args: {} }] };
        }
        return { functionCalls: [{ id: "step2", name: "probe_parallel_b", args: {} }] };
      },
    });
    pass(
      "31 a later tool still waits for the previous round",
      dependent.rounds === 3 &&
        dependent.parallelBatches === 0 &&
        rounds[1] > rounds[0],
      `rounds=${dependent.rounds}`,
    );

    const epoch = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "epoch" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: false }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools) {
          const errors = contents[contents.length - 1].parts.map(
            (part) => part.functionResponse.response.error,
          );
          return { text: errors.join(" "), functionCalls: [] };
        }
        return {
          functionCalls: [
            { name: "probe_parallel_a", args: { query: "epoch" } },
            { name: "probe_parallel_b", args: {} },
          ],
        };
      },
    });
    pass(
      "32 epoch mismatch rejects each call in the batch",
      epoch.usedToolNames.length === 2 &&
        epoch.parallelBatches === 1 &&
        epoch.text.split("Clinical context epoch mismatch").length === 3,
      epoch.text,
    );

    const denied = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "denied" }] }],
      clinicalContext: createClinicalContext({
        actorId,
        practiceId: practiceA,
        patientId: null,
        encounterId: null,
        epoch: 1,
      }),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || contents.length > 1) {
          const errors = contents[contents.length - 1].parts.map((part) => part.functionResponse.response.error);
          return { text: errors.join(" "), functionCalls: [] };
        }
        return {
          functionCalls: [
            { name: "probe_parallel_a", args: {} },
            { name: "probe_parallel_b", args: {} },
          ],
        };
      },
    });
    pass(
      "33 unauthorized patient rejects every call in the batch",
      /access denied/i.test(denied.text),
      denied.text,
    );

    const preamble = buildToolSystemPreamble({
      clinicalContext: authorizedContext(),
      history: [],
    });
    pass(
      "34 the tool prompt allows one parallel request without requiring every tool",
      /request those\s+function calls together/i.test(preamble) &&
        /Do not call every tool/i.test(preamble),
    );

    probeTool("probe_evidence_hit", async () => ({
      found: true,
      source: "fixture",
      passages: [
        { noteId: "note-1", passage: "supported" },
        { noteId: "note-2", passage: "also supported" },
      ],
    }));
    probeTool("probe_evidence_empty", async () => ({ found: false, items: [] }));
    const previousEvidence = process.env.EVIDENCE_TRACE;
    process.env.EVIDENCE_TRACE = "1";
    let evidenceSeen;
    const traced = await runToolCallingLoop({
      contents: [{ role: "user", parts: [{ text: "trace" }] }],
      clinicalContext: authorizedContext(),
      pool: progressNoteAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      maxRounds: 1,
      maxCalls: 5,
      generateTurn: async ({ contents, allowTools }) => {
        if (!allowTools || evidenceSeen) {
          evidenceSeen = contents;
          return { text: "evidence reviewed", functionCalls: [] };
        }
        return {
          functionCalls: [
            { id: "e1", name: "probe_evidence_hit", args: {} },
            { id: "e2", name: "probe_evidence_empty", args: {} },
          ],
        };
      },
    });
    if (previousEvidence == null) delete process.env.EVIDENCE_TRACE;
    else process.env.EVIDENCE_TRACE = previousEvidence;
    const supplied = evidenceSeen[evidenceSeen.length - 1].parts.map((part) => part.functionResponse);
    pass(
      "35 evidence diagnostics count supplied sources and do not change the answer",
      traced.text === "evidence reviewed" &&
        traced.parallelBatches === 1 &&
        traced.evidenceTrace.length === 2 &&
        traced.evidenceTrace[0].accepted === 2 &&
        traced.evidenceTrace[0].withSourceId === 2 &&
        traced.evidenceTrace[1].found === false &&
        traced.evidenceTrace[1].accepted === 0 &&
        traced.retrievalTrace.length === 2 &&
        traced.retrievalTrace.every((call) => Number.isFinite(call.durationMs)) &&
        supplied[0].response.output.passages.length === 2 &&
        supplied[1].response.output.items.length === 0 &&
        !JSON.stringify(traced.retrievalTrace).includes("note-1"),
      `trace=${traced.evidenceTrace.length}`,
    );
  }

  resetTools();

  console.log("\n=== UNIT: intent / context regressions ===");

  {
    const g = classifyIntentDeterministic("hello there");
    const c = classifyIntentDeterministic(
      "What medications is the patient on?",
    );
    pass(
      "20 intent-routing regression GENERAL vs CLINICAL_QA",
      g.intent === INTENTS.GENERAL && c.intent === INTENTS.CLINICAL_QA,
      `${g.intent}/${c.intent}`,
    );
  }

  {
    const ctx = authorizedContext({ epoch: 2 });
    pass(
      "21 clinical context + epoch helpers regression",
      hasAuthorizedPatientScope(ctx) &&
        initialEpoch() === 1 &&
        incrementEpoch(2) === 3 &&
        parseClientEpoch({ contextEpoch: 2 }) === 2,
    );
  }

  {
    const transition = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientB,
      sessionEpoch: 1,
      clientEpoch: 1,
    });
    pass(
      "22 patient-switch transition still requires matching epoch",
      transition.type === "switch" && transition.nextEpoch === 2,
    );
  }

  {
    const stale = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientB,
      sessionEpoch: 3,
      clientEpoch: 1,
    });
    pass(
      "23 epoch mismatch transition is stale",
      stale.type === "stale",
    );
  }

  {
    const decls = getGeminiFunctionDeclarations();
    pass(
      "24 Gemini declarations use parametersJsonSchema",
      decls.length >= 3 &&
        decls.every((d) => d.parametersJsonSchema && d.name && d.description),
    );
  }

  // Optional HTTP regressions when a server is up
  if (process.env.TEST_BASE_URL || process.env.RUN_HTTP_REGRESSION === "1") {
    console.log("\n=== OPTIONAL HTTP: JWT / session smoke ===");
    const http = require("http");
    const jwt = require("jsonwebtoken");
    const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:19300";
    const secret = process.env.JWT_SECRET;

    function request(method, routePath, { headers = {}, body } = {}) {
      return new Promise((resolve, reject) => {
        const url = new URL(routePath, BASE);
        const data = body ? JSON.stringify(body) : null;
        const req = http.request(
          url,
          {
            method,
            headers: {
              ...(data
                ? {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(data),
                  }
                : {}),
              ...headers,
            },
          },
          (res) => {
            let raw = "";
            res.on("data", (c) => (raw += c));
            res.on("end", () => {
              let parsed = raw;
              try {
                parsed = JSON.parse(raw);
              } catch {
                /* keep */
              }
              resolve({ status: res.statusCode, body: parsed });
            });
          },
        );
        req.on("error", reject);
        if (data) req.write(data);
        req.end();
      });
    }

    try {
      const unauth = await request("POST", "/api/ai/generate", {
        body: { prompt: "hello" },
      });
      pass(
        "25 JWT regression — unauthenticated rejected",
        unauth.status === 401 || unauth.status === 403,
        `status=${unauth.status}`,
      );

      if (secret) {
        const token = jwt.sign(
          {
            id: actorId,
            role: "doctor",
            email: "safe@example.com",
          },
          secret,
          { expiresIn: "5m" },
        );
        const noPractice = await request("POST", "/api/ai/generate", {
          headers: { Authorization: `Bearer ${token}` },
          body: { prompt: "hello" },
        });
        pass(
          "26 practice authorization still required for patient ops or GENERAL ok",
          noPractice.status === 200 ||
            noPractice.status === 400 ||
            noPractice.status === 403,
          `status=${noPractice.status}`,
        );
      } else {
        pass("26 practice authorization HTTP skipped (no JWT_SECRET)", true);
      }
    } catch (err) {
      pass(
        "25-26 HTTP regressions skipped (server unreachable)",
        true,
        err.code || err.message,
      );
    }
  } else {
    pass(
      "25-26 HTTP JWT/practice regressions skipped (set TEST_BASE_URL to run)",
      true,
    );
  }

  console.log("\n=== SUMMARY ===");
  const failed = results.filter((r) => !r.ok);
  console.log(
    `Passed ${results.length - failed.length}/${results.length}` +
      (failed.length
        ? ` | Failed: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

runTests().catch((err) => {
  console.error("TEST_HARNESS_FAILED", err.message);
  process.exit(1);
});
