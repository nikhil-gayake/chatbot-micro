/**
 * Clinical focus understanding + clarification + history budgets
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 ENABLE_GEMINI_TOOLS=0 node scripts/test-clinical-focus-routing.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";

const {
  understandClinicalQuestion,
  CLINICAL_FOCUSES,
} = require("../services/clinicalQuestionUnderstanding");
const {
  shouldRequireClarification,
  buildClarificationMessage,
  isVagueReferentPrompt,
} = require("../services/clarificationService");
const {
  truncateHistoryForPrompt,
  buildActiveEpochPromptHistory,
  getMaxHistoryMessages,
  getMaxHistoryItemChars,
  DEFAULT_MAX_HISTORY_MESSAGES,
  DEFAULT_MAX_HISTORY_ITEM_CHARS,
} = require("../utils/conversationHistory");
const {
  INTENTS,
  classifyIntentDeterministic,
  classifyIntent,
  createIntentResult,
} = require("../router/questionRouter");
const { buildClinicalQAPrompt } = require("../prompts/clinicalPrompts");
const {
  createClinicalContext,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");
const aiChatEngine = require("../services/aiChatEngine");
const {
  dispatchToHandler,
  PATIENT_BOUND_CLARIFICATION,
} = require("../controllers/aiController");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

function samplePatientData() {
  return {
    patient: {
      id: "33333333-3333-4333-8333-333333333333",
      first_name: "Ada",
      last_name: "Lovelace",
      dob: "1815-12-10",
      gender: "F",
      mrn: "MRN-1",
    },
    encounters: [
      {
        id: 10,
        date_of_service: "2024-01-01",
        visit_type: "Office",
        location: "Main",
      },
    ],
    notes: [],
    practiceId: "11111111-1111-4111-8111-111111111111",
  };
}

function authorizedContext() {
  return createClinicalContext({
    actorId: "44444444-4444-4444-8444-444444444444",
    practiceId: "11111111-1111-4111-8111-111111111111",
    patientId: "33333333-3333-4333-8333-333333333333",
    epoch: 1,
  });
}

async function main() {
  console.log("\n=== UNIT: clinical focus understanding ===");

  {
    const u = understandClinicalQuestion("What medications is the patient on?", {
      hasSelectedPatient: true,
    });
    pass(
      "1 medications → medications focus + documented meds tool",
      u.primaryFocus === CLINICAL_FOCUSES.MEDICATIONS &&
        u.preferredTools[0] === "get_documented_medications" &&
        !u.isGeneralKnowledge,
    );
  }

  {
    const u = understandClinicalQuestion("Show HPI from the latest note", {
      hasSelectedPatient: true,
    });
    pass("2 HPI → hpi focus", u.primaryFocus === CLINICAL_FOCUSES.HPI);
  }

  {
    const u = understandClinicalQuestion("What is sepsis?", {
      hasSelectedPatient: true,
    });
    pass(
      "3 educational with patient selected → general_knowledge",
      u.isGeneralKnowledge &&
        u.primaryFocus === CLINICAL_FOCUSES.GENERAL_KNOWLEDGE,
    );
  }

  {
    const u = understandClinicalQuestion("patient encounter list", {
      hasSelectedPatient: true,
    });
    pass(
      "4 encounter list language → encounters focus",
      u.primaryFocus === CLINICAL_FOCUSES.ENCOUNTERS,
    );
  }

  console.log("\n=== UNIT: clarification ===");

  {
    pass(
      "5 vague exact match",
      isVagueReferentPrompt("tell me about this") &&
        isVagueReferentPrompt("more") &&
        !isVagueReferentPrompt("What medications is the patient on?"),
    );
  }

  {
    pass(
      "6 vague + empty history → clarify",
      shouldRequireClarification({
        prompt: "tell me about this",
        history: [],
      }),
    );
    pass(
      "7 vague + history → do not clarify",
      !shouldRequireClarification({
        prompt: "tell me about this",
        history: [{ role: "user", content: "list meds" }],
      }),
    );
  }

  {
    const det = classifyIntentDeterministic("tell me about this");
    pass(
      "8 deterministic CLARIFICATION intent",
      det.intent === INTENTS.CLARIFICATION,
    );
  }

  {
    const classified = await classifyIntent("tell me about this", {
      useGemini: false,
      hasPatientContext: true,
    });
    pass(
      "9 classifyIntent keeps CLARIFICATION with patient context",
      classified.intent === INTENTS.CLARIFICATION,
    );
  }

  console.log("\n=== UNIT: history budgets ===");

  {
    pass(
      "10 default budget constants",
      getMaxHistoryMessages() === DEFAULT_MAX_HISTORY_MESSAGES &&
        getMaxHistoryItemChars() === DEFAULT_MAX_HISTORY_ITEM_CHARS,
    );
  }

  {
    const long = "x".repeat(6000);
    const many = [];
    for (let i = 0; i < 20; i += 1) {
      many.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `${i}:${long}`,
        contextEpoch: 2,
      });
    }
    const promptHist = buildActiveEpochPromptHistory(many, 2);
    pass(
      "11 epoch history respects message + char budgets",
      promptHist.length === DEFAULT_MAX_HISTORY_MESSAGES &&
        promptHist.every(
          (m) => m.content.length <= DEFAULT_MAX_HISTORY_ITEM_CHARS + 20,
        ) &&
        promptHist[promptHist.length - 1].content.includes("[truncated]"),
    );

    const truncated = truncateHistoryForPrompt(
      [{ role: "user", content: long }],
      { maxMessages: 3, maxItemChars: 100 },
    );
    pass(
      "12 truncateHistoryForPrompt caps item chars",
      truncated[0].content.length <= 120 &&
        truncated[0].content.includes("[truncated]"),
    );
  }

  console.log("\n=== UNIT: clinical prompt focus ===");

  {
    const full = buildClinicalQAPrompt({
      patientData: samplePatientData(),
      history: [{ role: "user", content: "prior" }],
      prompt: "What is the patient MRN and DOB?",
    });
    pass(
      "13 demographics-focused prompt includes focus block",
      full.includes("DETECTED CLINICAL FOCUS") &&
        full.includes("demographics") &&
        full.includes("YOU ARE TIA"),
    );
  }

  console.log("\n=== UNIT: dispatch wiring ===");

  const captured = [];
  const original = aiChatEngine.runChatEngine;
  aiChatEngine.runChatEngine = async (p) => {
    captured.push(String(p));
    return "ok";
  };

  try {
    {
      const reply = await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "tell me about this",
        classification: createIntentResult({ intent: INTENTS.CLARIFICATION }),
        clinicalContext: createClinicalContext({ actorId: 1 }),
      });
      pass(
        "14 vague + no history → clarification message",
        typeof reply === "string" &&
          reply.includes("more detail") &&
          captured.length === 0,
        `reply=${String(reply).slice(0, 60)}`,
      );
    }

    {
      captured.length = 0;
      await dispatchToHandler({
        patientData: samplePatientData(),
        history: [{ role: "assistant", content: "Patient is on lisinopril." }],
        prompt: "tell me about this",
        classification: createIntentResult({ intent: INTENTS.CLARIFICATION }),
        clinicalContext: authorizedContext(),
      });
      pass(
        "15 vague + history + patient → clinical path (not bare clarify)",
        captured.length === 1 &&
          captured[0].includes("DETECTED CLINICAL FOCUS") &&
          captured[0].includes("CLINICAL QUESTION"),
      );
    }

    {
      captured.length = 0;
      await dispatchToHandler({
        patientData: samplePatientData(),
        history: [],
        prompt: "What is hypertension?",
        classification: createIntentResult({ intent: INTENTS.CLINICAL_QA }),
        clinicalContext: authorizedContext(),
      });
      pass(
        "16 educational with patient → general assistant (no chart dump)",
        captured.length === 1 &&
          captured[0].includes("GENERAL CLINICAL ASSISTANT") &&
          !captured[0].includes("SUMMARIZED NOTES SOURCE OF TRUTH"),
      );
    }

    {
      captured.length = 0;
      const reply = await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "what meds?",
        classification: createIntentResult({ intent: INTENTS.CLINICAL_QA }),
        clinicalContext: authorizedContext(),
        pool: null,
      });
      pass(
        "17 missing chart still returns patient-bound clarification",
        reply === PATIENT_BOUND_CLARIFICATION && captured.length === 0,
      );
    }

    {
      pass(
        "18 clarification copy mentions patient when bound",
        buildClarificationMessage({ hasPatient: true }).includes("patient") &&
          buildClarificationMessage({ hasPatient: false }).includes("select"),
      );
    }

    {
      pass(
        "19 authorized scope helper still works",
        hasAuthorizedPatientScope(authorizedContext()),
      );
    }
  } finally {
    aiChatEngine.runChatEngine = original;
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed` +
      (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}` : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
