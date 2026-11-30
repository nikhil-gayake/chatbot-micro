/**
 * Demographics fast path.
 *
 * Usage:
 *   node scripts/test-demographic-fast-path.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";

const engine = require("../services/aiChatEngine");
let geminiCalls = 0;
engine.runChatEngine = async () => {
  geminiCalls += 1;
  return JSON.stringify({ intent: "GENERAL", confidence: 1, reason: "stub" });
};
engine.runChatEngineWithTools = async () => {
  geminiCalls += 1;
  return { text: "stub", functionCalls: [], modelContent: null };
};

const routerPath = require.resolve("../router/questionRouter");
delete require.cache[routerPath];

const { classifyIntentForTurn } = require("../router/questionRouter");
const { detectDemographicQuestion } = require("../services/clinicalQuestionUnderstanding");
const {
  calculateAge,
  formatDobLong,
  formatDemographicAnswer,
} = require("../utils/patientUtils");
const { readAuthorizedPatientDemographics } = require("../utils/patientFetch");
const { AuthorizationError } = require("../services/authorizationService");
const { createClinicalContext } = require("../services/clinicalContextService");
const { dispatchToHandler } = require("../controllers/aiController");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";

function context(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId: null,
    epoch: 1,
    ...overrides,
  });
}

function recordingPool(impl) {
  const calls = [];
  return {
    calls,
    async execute(sql, params) {
      calls.push(String(sql).replace(/\s+/g, " ").trim());
      return impl(sql, params, calls);
    },
  };
}

const PHRASINGS = [
  ["What is the patient's age?", "age"],
  ["How old is this patient?", "age"],
  ["How old is the patient?", "age"],
  ["What's her age?", "age"],
  ["Can you tell me the patient's age?", "age"],
  ["What is the patient's DOB?", "dob"],
  ["What is the patient's date of birth?", "dob"],
  ["What's the patient's birthday?", "dob"],
  ["What is the patient's name?", "name"],
  ["What is the name of this patient?", "name"],
  ["What is the patient's full name?", "name"],
  ["What is the patient's sex?", "sex"],
  ["What is the patient's gender?", "sex"],
  ["What is the patient's MRN?", "mrn"],
  ["What is the patient's medical record number?", "mrn"],
  ["Please show me their MRN", "mrn"],
];

const CLINICAL = [
  "Does this patient have diabetes?",
  "What medications is the patient on?",
  "What is the patient's medical history?",
  "Headache?",
  "What was the patient's last encounter?",
  "What is the patient's diagnosis?",
  "What is the patient's age and do they have diabetes?",
  "Summarize this patient's consultation notes",
  "What is age-related macular degeneration?",
  "What is an MRN?",
  "How old is the patient's headache?",
  "What is the patient's blood pressure?",
];

async function main() {
  pass(
    "1 age before birthday",
    calculateAge("1993-06-07", "2026-06-06") === 32 &&
      formatDemographicAnswer(
        { field: "age", label: "age" },
        { dob: "1993-06-07" },
        "2026-06-06",
      ) === "The patient's age is 32 years.",
  );
  pass(
    "2 age on birthday",
    calculateAge("1993-06-07", "2026-06-07") === 33 &&
      formatDemographicAnswer(
        { field: "age", label: "age" },
        { dob: "1993-06-07" },
        "2026-06-07",
      ) === "The patient's age is 33 years.",
  );
  pass(
    "3 age after birthday",
    calculateAge("1993-06-07", "2026-06-08") === 33 &&
      formatDemographicAnswer(
        { field: "age", label: "age" },
        { dob: "1993-06-07" },
        "2026-06-08",
      ) === "The patient's age is 33 years.",
  );
  pass(
    "3b leap-day before anniversary uses the calendar date",
    calculateAge("2020-02-29", "2021-02-28") === 0 &&
      calculateAge("2020-02-29", "2021-03-01") === 1,
  );
  pass(
    "4 missing DOB",
    formatDemographicAnswer(
      { field: "age", label: "age" },
      { dob: null },
      "2026-06-07",
    ) === "The patient's age is not documented." &&
      formatDemographicAnswer(
        { field: "dob", label: "date of birth" },
        { dob: "" },
        "2026-06-07",
      ) === "The patient's date of birth is not documented." &&
      formatDobLong("1993-06-07") === "June 7, 1993",
  );
  pass(
    "4b name and sex formatting",
    formatDemographicAnswer(
      { field: "name", label: "name" },
      { first_name: "Andrew", last_name: "Collins" },
      "2026-06-07",
    ) === "The patient's name is Andrew Collins." &&
      formatDemographicAnswer(
        { field: "sex", label: "sex" },
        { gender: "" },
        "2026-06-07",
      ) === "The patient's sex is not documented." &&
      formatDemographicAnswer(
        { field: "mrn", label: "MRN" },
        { mrn: "10001" },
        "2026-06-07",
      ) === "The patient's MRN is 10001.",
  );

  const beforeGemini = geminiCalls;
  let missingSql = 0;
  try {
    await readAuthorizedPatientDemographics(
      recordingPool(() => {
        missingSql += 1;
        return [[]];
      }),
      context({ patientId: null }),
    );
    pass("5 missing patient selection", false, "did not throw");
  } catch (err) {
    pass(
      "5 missing patient selection",
      err instanceof AuthorizationError && missingSql === 0 && geminiCalls === beforeGemini,
      err.message,
    );
  }

  const unauth = recordingPool((sql) => {
    if (/SELECT 1 AS ok/i.test(sql)) return [[]];
    throw new Error(`patients query ran: ${sql.slice(0, 60)}`);
  });
  try {
    await readAuthorizedPatientDemographics(unauth, context());
    pass("6 unauthorized patient", false, "did not throw");
  } catch (err) {
    const patientsRead = unauth.calls.some((sql) => /FROM public\.patients/i.test(sql));
    pass(
      "6 unauthorized patient",
      err instanceof AuthorizationError && !patientsRead && unauth.calls.length === 1,
      `sql=${unauth.calls.length} patientsRead=${patientsRead}`,
    );
  }

  const phrasingOk = PHRASINGS.every(([text, field]) => {
    const found = detectDemographicQuestion(text);
    return found && found.field === field;
  });
  pass(
    "7 demographic phrasings",
    phrasingOk,
    PHRASINGS.filter(([text, field]) => detectDemographicQuestion(text)?.field !== field)
      .map(([text]) => text)
      .join(" | "),
  );

  const clinicalOk = CLINICAL.every((text) => detectDemographicQuestion(text) == null);
  pass(
    "8 clinical questions stay off the fast path",
    clinicalOk,
    CLINICAL.filter((text) => detectDemographicQuestion(text)).join(" | "),
  );

  const geminiBeforeAge = geminiCalls;
  const ageClass = await classifyIntentForTurn("What is the patient's age?", {
    hasPatientContext: true,
    useGemini: true,
  });
  const geminiAfterAge = geminiCalls;
  const diabetesClass = await classifyIntentForTurn("Does this patient have diabetes?", {
    hasPatientContext: true,
    useGemini: true,
  });
  pass(
    "9 no Gemini for supported demographic questions",
    ageClass.source === "demographics" &&
      ageClass.intent === "CLINICAL_QA" &&
      geminiAfterAge === geminiBeforeAge &&
      diabetesClass.source === "chart_question" &&
      diabetesClass.intent === "CLINICAL_QA" &&
      geminiCalls === geminiAfterAge,
    `ageSource=${ageClass.source} diabetesSource=${diabetesClass.source} geminiDelta=${geminiCalls - geminiBeforeAge}`,
  );

  const fastPool = recordingPool((sql) => {
    if (/SELECT 1 AS ok/i.test(sql)) return [[{ ok: 1 }]];
    if (/FROM public\.patients/i.test(sql)) {
      return [[{
        id: patientA,
        first_name: "Andrew",
        last_name: "Collins",
        dob: "1993-06-07",
        gender: "Male",
        mrn: "10001",
      }]];
    }
    throw new Error(`unexpected sql: ${sql.slice(0, 80)}`);
  });
  const answer = await dispatchToHandler({
    prompt: "What is the patient's date of birth?",
    classification: {
      intent: "CLINICAL_QA",
      source: "demographics",
      requiresClinicalRetrieval: false,
    },
    clinicalContext: context(),
    pool: fastPool,
    history: [],
    doctorPreferences: {},
  });
  const sqlText = fastPool.calls.join("\n");
  const fullChart = /raw_transcript|summarized_text|clinical_vector|STRING_AGG|fetchFull/i.test(sqlText);
  pass(
    "10 no full-chart retrieval or vector indexing",
    answer === "The patient's date of birth is June 7, 1993." &&
      fastPool.calls.length === 2 &&
      /FROM public\.patients/i.test(sqlText) &&
      !fullChart,
    `calls=${fastPool.calls.length} answer=${answer}`,
  );

  const direct = recordingPool((sql) => {
    if (/FROM public\.patients/i.test(sql)) {
      return [[{ id: patientA, first_name: "Ada", last_name: "Lovelace", dob: "1815-12-10", gender: "F", mrn: "A1" }]];
    }
    throw new Error(`ownership recheck ran: ${sql.slice(0, 60)}`);
  });
  const row = await readAuthorizedPatientDemographics(direct, context(), {
    recheckOwnership: false,
  });
  pass(
    "10b authorized read is a single patients query",
    direct.calls.length === 1 && row?.mrn === "A1" && !/raw_transcript|clinical_vector/i.test(direct.calls[0]),
    `calls=${direct.calls.length}`,
  );

  const failed = results.filter((item) => !item.ok);
  const noPatientBefore = geminiCalls;
  const noPatientClass = await classifyIntentForTurn("What is the patient's age?", {
    hasPatientContext: false,
    useGemini: true,
  });
  pass(
    "5b demographic text without a selected patient skips Gemini and does not read a chart",
    noPatientClass.source === "demographics" && geminiCalls === noPatientBefore,
    `source=${noPatientClass.source}`,
  );

  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore cleanup failures
  }
  if (failed.length) process.exit(1);
  process.exit(0);
}

main().catch(async (err) => {
  console.error(err);
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
