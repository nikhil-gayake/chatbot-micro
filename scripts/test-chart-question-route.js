/**
 * Whole-utterance chart routing. Does not call Gemini.
 *
 * Usage:
 *   node scripts/test-chart-question-route.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";

const engine = require("../services/aiChatEngine");
let geminiCalls = 0;
engine.runChatEngine = async () => {
  geminiCalls += 1;
  return JSON.stringify({ intent: "CLARIFICATION", confidence: 1, reason: "stub" });
};
engine.runChatEngineWithTools = async () => {
  geminiCalls += 1;
  return { text: "stub", functionCalls: [], modelContent: null };
};

const routerPath = require.resolve("../router/questionRouter");
delete require.cache[routerPath];

const {
  classifyIntentForTurn,
  detectUnambiguousChartQuestion,
  INTENTS,
} = require("../router/questionRouter");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

async function main() {
  const before = geminiCalls;
  const diabetes = await classifyIntentForTurn("Does this patient have diabetes?", {
    hasPatientContext: true,
    useGemini: true,
  });
  pass(
    "diabetes skips Gemini",
    diabetes.intent === INTENTS.CLINICAL_QA &&
      diabetes.source === "chart_question" &&
      geminiCalls === before,
    diabetes.source,
  );

  const meds = await classifyIntentForTurn("What medications is this patient taking?", {
    hasPatientContext: true,
  });
  pass(
    "medications",
    meds.intent === INTENTS.CLINICAL_QA && meds.source === "chart_question",
    meds.source,
  );

  const allergies = await classifyIntentForTurn("What allergies are documented?", {
    hasPatientContext: true,
  });
  pass(
    "allergies",
    allergies.intent === INTENTS.CLINICAL_QA && allergies.source === "chart_question",
  );

  const history = await classifyIntentForTurn("What is the patient's medical history?", {
    hasPatientContext: true,
  });
  pass(
    "medical history",
    history.intent === INTENTS.CLINICAL_QA && history.source === "chart_question",
  );

  const clinical = await classifyIntentForTurn("What is the patient's clinical history?", {
    hasPatientContext: true,
  });
  pass(
    "clinical history",
    clinical.intent === INTENTS.CLINICAL_QA && clinical.source === "chart_question",
  );

  const encounter = await classifyIntentForTurn("What was the last encounter?", {
    hasPatientContext: true,
  });
  pass(
    "last encounter",
    encounter.intent === INTENTS.ENCOUNTER_LIST && encounter.source === "chart_question",
    encounter.intent,
  );

  const callsBeforeVague = geminiCalls;
  const headache = await classifyIntentForTurn("Headache?", {
    hasPatientContext: true,
    useGemini: true,
  });
  pass(
    "headache stays on the classifier",
    headache.source !== "chart_question" && geminiCalls === callsBeforeVague + 1,
    headache.source,
  );

  const follow = await classifyIntentForTurn("Is that over 65?", {
    hasPatientContext: true,
    useGemini: false,
    history: [{ role: "assistant", content: "Age 70." }],
  });
  pass(
    "anaphora is not a chart-question shortcut",
    follow.source !== "chart_question" && detectUnambiguousChartQuestion("Is that over 65?") === null,
    follow.source,
  );

  pass(
    "multi-part condition is not shortcut",
    detectUnambiguousChartQuestion("Does this patient have diabetes and hypertension?") === null,
  );
  pass(
    "medication mention inside another question is not a shortcut",
    detectUnambiguousChartQuestion("Can this patient take medications with food?") === null,
  );
  pass(
    "write request is not a shortcut",
    detectUnambiguousChartQuestion("Mark this patient as having diabetes") === null,
  );
  pass(
    "no patient does not take the shortcut",
    (await classifyIntentForTurn("Does this patient have diabetes?", {
      hasPatientContext: false,
      useGemini: false,
    })).source !== "chart_question",
  );

  const age = await classifyIntentForTurn("How old is this patient?", {
    hasPatientContext: true,
    useGemini: true,
  });
  pass(
    "age stays on the demographics path",
    age.source === "demographics" && geminiCalls === callsBeforeVague + 1,
    age.source,
  );

  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
