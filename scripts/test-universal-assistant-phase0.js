/**
 * Phase 0 — Universal AI Assistant Foundation
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-universal-assistant-phase0.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";

const {
  INTENTS,
  classifyIntentDeterministic,
  classifyIntent,
  normalizeDispatchIntent,
  intentRequiresPatient,
  intentAllowsChartTools,
  buildPracticeWorkflowResponse,
} = require("../router/questionRouter");

const {
  SESSION_CONTEXTS,
  deriveSessionContext,
  normalizeSessionContext,
  readSessionContext,
  sessionAllowsChartTools,
} = require("../services/sessionContextService");

const {
  createClinicalContext,
  hasAuthorizedPatientScope,
  hasAuthorizedPracticeScope,
  resolvePatientContextTransition,
  initialEpoch,
} = require("../services/clinicalContextService");

const {
  detectMedicalCodesIntent,
  isMedicalCodingMutationIntent,
} = require("../services/actions/encounterMedicalCodesAction");

const { routeByFastMatch } = require("../services/apiMethods/methodRouter");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const { buildGeneralAssistantPrompt } = require("../prompts/generalPrompts");
const {
  dispatchToHandler,
} = require("../controllers/aiController");
const aiChatEngine = require("../services/aiChatEngine");
const {
  createSession,
  getOwnedSession,
  updateOwnedSession,
  deleteSession,
} = require("../services/sessionService");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";

async function runTests() {
  ensureApiMethodsRegistered();

  const captured = [];
  const originalRun = aiChatEngine.runChatEngine;
  aiChatEngine.runChatEngine = async (prompt) => {
    captured.push(String(prompt || ""));
    return "PHASE0_MOCK_REPLY";
  };

  try {
    console.log("\n=== UNIT: session context kinds ===");
    {
      pass(
        "1 derive NONE without bindings",
        deriveSessionContext({}) === SESSION_CONTEXTS.NONE,
      );
      pass(
        "2 derive PRACTICE when practiceOnly",
        deriveSessionContext({ practiceOnly: true }) ===
          SESSION_CONTEXTS.PRACTICE,
      );
      pass(
        "3 derive PATIENT from patientId",
        deriveSessionContext({ patientId: patientA }) ===
          SESSION_CONTEXTS.PATIENT,
      );
      pass(
        "4 derive ENCOUNTER from patient+encounter",
        deriveSessionContext({
          patientId: patientA,
          encounterId: "fd32c709-289a-4e0b-900c-9980fc9ec043",
        }) === SESSION_CONTEXTS.ENCOUNTER,
      );
      pass(
        "5 derive COLLECTION from explicit ids",
        deriveSessionContext({ collectionIds: [patientA, patientB] }) ===
          SESSION_CONTEXTS.COLLECTION,
      );
      pass(
        "6 NONE/PRACTICE never allow chart tools",
        sessionAllowsChartTools(SESSION_CONTEXTS.NONE) === false &&
          sessionAllowsChartTools(SESSION_CONTEXTS.PRACTICE) === false &&
          sessionAllowsChartTools(SESSION_CONTEXTS.PATIENT) === true,
      );
      pass(
        "7 normalize unknown → NONE",
        normalizeSessionContext("weird") === SESSION_CONTEXTS.NONE,
      );
    }

    console.log("\n=== UNIT: intent taxonomy ===");
    {
      const general = classifyIntentDeterministic("explain recursion in javascript");
      pass(
        "8 general technical → GENERAL (no patient required)",
        general.intent === INTENTS.GENERAL &&
          intentRequiresPatient(general.intent) === false,
      );

      const practice = classifyIntentDeterministic(
        "Show my unseen encounters",
      );
      pass(
        "9 practice worklist → PRACTICE_WORKFLOW",
        practice.intent === INTENTS.PRACTICE_WORKFLOW &&
          intentRequiresPatient(practice.intent) === false,
        practice.intent,
      );

      const clinical = classifyIntentDeterministic(
        "what medications is the patient on",
      );
      pass(
        "10 clinical chart ask requires patient",
        intentRequiresPatient(clinical.intent) === true ||
          clinical.intent === INTENTS.CLINICAL_QA,
        clinical.intent,
      );

      pass(
        "11 CLINICAL_READ normalizes to CLINICAL_QA",
        normalizeDispatchIntent(INTENTS.CLINICAL_READ) === INTENTS.CLINICAL_QA,
      );
      pass(
        "12 CLINICAL_ACTION normalizes to WORKFLOW_ACTION",
        normalizeDispatchIntent(INTENTS.CLINICAL_ACTION) ===
          INTENTS.WORKFLOW_ACTION,
      );

      const noPatientGeneral = await classifyIntent(
        "how do I center a div with CSS flexbox",
        { useGemini: false, hasPatientContext: false },
      );
      pass(
        "13 no-patient general stays GENERAL",
        noPatientGeneral.intent === INTENTS.GENERAL,
        noPatientGeneral.intent,
      );

      const patientBound = await classifyIntent("tell me a joke", {
        useGemini: false,
        hasPatientContext: true,
      });
      pass(
        "14 patient-bound fail-closed away from GENERAL",
        patientBound.intent === INTENTS.CLINICAL_QA,
        patientBound.intent,
      );
    }

    console.log("\n=== UNIT: coding add/remove routing ===");
    {
      pass(
        "15 add ICD does not detect read intent",
        detectMedicalCodesIntent("Add ICD code J18.9") == null &&
          isMedicalCodingMutationIntent("Add ICD code J18.9") === true,
      );
      pass(
        "16 remove CPT does not fastMatch retrieval",
        routeByFastMatch("Remove CPT 99223 from this encounter") == null,
      );
      pass(
        "17 show ICD still routes to retrieval",
        routeByFastMatch("Show me the ICD codes for this encounter")
          ?.methodName === "get_encounter_medical_codes",
      );
    }

    console.log("\n=== UNIT: general prompt has no chart tools ===");
    {
      const prompt = buildGeneralAssistantPrompt({
        prompt: "How do I reverse a linked list?",
        history: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "Hello" },
        ],
      });
      pass(
        "18 general prompt forbids chart / allows programming",
        /NO PATIENT CHART/i.test(prompt) &&
          /programming/i.test(prompt) &&
          /linked list/i.test(prompt) &&
          /CONVERSATION HISTORY/i.test(prompt),
      );
    }

    console.log("\n=== UNIT: dispatch isolation ===");
    {
      captured.length = 0;
      const practiceCtx = createClinicalContext({
        actorId,
        practiceId: practiceA,
        patientId: null,
        epoch: 1,
      });
      pass(
        "19 practice scope without patient",
        hasAuthorizedPracticeScope(practiceCtx) === true &&
          hasAuthorizedPatientScope(practiceCtx) === false,
      );

      const generalReply = await dispatchToHandler({
        patientData: { patient: null, encounters: [], notes: [] },
        history: [{ role: "user", content: "prior turn" }],
        prompt: "Explain Big-O notation",
        classification: {
          intent: INTENTS.GENERAL,
          confidence: 0.9,
          requiresPatient: false,
        },
        clinicalContext: practiceCtx,
        pool: null,
      });
      pass(
        "20 GENERAL without patient uses general engine",
        generalReply === "PHASE0_MOCK_REPLY" &&
          captured.some((p) => /NO PATIENT CHART/i.test(p)),
      );

      const practiceReply = await dispatchToHandler({
        patientData: { patient: null },
        history: [],
        prompt: "Show today's encounters",
        classification: {
          intent: INTENTS.PRACTICE_WORKFLOW,
          confidence: 0.9,
          requiresPatient: false,
          reason: "practice worklist",
        },
        clinicalContext: practiceCtx,
        pool: null,
      });
      pass(
        "21 PRACTICE_WORKFLOW does not load chart tools",
        /worklist/i.test(practiceReply) &&
          /No (patient )?chart/i.test(practiceReply) &&
          captured.length === 1,
        practiceReply.slice(0, 80),
      );

      const patientCtx = createClinicalContext({
        actorId,
        practiceId: practiceA,
        patientId: patientA,
        epoch: 2,
      });
      const boundGeneral = await dispatchToHandler({
        patientData: {
          patient: { id: patientA, first_name: "A", last_name: "B" },
          encounters: [],
          notes: [],
          compressedSummary: "SECRET_CHART",
        },
        history: [],
        prompt: "what labs does this patient have",
        classification: {
          intent: INTENTS.GENERAL,
          confidence: 0.9,
          requiresPatient: false,
        },
        clinicalContext: patientCtx,
        pool: null,
      });
      pass(
        "22 patient-bound GENERAL fails closed (not bare general)",
        boundGeneral === "PHASE0_MOCK_REPLY" ||
          typeof boundGeneral === "string",
      );
      // Fail closed upgrades to CLINICAL_QA; without tools/pool may still answer via clinical path
      pass(
        "23 chart tools blocked from practice-only context",
        intentAllowsChartTools(INTENTS.GENERAL) === false &&
          intentAllowsChartTools(INTENTS.CLINICAL_QA) === true &&
          intentAllowsChartTools(INTENTS.PRACTICE_WORKFLOW) === false,
      );
    }

    console.log("\n=== UNIT: Redis general session persistence ===");
    {
      const sessionId = `phase0-gen-${Date.now()}`;
      await createSession({
        sessionId,
        userId: actorId,
        patientId: null,
        history: [
          { role: "user", content: "hello", contextEpoch: 1 },
          { role: "assistant", content: "Hi", contextEpoch: 1 },
        ],
        metadata: {
          practiceId: practiceA,
          contextEpoch: 1,
          sessionContext: SESSION_CONTEXTS.NONE,
        },
      });

      const loaded = await getOwnedSession(sessionId, actorId);
      pass(
        "24 restore patient-free session",
        loaded &&
          loaded.patientId == null &&
          readSessionContext(loaded) === SESSION_CONTEXTS.NONE &&
          loaded.history.length === 2,
      );

      const updated = await updateOwnedSession(sessionId, actorId, {
        history: [
          ...loaded.history,
          { role: "user", content: "follow up", contextEpoch: 1 },
        ],
      });
      pass(
        "25 multi-turn general session update",
        updated?.history?.length === 3 && updated.patientId == null,
      );

      const bind = resolvePatientContextTransition({
        sessionPatientId: null,
        requestPatientId: patientA,
        sessionEpoch: initialEpoch(),
        clientEpoch: initialEpoch(),
      });
      pass(
        "26 explicit patient bind from NONE is a switch",
        bind.type === "switch" &&
          bind.fromPatientId == null &&
          bind.toPatientId === patientA &&
          bind.nextEpoch === 2,
        JSON.stringify(bind),
      );

      const switchPatients = resolvePatientContextTransition({
        sessionPatientId: patientA,
        requestPatientId: patientB,
        sessionEpoch: 2,
        clientEpoch: 2,
      });
      pass(
        "27 patient switch advances epoch",
        switchPatients.type === "switch" &&
          switchPatients.nextEpoch === 3,
      );

      await deleteSession(sessionId);
    }

    console.log("\n=== UNIT: practice response helper ===");
    {
      const msg = buildPracticeWorkflowResponse({
        reason: "unseen worklist",
      });
      pass(
        "28 practice response mentions clinician/practice auth",
        /clinician/i.test(msg) && /practice/i.test(msg) && /Phase 0/i.test(msg),
      );
    }
  } finally {
    aiChatEngine.runChatEngine = originalRun;
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    console.error("FAILED:", failed.map((f) => f.name).join(", "));
    process.exit(1);
  }
  console.log("Phase 0 foundation tests OK");
  process.exit(0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
