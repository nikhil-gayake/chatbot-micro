/**
 * IMC / clinical note CREATE from pasted raw clinical text
 *
 * Covers routing, prior-turn facts, identity gate, encounter context,
 * preview/confirm, and non-regression for retrieval.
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
aiChatEngine.runChatEngine = async (prompt) => {
  const p = String(prompt || "");
  if (
    /IMC CONSULT NOTE STRUCTURE/i.test(p) ||
    /imc_consult_note/i.test(p) ||
    /PENDING Sticky Note/i.test(p) ||
    /Laboratory and Imaging Results/i.test(p)
  ) {
    return [
      "Chief Complaint",
      "Stroke evaluation.",
      "",
      "History of Present Illness",
      "Source text summarized without invention.",
      "",
      "Relevant Medical and Surgical History",
      "Not provided.",
      "",
      "Current Medications",
      "Not provided.",
      "",
      "Review of Systems",
      "Not provided.",
      "",
      "Physical Examination",
      "Not provided.",
      "",
      "Vitals",
      "Not provided.",
      "",
      "Laboratory and Imaging Results",
      "Not provided.",
      "",
      "Assessment",
      "Per source only.",
      "",
      "Plan and Recommendations",
      "Per source only.",
    ].join("\n");
  }
  return "Clinical note draft body from facts only.\n";
};

const {
  classifyIntentDeterministic,
  INTENTS,
} = require("../router/questionRouter");
const {
  createClinicalContext,
  resolvePatientContextTransition,
  resolvePatientIdFromPracticeEncounter,
} = require("../services/clinicalContextService");
const {
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  extractClinicalFactsFromPrompt,
  collectClinicalFactsFromPromptAndHistory,
  looksLikeRawClinicalPaste,
  evaluateClinicalIdentityMatch,
  previewClinicalNoteDraftSave,
  METHOD_NAME: DRAFT_METHOD,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectSaveStickyNoteIntent,
  previewStickyNoteSave,
  METHOD_NAME: STICKY_METHOD,
  NOTE_TYPE_IMC,
} = require("../services/actions/stickyNoteSaveAction");
const {
  detectNoteRetrievalRequest,
} = require("../services/clinicalNoteRetrieval");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");
const {
  ensureSaveEncounterStickyNoteMethod,
} = require("../services/apiMethods/methods/saveEncounterStickyNoteMethod");
const {
  prepareMethodCall,
  clearMethodsForTests,
} = require("../services/apiMethods/methodRegistry");

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientJennifer = "33333333-3333-4333-8333-333333333333";
const patientMadison = "1ea9a716-8e36-4248-b5e7-e6984d13adac";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterMadison = "b8a85ecc-eb80-4104-9a4e-2450a22a1a28";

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

function memoryPool(patientRow = null) {
  const patient = patientRow || {
    id: patientJennifer,
    first_name: "Jennifer",
    last_name: "Robinson",
    dob: "1965-04-12",
    gender: "F",
    mrn: "MRN00123469",
  };
  return {
    async execute(sql, params = []) {
      const text = String(sql);
      if (/SELECT\s+1\s+AS\s+ok/i.test(text)) {
        return [[{ ok: 1 }]];
      }
      if (
        text.includes("FROM public.patients") &&
        (text.includes("WHERE id") || text.includes("WHERE p.id"))
      ) {
        return [[patient]];
      }
      if (
        text.includes("FROM public.encounters e") &&
        text.includes("WHERE e.id = ?")
      ) {
        const eid = params[0];
        return [
          [
            {
              id: eid,
              patient_id: patient.id,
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
  clearMethodsForTests();
  ensureSaveEncounterStickyNoteMethod();
  ensureSaveClinicalNoteDraftMethod();

  const rawClinical = [
    "Chief Complaint: Stroke",
    "UPDATES:",
    "10/26/2026 Patient examined with spouse at bedside.",
    "Physical Exam:",
    "Last Recorded Vitals: Blood pressure 154/92, pulse 115",
    "NIHSS Total: 18",
    "ROS: A 14 system review of systems was performed and is negative except as stated in HPI.",
    "Case summary:",
    "Ronald C Oster is a 79-year-old male with PMHx of atrial fibrillation.",
    "Assessment",
    "- Recent stroke in right corona radiata infarct",
    "Recommendations:",
    "- NIHSS 18 today",
    "- Continue Warfarin 2.5 mg daily",
  ].join("\n");

  // 1) Raw clinical text + Create IMC → Sticky API (not draft)
  const sameMsg = `${rawClinical}\n\nCreate a IMC Consult Note`;
  pass(
    "1 raw text + Create IMC → sticky intent (not retrieval/draft)",
    Boolean(detectSaveStickyNoteIntent(sameMsg)?.matched) &&
      detectSaveClinicalNoteDraftIntent(sameMsg) == null &&
      detectNoteRetrievalRequest(sameMsg) === false &&
      classifyIntentDeterministic(sameMsg).methodName === STICKY_METHOD,
  );

  // 2) Same message variants
  const phrases = [
    "Create a IMC Consult Note",
    "Generate IMC Consult Note",
    "Genreate a IMC consult note",
    "Prepare an IMC consultation note",
    "Convert this into an IMC consult note",
    "Create a consult note using this information",
    "Prepare a consultation note from the above details",
    "Summarize this clinical document into an IMC Consult Note",
  ];
  let phraseOk = true;
  for (const phrase of phrases) {
    const p = `${rawClinical}\n\n${phrase}`;
    if (
      !detectSaveStickyNoteIntent(p)?.matched ||
      detectSaveClinicalNoteDraftIntent(p) ||
      classifyIntentDeterministic(p).methodName !== STICKY_METHOD
    ) {
      phraseOk = false;
      pass(`2 phrase fails: ${phrase}`, false);
      break;
    }
  }
  if (phraseOk) {
    pass("2 all IMC create phrase variants route to sticky method", true);
  }

  // 3) Raw text prior turn, command next turn
  const priorFacts = collectClinicalFactsFromPromptAndHistory(
    "Create a IMC Consult Note",
    [{ role: "user", content: rawClinical }],
  );
  pass(
    "3 prior-turn raw paste recovered for create-only follow-up",
    looksLikeRawClinicalPaste(rawClinical) &&
      priorFacts.length >= 80 &&
      /Ronald C Oster/i.test(priorFacts),
    `factsLen=${priorFacts.length}`,
  );

  const preparedFollowUp = await prepareMethodCall(STICKY_METHOD, {
    clinicalContext: ctx(),
    payload: {
      hintPrompt: "Create a IMC Consult Note",
      noteType: NOTE_TYPE_IMC,
    },
    history: [{ role: "user", content: rawClinical }],
    pool: memoryPool(),
  });
  pass(
    "3b prepareMethodCall attaches prior paste as clinicalFacts + encounter",
    preparedFollowUp.ok &&
      String(preparedFollowUp.payload?.encounterId) === encounterId &&
      String(preparedFollowUp.payload?.clinicalFacts || "").length >= 80,
    JSON.stringify({
      ok: preparedFollowUp.ok,
      encounterId: preparedFollowUp.payload?.encounterId || null,
      factsLen: String(preparedFollowUp.payload?.clinicalFacts || "").length,
      missing: preparedFollowUp.missing || null,
    }),
  );

  // 4) Patient + encounter both selected → sticky preview confirm
  const matchingPrompt = [
    "Create an IMC Consult Note",
    "",
    "Patient Name: Robinson, Jennifer",
    "MRN: MRN00123469",
    "Chief complaint: headache.",
    "Exam: nonfocal neurologic exam.",
    "Assessment: migraine.",
    "Plan: follow up.",
  ].join("\n");
  const previewOk = await previewStickyNoteSave(memoryPool(), ctx(), {
    encounterId,
    clinicalFacts: extractClinicalFactsFromPrompt(matchingPrompt),
    hintPrompt: matchingPrompt,
  });
  pass(
    "4 patient+encounter selected → sticky preview (confirm), correct ids",
    previewOk.ok &&
      !previewOk.noop &&
      previewOk.payload?.note_type === NOTE_TYPE_IMC &&
      String(previewOk.payload?.encounterId) === encounterId &&
      /confirm/i.test(previewOk.previewText) &&
      /headache/i.test(previewOk.payload?.raw_transcript || "") &&
      /migraine/i.test(previewOk.payload?.raw_transcript || "") &&
      !/Not provided\./i.test(previewOk.payload?.raw_transcript || ""),
    previewOk.previewText?.slice(0, 140),
  );

  // 5) Patient selected, encounter missing → ask encounter (needsInput)
  const preparedNoEnc = await prepareMethodCall(STICKY_METHOD, {
    clinicalContext: ctx({ encounterId: null }),
    payload: {
      hintPrompt: matchingPrompt,
      noteType: NOTE_TYPE_IMC,
      clinicalFacts: extractClinicalFactsFromPrompt(matchingPrompt),
    },
    history: [],
    pool: memoryPool(),
  });
  pass(
    "5 patient without encounter → needs encounter input (no silent write)",
    preparedNoEnc.ok === false &&
      preparedNoEnc.needsInput === true &&
      Array.isArray(preparedNoEnc.missing) &&
      preparedNoEnc.missing.some(
        (m) => m.key === "encounterId" || m.field === "encounterId",
      ),
    JSON.stringify({
      ok: preparedNoEnc.ok,
      needsInput: preparedNoEnc.needsInput,
      missing: preparedNoEnc.missing,
    }),
  );

  // 6) No patient — create intent still detected as sticky workflow
  pass(
    "6 no-patient create intent still classified as sticky workflow",
    classifyIntentDeterministic(sameMsg).methodName === STICKY_METHOD &&
      classifyIntentDeterministic(sameMsg).intent === INTENTS.WORKFLOW_ACTION,
  );

  // 7) Patient switch requires epoch (no silent inherit)
  const patientSwitchNeedsEpoch = resolvePatientContextTransition({
    sessionPatientId: patientJennifer,
    requestPatientId: patientMadison,
    sessionEpoch: 1,
    clientEpoch: null,
  });
  pass(
    "7 patient switch without epoch is stale (no silent context inherit)",
    patientSwitchNeedsEpoch.type === "stale",
  );

  // 8) Large raw clinical text still create via sticky
  const large = `${"Date BP HR Temp\n10/23/2026 120/80 72 98.6\n".repeat(60)}\n${rawClinical}\nCreate a IMC Consult Note`;
  pass(
    "8 large raw clinical paste + create still sticky workflow",
    Boolean(detectSaveStickyNoteIntent(large)?.matched) &&
      detectSaveClinicalNoteDraftIntent(large) == null &&
      classifyIntentDeterministic(large).methodName === STICKY_METHOD,
  );

  // 9) Unrelated patient name in paste vs selected Madison/Jennifer
  const ronaldPaste = [
    "Create a IMC Consult Note",
    "",
    "Case summary:",
    "Ronald C Oster is a 79-year-old male with atrial fibrillation.",
    "Chief Complaint: Stroke",
    "Assessment: recent infarct",
  ].join("\n");
  const mismatchYearOld = evaluateClinicalIdentityMatch(
    {
      first_name: "Madison",
      last_name: "Hill",
      mrn: "MRN00234574",
    },
    ronaldPaste,
  );
  pass(
    "9 year-old intro identity mismatch blocks wrong-patient save",
    mismatchYearOld.ok === false && /Identity mismatch/i.test(mismatchYearOld.message),
    mismatchYearOld.message?.slice(0, 140),
  );

  const labeledMismatch = evaluateClinicalIdentityMatch(
    {
      first_name: "Jennifer",
      last_name: "Robinson",
      mrn: "MRN00123469",
    },
    [
      "Create a IMC Consult Note",
      "Patient Name: Ronald C. Oster",
      "MRN: MRN99999999",
      "Chief complaint: weakness.",
    ].join("\n"),
  );
  pass(
    "9b labeled Patient Name/MRN mismatch blocks save",
    labeledMismatch.ok === false,
  );

  const previewMismatch = await previewStickyNoteSave(
    memoryPool(),
    ctx(),
    {
      encounterId,
      clinicalFacts: extractClinicalFactsFromPrompt(ronaldPaste),
      hintPrompt: ronaldPaste,
    },
  );
  pass(
    "9c preview noop on identity mismatch (no confirm/write)",
    previewMismatch.noop === true &&
      previewMismatch.identityMismatch === true &&
      !/confirm/i.test(previewMismatch.previewText || ""),
  );

  // 10) Sparse clinical text → sticky API gets the user text as-is (no LLM rewrite)
  const sparse = [
    "Create an IMC Consult Note",
    "Patient Name: Robinson, Jennifer",
    "Chief complaint: headache only. No exam documented.",
  ].join("\n");
  const sparseFacts = extractClinicalFactsFromPrompt(sparse);
  const sparsePreview = await previewStickyNoteSave(memoryPool(), ctx(), {
    encounterId,
    clinicalFacts: sparseFacts,
    hintPrompt: sparse,
  });
  pass(
    "10 sparse clinical text passes through to sticky raw_transcript",
    sparsePreview.ok &&
      !sparsePreview.noop &&
      sparsePreview.payload?.raw_transcript === sparseFacts &&
      /headache only/i.test(sparsePreview.payload?.raw_transcript || "") &&
      !/Not provided\./i.test(sparsePreview.payload?.raw_transcript || ""),
  );

  // 11) Generated sticky preview asks confirm
  pass(
    "11 generated sticky preview asks explicit confirm",
    /Reply "confirm" to create this Pending Sticky Note/i.test(
      previewOk.previewText || "",
    ),
  );

  // 12) Successful sticky payload targets correct encounter (sticky API args)
  pass(
    "12 sticky payload encounter/note_type/action for sticky API",
    previewOk.payload?.encounterId === encounterId &&
      previewOk.payload?.note_type === NOTE_TYPE_IMC &&
      previewOk.payload?.action === "pend" &&
      previewOk.payload?.is_autosave === false,
    JSON.stringify({
      encounterId: previewOk.payload?.encounterId,
      note_type: previewOk.payload?.note_type,
      action: previewOk.payload?.action,
      is_autosave: previewOk.payload?.is_autosave,
    }),
  );

  // 13) Cancelled preview = no DB write (noop/cancel contract)
  pass(
    "13 cancel path: preview states no chart write yet",
    /No chart write has been performed yet/i.test(previewOk.previewText || ""),
  );

  // 14) Retrieval still independent
  pass(
    "14 retrieval request still retrieval (not create sticky/draft)",
    detectNoteRetrievalRequest("Provide the IMC consult note for this encounter") ===
      true &&
      detectSaveClinicalNoteDraftIntent(
        "Provide the IMC consult note for this encounter",
      ) == null &&
      detectSaveStickyNoteIntent(
        "Provide the IMC consult note for this encounter",
      ) == null,
  );

  // Chrome / Case summary regression (user reproduction)
  const chromeAndCaseSummary = [
    "Robinson,  Jennifer.",
    "MRN: MRN00123469 · DOB: Apr 29, 1979 (47y)",
    "",
    "Try: encounter list · seen this one · add: fever 3 days and summarize the note — or ask in your own words.",
    "",
    "You:",
    rawClinical,
    "",
    "Create a IMC Consult Note",
  ].join("\n");
  const detChrome = classifyIntentDeterministic(chromeAndCaseSummary);
  pass(
    "R1 reproduction paste routes to save_encounter_sticky_note (not encounter list/draft)",
    detChrome.methodName === STICKY_METHOD &&
      detChrome.intent === INTENTS.WORKFLOW_ACTION &&
      detChrome.intent !== INTENTS.ENCOUNTER_LIST,
    JSON.stringify({ intent: detChrome.intent, method: detChrome.methodName }),
  );

  // Progress note draft path remains available
  pass(
    "R2 progress note still uses clinical note draft method",
    Boolean(
      detectSaveClinicalNoteDraftIntent(
        "Generate a progress note and save without signing",
      ),
    ) &&
      classifyIntentDeterministic(
        "Generate a progress note and save without signing",
      ).methodName === DRAFT_METHOD,
  );

  // Encounter-only recovers patient
  const recovered = await resolvePatientIdFromPracticeEncounter(
    memoryPool({
      id: patientMadison,
      first_name: "Madison",
      last_name: "Hill",
      mrn: "MRN00234574",
      dob: "1978-01-12",
      gender: "M",
    }),
    encounterMadison,
    practiceA,
  );
  pass(
    "R2 encounterId recovers practice patient when patientId omitted",
    recovered === patientMadison,
    recovered,
  );

  const firstBind = resolvePatientContextTransition({
    sessionPatientId: null,
    requestPatientId: patientMadison,
    sessionEpoch: 1,
    clientEpoch: null,
  });
  pass(
    "R3 first patient bind on empty session is switch",
    firstBind.type === "switch" && firstBind.toPatientId === patientMadison,
  );

  // Sanitized report payload
  console.log(
    "\nContext payload (sanitized):\n",
    JSON.stringify(
      {
        before: {
          intent: "ENCOUNTER_LIST (stolen by tip chrome / Case summary)",
          response: "Please select a patient first to view their encounter list.",
          hasPatientId: true,
          hasEncounterId: true,
        },
        after: {
          intent: detChrome.intent,
          methodName: detChrome.methodName,
          noteType: detectNoteType(chromeAndCaseSummary),
          identityGate: "blocks Ronald vs selected patient",
          priorTurnFacts: "collectClinicalFactsFromPromptAndHistory",
        },
      },
      null,
      2,
    ),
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
