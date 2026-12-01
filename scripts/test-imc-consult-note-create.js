/**
 * IMC / clinical note CREATE — context + identity safeguards
 *
 * Usage:
 *   node scripts/test-imc-consult-note-create.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
process.env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || "dummy";
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "dummy";

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const aiChatEngine = require("../services/aiChatEngine");
aiChatEngine.runChatEngine = async () =>
  "IMC Consult Note\nReason for consult: headache.\nExam: nonfocal.\n";

const {
  classifyIntentDeterministic,
  INTENTS,
} = require("../router/questionRouter");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  extractClinicalFactsFromPrompt,
  evaluateClinicalIdentityMatch,
  previewClinicalNoteDraftSave,
  METHOD_NAME,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectNoteRetrievalRequest,
} = require("../services/clinicalNoteRetrieval");

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientJennifer = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function ctx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientJennifer,
    encounterId,
    epoch: 1,
    ...overrides,
  });
}

function memoryPool() {
  return {
    async execute(sql, params = []) {
      const text = String(sql);
      if (/SELECT\s+1\s+AS\s+ok/i.test(text)) {
        return [[{ ok: 1 }]];
      }
      if (text.includes("FROM public.patients") && text.includes("WHERE id")) {
        return [
          [
            {
              id: patientJennifer,
              first_name: "Jennifer",
              last_name: "Robinson",
              dob: "1965-04-12",
              gender: "F",
              mrn: "MRN00123469",
            },
          ],
        ];
      }
      if (
        text.includes("FROM public.encounters e") &&
        text.includes("WHERE e.id = ?")
      ) {
        return [
          [
            {
              id: encounterId,
              patient_id: patientJennifer,
              visit_status: "Not Seen",
              provider_id: null,
              resident_id: null,
              date_of_service: "2026-12-01",
              is_delete: false,
              practice_id: practiceA,
              location_name: "Garden City Hospital - IP",
              provider_name: null,
              resident_name: null,
            },
          ],
        ];
      }
      if (text.includes("FROM public.clinical_notes")) {
        return [[]];
      }
      return [[]];
    },
  };
}

async function main() {
  const createShort = "Create a IMC Consult Note";
  const createWithPaste = [
    "Create a IMC Consult Note",
    "",
    "Patient Name: Ronald C. Oster",
    "MRN: MRN99999999",
    "Age: 79-year-old male",
    "Please review the encounter list and visit history for prior admits.",
    "Chief complaint: weakness.",
  ].join("\n");

  pass(
    "1 create IMC is draft intent (not retrieval)",
    Boolean(detectSaveClinicalNoteDraftIntent(createShort)) &&
      detectNoteRetrievalRequest(createShort) === false,
  );

  pass(
    "2 create IMC note type is imc_consult_note",
    detectNoteType(createShort) === "imc_consult_note",
  );

  const detShort = classifyIntentDeterministic(createShort);
  pass(
    "3 short create → WORKFLOW_ACTION + save draft method",
    detShort.intent === INTENTS.WORKFLOW_ACTION &&
      detShort.methodName === METHOD_NAME,
    JSON.stringify({ intent: detShort.intent, method: detShort.methodName }),
  );

  const detPaste = classifyIntentDeterministic(createWithPaste);
  pass(
    "4 create+paste with Patient Name/visit history still draft workflow",
    detPaste.intent === INTENTS.WORKFLOW_ACTION &&
      detPaste.methodName === METHOD_NAME &&
      detPaste.intent !== INTENTS.PATIENT_LOOKUP &&
      detPaste.intent !== INTENTS.ENCOUNTER_LIST,
    JSON.stringify({ intent: detPaste.intent, method: detPaste.methodName }),
  );

  pass(
    "5 prepare-only still not draft save",
    detectSaveClinicalNoteDraftIntent("Prepare a progress note for this patient") ==
      null,
  );

  // Identity mismatch: selected Jennifer vs pasted Ronald
  const mismatch = evaluateClinicalIdentityMatch(
    {
      first_name: "Jennifer",
      last_name: "Robinson",
      mrn: "MRN00123469",
    },
    createWithPaste,
  );
  pass(
    "6 identity mismatch detected (Ronald vs Jennifer)",
    mismatch.ok === false && /Identity mismatch/i.test(mismatch.message),
    mismatch.message?.slice(0, 120),
  );

  const matchOk = evaluateClinicalIdentityMatch(
    {
      first_name: "Jennifer",
      last_name: "Robinson",
      mrn: "MRN00123469",
    },
    "Create an IMC Consult Note\n\nPatient Name: Robinson, Jennifer\nChief complaint: headache.",
  );
  pass("7 matching identity allowed", matchOk.ok === true);

  const noHint = evaluateClinicalIdentityMatch(
    { first_name: "Jennifer", last_name: "Robinson", mrn: "MRN00123469" },
    "Create an IMC Consult Note\n\nChief complaint: headache. Exam nonfocal.",
  );
  pass("8 no identity hint → no false mismatch", noHint.ok === true);

  // Preview with mismatch → noop block, no draft write path
  const previewMismatch = await previewClinicalNoteDraftSave(
    memoryPool(),
    ctx(),
    {
      encounterId,
      noteType: "imc_consult_note",
      clinicalFacts: extractClinicalFactsFromPrompt(createWithPaste),
      hintPrompt: createWithPaste,
    },
  );
  pass(
    "9 preview blocks mismatched pasted identity",
    previewMismatch.noop === true &&
      previewMismatch.identityMismatch === true &&
      /Identity mismatch/i.test(previewMismatch.previewText) &&
      !/confirm/i.test(previewMismatch.previewText),
    previewMismatch.previewText?.slice(0, 160),
  );

  // Matching create preview
  const matchingPrompt = [
    "Create an IMC Consult Note",
    "",
    "Patient Name: Robinson, Jennifer",
    "Chief complaint: headache.",
    "Exam: nonfocal neurologic exam.",
  ].join("\n");
  const previewOk = await previewClinicalNoteDraftSave(memoryPool(), ctx(), {
    encounterId,
    noteType: detectNoteType(matchingPrompt),
    clinicalFacts: extractClinicalFactsFromPrompt(matchingPrompt),
    hintPrompt: matchingPrompt,
  });
  pass(
    "10 matching patient+encounter → draft preview (confirm)",
    previewOk.ok &&
      !previewOk.noop &&
      previewOk.payload?.noteType === "imc_consult_note" &&
      /confirm/i.test(previewOk.previewText) &&
      String(previewOk.encounterId) === encounterId,
    previewOk.previewText?.slice(0, 160),
  );

  // No encounter selected
  const resolvedNeedsEncounter = !ctx({ encounterId: null }).encounterId;
  pass(
    "11 scenario: patient without encounter is detectable",
    resolvedNeedsEncounter === true,
  );

  // Sanitized before/after context payload (for report)
  const before = {
    intent: "PATIENT_LOOKUP or ENCOUNTER_LIST (stolen by paste keywords)",
    methodName: null,
    activePatientId: patientJennifer,
    activeEncounterId: encounterId,
    response: "Please select a patient first to view their encounter list.",
  };
  const after = {
    intent: detPaste.intent,
    methodName: detPaste.methodName,
    activePatientId: patientJennifer,
    activeEncounterId: encounterId,
    noteType: detectNoteType(createWithPaste),
    identityGate: "blocks Ronald vs Jennifer",
  };
  console.log(
    "\nContext payload (sanitized):\n",
    JSON.stringify({ before, after }, null, 2),
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `Results: ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name} — ${f.detail || ""}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
