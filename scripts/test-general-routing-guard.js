/**
 * Patient-bound GENERAL fail-closed + TIA identity on general answers
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-general-routing-guard.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";

const {
  INTENTS,
  createIntentResult,
  classifyIntent,
  classifyIntentDeterministic,
} = require("../router/questionRouter");

const {
  createClinicalContext,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");

const { SYSTEM_IDENTITY } = require("../prompts/systemPrompt");
const { buildGeneralAssistantPrompt } = require("../prompts/generalPrompts");
const { buildClinicalQAPrompt } = require("../prompts/clinicalPrompts");

const {
  dispatchToHandler,
  PATIENT_BOUND_CLARIFICATION,
} = require("../controllers/aiController");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";

function authorizedContext() {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
  });
}

function samplePatientData() {
  return {
    patient: {
      id: patientA,
      first_name: "Test",
      last_name: "Patient",
      mrn: "SAFE-MRN",
    },
    encounters: [],
    notes: [],
    compressedSummary: "",
    practiceId: practiceA,
  };
}

async function runTests() {
  const aiChatEngine = require("../services/aiChatEngine");
  const originalRun = aiChatEngine.runChatEngine;
  const captured = [];

  aiChatEngine.runChatEngine = async (prompt) => {
    captured.push(String(prompt || ""));
    return "SAFE_MOCK_REPLY";
  };

  // Patch handlers that call runChatEngine via their own require cache —
  // clinicalHandler already loaded runChatEngine; re-require after patch may
  // not apply. dispatch GENERAL uses controller's runChatEngine binding.
  // For CLINICAL_QA, handleClinicalQA uses its own closed-over runChatEngine.
  // So for clinical path we assert via buildClinicalQAPrompt / intent instead,
  // and for GENERAL no-patient we capture via controller's runChatEngine.

  try {
    console.log("\n=== UNIT: classifier fail-closed ===");

    {
      const r = await classifyIntent("tell me a story about space", {
        useGemini: false,
        hasPatientContext: true,
      });
      pass(
        "1 Selected patient + ambiguous → never GENERAL",
        r.intent === INTENTS.CLINICAL_QA && r.source === "fallback",
        `${r.intent}/${r.source}`,
      );
    }

    {
      const r = classifyIntentDeterministic(
        "What medications is the patient on?",
      );
      pass(
        "2 Explicit clinical question → CLINICAL_QA",
        r.intent === INTENTS.CLINICAL_QA,
        r.intent,
      );
    }

    {
      // Simulate Gemini returning GENERAL while patient is active
      const questionRouter = require("../router/questionRouter");
      const originalClassifyGemini = questionRouter.classifyWithGemini;
      // classifyWithGemini is not exported — exercise via classifyIntent by
      // injecting through applying the same post-condition the module uses.
      // Directly verify createIntentResult path via classifyIntent with a
      // stub: monkey-patch module internals by re-running fallback logic.
      const { applySafeFallback } = questionRouter;
      const geminiGeneral = createIntentResult({
        intent: INTENTS.GENERAL,
        confidence: 0.9,
        reason: "gemini said general",
        ambiguous: false,
        source: "gemini",
      });
      // High-confidence GENERAL would skip applySafeFallback upgrade…
      const afterFallback = applySafeFallback(geminiGeneral, {
        hasPatientContext: true,
      });
      pass(
        "3a High-confidence GENERAL skips soft fallback",
        afterFallback.intent === INTENTS.GENERAL,
        afterFallback.intent,
      );

      const enforced = await classifyIntent("hello there friend", {
        useGemini: false,
        hasPatientContext: true,
      });
      // deterministic greeting is GENERAL 0.9 → patient-bound fail-closed
      pass(
        "3b Gemini/rules GENERAL with patient → fail-closed CLINICAL_QA",
        enforced.intent === INTENTS.CLINICAL_QA,
        `${enforced.intent}/${enforced.reason}`,
      );
      void originalClassifyGemini;
    }

    console.log("\n=== UNIT: general prompt identity ===");

    {
      const wrapped = buildGeneralAssistantPrompt({
        prompt: "What is sepsis?",
      });
      pass(
        "4 No-patient general medical Q includes TIA SYSTEM_IDENTITY",
        wrapped.includes("YOU ARE TIA — CLINICAL AI COPILOT") &&
          wrapped.includes(SYSTEM_IDENTITY.trim().slice(0, 40)) &&
          wrapped.includes("NO PATIENT CHART") &&
          wrapped.includes("What is sepsis?") &&
          wrapped.includes("Do not invent fictional characters"),
      );
    }

    {
      captured.length = 0;
      const reply = await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "What is sepsis?",
        classification: createIntentResult({
          intent: INTENTS.GENERAL,
          confidence: 0.9,
        }),
        clinicalContext: createClinicalContext({
          actorId,
          practiceId: practiceA,
          patientId: null,
          epoch: null,
        }),
        pool: null,
      });
      pass(
        "5 Dispatch GENERAL (no patient) sends identity-wrapped prompt to model",
        reply === "SAFE_MOCK_REPLY" &&
          captured.length === 1 &&
          captured[0].includes("YOU ARE TIA — CLINICAL AI COPILOT") &&
          captured[0].includes("NO PATIENT CHART") &&
          captured[0].includes("What is sepsis?") &&
          !hasAuthorizedPatientScope(
            createClinicalContext({
              actorId,
              practiceId: practiceA,
              patientId: null,
            }),
          ),
        `captures=${captured.length}`,
      );
    }

    console.log("\n=== UNIT: patient-bound dispatch ===");

    {
      const clinicalPrompt = buildClinicalQAPrompt({
        patientData: samplePatientData(),
        history: [],
        prompt: "summarize status",
      });
      pass(
        "6 Clinical path prompt includes SYSTEM_IDENTITY",
        clinicalPrompt.includes("YOU ARE TIA — CLINICAL AI COPILOT") &&
          clinicalPrompt.includes("CLINICAL QUESTION"),
      );
    }

    {
      captured.length = 0;
      // patientData null + authorized patient: fail-closed to clinical path,
      // then clarification (never bare Gemini with only the user string).
      const reply = await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "tell me a fun story",
        classification: createIntentResult({
          intent: INTENTS.GENERAL,
          confidence: 0.95,
          reason: "simulated gemini general",
          source: "gemini",
        }),
        clinicalContext: authorizedContext(),
        pool: null,
      });
      const usedBareGeneral = captured.some(
        (p) => p.trim() === "tell me a fun story",
      );
      pass(
        "7 Selected patient + GENERAL classification → not bare runChatEngine(prompt)",
        reply === PATIENT_BOUND_CLARIFICATION &&
          !usedBareGeneral &&
          captured.length === 0,
        `reply=${String(reply).slice(0, 40)} captures=${captured.length}`,
      );
    }

    {
      const reply = await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "what meds?",
        classification: createIntentResult({
          intent: INTENTS.GENERAL,
          confidence: 0.9,
        }),
        clinicalContext: authorizedContext(),
        pool: null,
      });
      // Tools disabled; no patientData → clarification (no chart invent)
      pass(
        "8 Patient authorized but chart missing → clarification, no invent",
        reply === PATIENT_BOUND_CLARIFICATION,
      );
    }

    {
      const ctx = createClinicalContext({
        actorId,
        practiceId: null,
        patientId: null,
      });
      pass(
        "9 Missing patient scope → no chart access flag",
        !hasAuthorizedPatientScope(ctx),
      );
    }

    {
      const enc = classifyIntentDeterministic("encounter list");
      const meds = classifyIntentDeterministic(
        "What medications is the patient on?",
      );
      pass(
        "10 Encounter-list + CLINICAL_QA regressions",
        enc.intent === INTENTS.ENCOUNTER_LIST &&
          meds.intent === INTENTS.CLINICAL_QA,
      );
    }

    {
      captured.length = 0;
      await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "hello",
        classification: createIntentResult({ intent: INTENTS.GENERAL }),
        clinicalContext: createClinicalContext({ actorId }),
      });
      pass(
        "11 Generic chat still works within clinical scope (identity wrap)",
        captured[0]?.includes("YOU ARE TIA — CLINICAL AI COPILOT") &&
          captured[0]?.includes("hello") &&
          captured[0]?.includes("Do not invent fictional characters"),
      );
    }
  } finally {
    aiChatEngine.runChatEngine = originalRun;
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
