/**
 * IMC note generation vs summarized-note extraction + patient/DOS encounter resolve
 *
 * Usage:
 *   node scripts/test-imc-dos-encounter-resolve.js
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

const nl = String.fromCharCode(10);
const {
  classifyIntentDeterministic,
  INTENTS,
} = require("../router/questionRouter");
const {
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  collectClinicalFactsFromPromptAndHistory,
  evaluateClinicalIdentityMatch,
  resolveEncounterTargetForWrite,
  previewClinicalNoteDraftSave,
  METHOD_NAME: DRAFT_METHOD,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectSaveStickyNoteIntent,
  METHOD_NAME: STICKY_METHOD,
} = require("../services/actions/stickyNoteSaveAction");
const {
  ensureSaveEncounterStickyNoteMethod,
} = require("../services/apiMethods/methods/saveEncounterStickyNoteMethod");
const {
  detectClinicalSummaryExtractionIntent,
  detectBulkClinicalSummaryExtractionIntent,
} = require("../services/actions/clinicalSummaryExtractionAction");
const {
  detectNoteRetrievalRequest,
} = require("../services/clinicalNoteRetrieval");
const {
  extractDates,
} = require("../services/actions/encounterTargetResolver");
const {
  extractPatientQueryDeterministic,
  hasPatientSearchCriteria,
} = require("../utils/patientSearch");
const {
  resolveNamedWorklistTarget,
  matchNamedPatientInWorklistItems,
  compactWorklistItems,
} = require("../services/actions/namedWorklistTargetResolver");
const {
  detectPracticeWorklistIntent,
} = require("../services/practiceWorklistService");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");
const {
  prepareMethodCall,
} = require("../services/apiMethods/methodRegistry");
const { deriveSessionContext, SESSION_CONTEXTS } = require("../services/sessionContextService");

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientWalter = "22222222-2222-4222-8222-222222222222";
const patientJean = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterWalter = "9bb0a10c-4b70-481b-99a0-f8cae045ae7d";
const encounterWalterOther = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const rawJean = [
  "NEUROLOGY CONSULTATION",
  "Patient Name: Jean Johnson",
  "DOB: 07/17/1957",
  "MRN: 119476653",
  "Current Medications: Aspirin 81 mg daily",
  "Laboratory Results: CBC pending",
  "Imaging: CT head",
  "What imaging modality was used is documented above.",
  "Assessment: possible stroke",
  "Recommendations: continue current regimen",
].join(nl);

function memoryPool(patientRow) {
  const patient = patientRow || {
    id: patientWalter,
    first_name: "Walter",
    last_name: "Lashar",
    dob: "1950-01-01",
    gender: "M",
    mrn: "23523472",
  };
  return {
    async execute(sql, params = []) {
      const text = String(sql);
      if (/SELECT\s+1\s+AS\s+ok/i.test(text)) return [[{ ok: 1 }]];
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
        return [
          [
            {
              id: params[0],
              patient_id: patient.id,
              visit_status: "Not Seen",
              provider_id: null,
              resident_id: null,
              date_of_service: "2026-12-03",
              is_delete: false,
              practice_id: practiceA,
              location_name: "Garden City Hospital - IP",
              provider_name: null,
              resident_name: null,
            },
          ],
        ];
      }
      if (
        text.includes("FROM public.encounters e") &&
        text.includes("e.patient_id = ?")
      ) {
        return [
          [
            {
              id: encounterWalter,
              date_of_service: "2026-12-03",
              visit_status: "Not Seen",
              visit_type: null,
              provider_id: null,
              fin: null,
              mrn: patient.mrn,
              bed_assignment: null,
              is_signed_notes: false,
              created_at: "2026-12-03",
              location_name: "Garden City",
              practice_id: practiceA,
              provider_name: null,
            },
            {
              id: encounterWalterOther,
              date_of_service: "2026-11-01",
              visit_status: "Completed",
              visit_type: null,
              provider_id: null,
              fin: null,
              mrn: patient.mrn,
              bed_assignment: null,
              is_signed_notes: false,
              created_at: "2026-11-01",
              location_name: "Garden City",
              practice_id: practiceA,
              provider_name: null,
            },
          ],
        ];
      }
      if (text.includes("FROM public.clinical_notes")) return [[]];
      return [[]];
    },
  };
}

async function main() {
  ensureSaveClinicalNoteDraftMethod();
  ensureSaveEncounterStickyNoteMethod();

  // 1) New IMC note generation with raw text (must NOT be extract / draft)
  const genPaste = `${rawJean}${nl}${nl}Generate IMC Consult Note for this patient`;
  const det1 = classifyIntentDeterministic(genPaste);
  pass(
    "1 generate IMC with paste → sticky, not extract/draft",
    Boolean(detectSaveStickyNoteIntent(genPaste)?.matched) &&
      detectSaveClinicalNoteDraftIntent(genPaste) == null &&
      det1.methodName === STICKY_METHOD &&
      detectClinicalSummaryExtractionIntent(genPaste) == null &&
      detectBulkClinicalSummaryExtractionIntent(genPaste) == null,
    JSON.stringify({
      intent: det1.intent,
      method: det1.methodName,
      extract: Boolean(detectClinicalSummaryExtractionIntent(genPaste)),
    }),
  );

  // 2) Existing note retrieval
  pass(
    "2 existing note retrieval still retrieval",
    detectNoteRetrievalRequest(
      "Show me the original consultation note",
    ) === true &&
      detectSaveClinicalNoteDraftIntent(
        "Show me the original consultation note",
      ) == null,
  );

  // 3) Existing note summarization (bare) is not create-draft
  pass(
    "3 bare summarize existing note is not create-draft",
    detectSaveClinicalNoteDraftIntent("Summarize the saved clinical note") ==
      null,
  );

  // 4) Patient name + DOS → one encounter (worklist)
  const items = compactWorklistItems([
    {
      encounterId: encounterWalter,
      patientId: patientWalter,
      patientName: "Walter Lashar",
      mrn: "23523472",
      dateOfService: "2026-12-03",
      visitStatus: "Not Seen",
    },
    {
      encounterId: encounterWalterOther,
      patientId: patientWalter,
      patientName: "Walter Lashar",
      mrn: "23523472",
      dateOfService: "2026-11-01",
      visitStatus: "Completed",
    },
  ]);
  const named = resolveNamedWorklistTarget({
    prompt: "patient WALTER LASHAR DOS 2026-12-03",
    history: [],
    collectionRef: { collectionId: "c1", items },
  });
  pass(
    "4 patient + DOS resolves one worklist encounter",
    named.status === "worklist_unique" &&
      String(named.encounterId) === encounterWalter &&
      String(named.patientId) === patientWalter,
    JSON.stringify(named),
  );

  // 5) Patient + DOS with multiple same-day → ambiguous
  const multiSameDay = matchNamedPatientInWorklistItems(
    compactWorklistItems([
      {
        encounterId: encounterWalter,
        patientId: patientWalter,
        patientName: "Walter Lashar",
        dateOfService: "2026-12-03",
      },
      {
        encounterId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        patientId: patientWalter,
        patientName: "Walter Lashar",
        dateOfService: "2026-12-03",
      },
    ]),
    { name: "Lashar, Walter", dos: "2026-12-03" },
  );
  pass(
    "5 patient + DOS with two same-day encounters is ambiguous",
    multiSameDay.status === "ambiguous" && multiSameDay.matches.length === 2,
  );

  // 6) DOS without patient — dates parse; patient query empty
  pass(
    "6 DOS alone parses date and has no patient name query",
    extractDates("for this DOS 2026/12/03")[0] === "2026-12-03" &&
      !hasPatientSearchCriteria(
        extractPatientQueryDeterministic("for this DOS 2026/12/03"),
      ),
    JSON.stringify({
      dates: extractDates("for this DOS 2026/12/03"),
      q: extractPatientQueryDeterministic("for this DOS 2026/12/03"),
    }),
  );

  // 7) Patient selected, encounter missing → needsInput
  const ctxPatientOnly = createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientWalter,
    encounterId: null,
    epoch: 1,
  });
  const preparedNoEnc = await prepareMethodCall(STICKY_METHOD, {
    clinicalContext: ctxPatientOnly,
    payload: {
      hintPrompt: "Generate IMC Consult Note for this patient",
      noteType: "imc_consult_note",
      clinicalFacts: rawJean,
    },
    history: [{ role: "user", content: rawJean }],
    pool: memoryPool(),
  });
  // With encounters in pool, sole? No — two encounters, no DOS in hint → needs encounter
  pass(
    "7 patient without encounter/DOS → needs encounter input",
    preparedNoEnc.ok === false && preparedNoEnc.needsInput === true,
    JSON.stringify({
      ok: preparedNoEnc.ok,
      needsInput: preparedNoEnc.needsInput,
      missing: preparedNoEnc.missing,
    }),
  );

  // 8) Worklist collection followed by patient + DOS
  pass(
    "8 worklist then patient+DOS selects exact encounter",
    named.status === "worklist_unique" &&
      String(named.encounterId) === encounterWalter,
  );

  // 9) Session context ENCOUNTER when both bound
  pass(
    "9 deriveSessionContext ENCOUNTER when patient+encounter set",
    deriveSessionContext({
      patientId: patientWalter,
      encounterId: encounterWalter,
    }) === SESSION_CONTEXTS.ENCOUNTER,
  );

  // 10) Identity mismatch Jean paste vs Walter selected
  const mismatch = evaluateClinicalIdentityMatch(
    {
      first_name: "Walter",
      last_name: "Lashar",
      mrn: "23523472",
    },
    rawJean,
  );
  pass(
    "10 Jean paste vs Walter selected → identity mismatch",
    mismatch.ok === false && /Identity mismatch/i.test(mismatch.message || ""),
  );

  // 11) Matching patient+encounter permits preview
  const matchingPrompt = [
    "Generate IMC Consult Note for this patient",
    "",
    "Patient Name: Lashar, Walter",
    "MRN: 23523472",
    "Chief complaint: weakness.",
    "Exam: nonfocal.",
    "Assessment: TIA vs stroke.",
    "Plan: admit.",
  ].join(nl);
  const ctxEnc = createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientWalter,
    encounterId: encounterWalter,
    epoch: 1,
  });
  const previewOk = await previewClinicalNoteDraftSave(memoryPool(), ctxEnc, {
    encounterId: encounterWalter,
    noteType: detectNoteType(matchingPrompt),
    clinicalFacts: matchingPrompt,
    hintPrompt: matchingPrompt,
  });
  pass(
    "11 matching identity permits draft preview (confirm)",
    previewOk.ok &&
      !previewOk.noop &&
      !previewOk.identityMismatch &&
      /confirm/i.test(previewOk.previewText || ""),
    previewOk.previewText?.slice(0, 120),
  );

  // 12) Confirmation payload targets exact encounter
  pass(
    "12 preview payload encounter is exact validated id",
    String(previewOk.payload?.encounterId) === encounterWalter &&
      previewOk.payload?.status === "Draft" &&
      previewOk.payload?.is_finalize === false,
  );

  // 13) Cancel / preview states no write yet
  pass(
    "13 preview states no chart write yet (cancel-safe)",
    /No chart write has been performed yet/i.test(previewOk.previewText || ""),
  );

  // 14) Normal worklist still works
  pass(
    "14 normal worklist query still detected",
    Boolean(detectPracticeWorklistIntent("show today's encounters")) &&
      classifyIntentDeterministic("show today's encounters").intent ===
        INTENTS.PRACTICE_WORKFLOW,
  );

  // Extra: DOS resolve against authorized encounter list
  const resolvedDos = resolveEncounterTargetForWrite({
    prompt: "for this DOS 2026/12/03",
    history: [
      { role: "user", content: "Generate IMC Consult Note for this patient" },
    ],
    clinicalContext: ctxPatientOnly,
    encounters: [
      {
        encounterId: encounterWalter,
        dateOfService: "2026-12-03",
      },
      {
        encounterId: encounterWalterOther,
        dateOfService: "2026-11-01",
      },
    ],
  });
  pass(
    "extra DOS 2026/12/03 resolves unique encounter (no latest fallback)",
    resolvedDos.encounterId === encounterWalter &&
      resolvedDos.reason === "prompt_date_unique",
    JSON.stringify(resolvedDos),
  );

  // Extra: patient query parse
  const q = extractPatientQueryDeterministic(
    "patient WALTER LASHAR DOS 2026-12-03",
  );
  pass(
    "extra patient WALTER LASHAR parses as Lashar, Walter",
    /lashar/i.test(q.name || "") && /walter/i.test(q.name || ""),
    JSON.stringify(q),
  );

  // Extra: prior paste facts recovered
  const facts = collectClinicalFactsFromPromptAndHistory(
    "Generate IMC Consult Note for this patient",
    [{ role: "user", content: rawJean }],
  );
  pass(
    "extra prior Jean paste recovered for generate-only follow-up",
    /Jean Johnson/i.test(facts) && facts.length >= 80,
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
