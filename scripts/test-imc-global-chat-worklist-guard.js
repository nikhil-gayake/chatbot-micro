/**
 * Regression: Global Chat IMC consult note generation must NEVER route to
 * practice worklist / bulk unassigned review.
 *
 * Usage:
 *   node scripts/test-imc-global-chat-worklist-guard.js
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

const {
  classifyIntentDeterministic,
  INTENTS,
} = require("../router/questionRouter");
const {
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  collectClinicalFactsFromPromptAndHistory,
  looksLikeRawClinicalPaste,
  extractIdentityHintsFromClinicalText,
  buildPatientLookupQueryFromClinicalHints,
  normalizePastedDobToYmd,
  evaluateClinicalIdentityMatch,
  METHOD_NAME: DRAFT_METHOD,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectSaveStickyNoteIntent,
  METHOD_NAME: STICKY_METHOD,
} = require("../services/actions/stickyNoteSaveAction");
const {
  detectPracticeWorklistIntent,
} = require("../services/practiceWorklistService");
const {
  detectBulkAssignReviewIntent,
} = require("../services/actions/bulkAssignProviderAction");
const {
  detectNoteRetrievalRequest,
} = require("../services/clinicalNoteRetrieval");

const rawClinical = [
  "NEUROLOGY CONSULTATION",
  "Attending physician attestation present.",
  "Patient Name: Jean Johnson",
  "DOB: 07/17/1957",
  "MRN: 119476653",
  "Chief Complaint: Stroke evaluation",
  "History of Present Illness: Patient examined with spouse at bedside.",
  "Physical Examination: nonfocal deficits noted in source.",
  "Last Recorded Vitals: Blood pressure 154/92, pulse 115",
  "Labs and Imaging: CT head pending review in source text.",
  "Assessment: Possible infarct — uncertainty preserved from source.",
  "Recommendations: Continue current regimen per source only.",
].join("\n");

function assertStickyImc(label, prompt) {
  const sticky = detectSaveStickyNoteIntent(prompt);
  const draft = detectSaveClinicalNoteDraftIntent(prompt);
  const det = classifyIntentDeterministic(prompt);
  const wl = detectPracticeWorklistIntent(prompt);
  const bulk = detectBulkAssignReviewIntent(prompt);
  const ok =
    Boolean(sticky?.matched) &&
    !draft &&
    det.intent === INTENTS.WORKFLOW_ACTION &&
    det.methodName === STICKY_METHOD &&
    wl == null &&
    bulk == null;
  pass(
    label,
    ok,
    JSON.stringify({
      sticky: Boolean(sticky?.matched),
      draft: Boolean(draft),
      intent: det.intent,
      method: det.methodName,
      noteType: detectNoteType(prompt),
      wlAssignment: wl?.assignment || null,
      bulk: Boolean(bulk),
    }),
  );
}

async function main() {
  // 1) Global Chat + raw clinical document + Generate IMC Consult Note
  assertStickyImc(
    "1 Global Chat paste + Generate IMC → sticky (not worklist/draft)",
    `${rawClinical}\n\nGenerate a IMC consult note`,
  );

  // 2) Typo Genreate
  assertStickyImc(
    "2 Genreate typo → sticky (not NOTE/worklist/draft)",
    "Genreate a IMC consult note",
  );
  assertStickyImc(
    "2b Genreate with prior-style paste in same message",
    `${rawClinical}\n\nGenreate a IMC consult note`,
  );

  // 3) Raw text + command same message
  assertStickyImc(
    "3 raw text + command same message",
    `${rawClinical}\n\nCreate a IMC Consult Note`,
  );

  // 4) Raw text prior turn, generation command next
  const priorFacts = collectClinicalFactsFromPromptAndHistory(
    "Generate a IMC consult note",
    [{ role: "user", content: rawClinical }],
  );
  pass(
    "4 prior-turn paste recovered for generate-only follow-up",
    looksLikeRawClinicalPaste(rawClinical) &&
      priorFacts.length >= 80 &&
      /Jean Johnson/i.test(priorFacts) &&
      Boolean(detectSaveStickyNoteIntent("Generate a IMC consult note")?.matched) &&
      detectSaveClinicalNoteDraftIntent("Generate a IMC consult note") == null,
    `factsLen=${priorFacts.length}`,
  );

  // 5) Global Chat no patient — identity hints extracted (unverified)
  const hints = extractIdentityHintsFromClinicalText(rawClinical);
  const query = buildPatientLookupQueryFromClinicalHints(hints);
  pass(
    "5 identity hints Jean Johnson / MRN / DOB extracted (unverified)",
    hints?.fullName &&
      /Jean/i.test(hints.fullName) &&
      hints.mrn === "119476653" &&
      normalizePastedDobToYmd(hints.dob) === "1957-07-17" &&
      query?.mrn === "119476653",
    JSON.stringify({ hints, query }),
  );

  // 6) Patient-level without encounter still classified as sticky workflow
  pass(
    "6 patient-level create still sticky method (encounter asked later by prepare)",
    classifyIntentDeterministic("Generate an IMC consultation note").methodName ===
      STICKY_METHOD,
  );

  // 7) Encounter-level selection with matching patient — identity ok
  const match = evaluateClinicalIdentityMatch(
    {
      first_name: "Jean",
      last_name: "Johnson",
      mrn: "119476653",
      dob: "1957-07-17",
    },
    rawClinical,
  );
  pass("7 matching selected patient passes identity gate", match.ok === true);

  // 8) Pasted text identifies different patient than selected
  const mismatch = evaluateClinicalIdentityMatch(
    {
      first_name: "Jennifer",
      last_name: "Robinson",
      mrn: "MRN00123469",
    },
    rawClinical,
  );
  pass(
    "8 different selected patient blocked by identity gate",
    mismatch.ok === false && /Identity mismatch/i.test(mismatch.message || ""),
  );

  // 9) Pasted text has no patient identifiers — still draft routing
  const noIdPaste = [
    "Chief Complaint: headache",
    "HPI: intermittent for 2 days",
    "Physical Exam: nonfocal",
    "Assessment: migraine vs tension",
    "Recommendations: follow up",
    "",
    "Prepare an IMC consult note",
  ].join("\n");
  assertStickyImc("9 no identifiers still routes to sticky", noIdPaste);
  pass(
    "9b no identifiers → null hints",
    extractIdentityHintsFromClinicalText(
      "Chief Complaint: headache\nHPI: intermittent\nAssessment: unclear",
    ) == null,
  );

  // 10) Normal worklist request still works
  const wlPrompt = "Provide me a list of patients for 12/02/2026";
  const wl = detectPracticeWorklistIntent(wlPrompt);
  const wlDet = classifyIntentDeterministic(wlPrompt);
  // 12/02/2026 is MDY/DMY-ambiguous → dos may be null with dateError; intent must
  // still be PRACTICE_WORKFLOW (never draft / never dump unassigned by default).
  pass(
    "10 normal worklist request still detected",
    Boolean(wl) &&
      !detectSaveClinicalNoteDraftIntent(wlPrompt) &&
      wlDet.intent === INTENTS.PRACTICE_WORKFLOW &&
      (wl.assignment || "any") === "any",
    JSON.stringify({
      intent: wlDet.intent,
      dos: wl?.dos || null,
      dateError: Boolean(wl?.dateError),
      assignment: wl?.assignment || null,
    }),
  );
  const wlIso = detectPracticeWorklistIntent(
    "Provide me a list of patients for 2026-12-02",
  );
  pass(
    "10c ISO date worklist resolves DOS",
    Boolean(wlIso) && String(wlIso.dos) === "2026-12-02",
    JSON.stringify({ dos: wlIso?.dos || null }),
  );

  const unassignedWl = detectPracticeWorklistIntent(
    "show today's unassigned encounters",
  );
  pass(
    "10b unassigned worklist still works",
    unassignedWl?.assignment === "unassigned" &&
      !detectSaveClinicalNoteDraftIntent("show today's unassigned encounters"),
  );

  // 11) Existing clinical note retrieval still works
  pass(
    "11 existing consult note retrieval still retrieval",
    detectNoteRetrievalRequest(
      "Show me the patient's existing consultation note",
    ) === true &&
      detectSaveClinicalNoteDraftIntent(
        "Show me the patient's existing consultation note",
      ) == null,
  );

  // 12) Existing note summarization — sticky summarize stays out of create-draft
  // (modify/summarize sticky is a separate method; create detector must not steal
  // bare "summarize the note" without IMC/consult create language).
  pass(
    "12 bare summarize existing note is not create-draft",
    detectSaveClinicalNoteDraftIntent("Summarize the existing clinical note") ==
      null,
  );
  assertStickyImc(
    "12b summarize document INTO IMC consult note IS sticky create",
    `${rawClinical}\n\nSummarize this clinical document into an IMC Consult Note`,
  );

  // 13) No unintended worklist for note-generation — hostile paste chrome
  const hostile = [
    rawClinical,
    "looking for encounter history",
    "show list of patients",
    "unassigned",
    "I want recommendations for this patient encounter today.",
    "Generate a IMC consult note",
  ].join("\n");
  assertStickyImc(
    "13 hostile paste chrome + Generate never worklist/bulk",
    hostile,
  );
  pass(
    "13b detectPracticeWorklistIntent null when sticky/IMC command present",
    detectPracticeWorklistIntent(hostile) == null,
  );

  // 14) Phrase variants from PRD
  const phrases = [
    "Create a IMC Consult Note",
    "Generate a IMC Consult Note",
    "Generate an IMC consultation note",
    "Genreate a IMC consult note",
    "Prepare an IMC consult note",
    "Convert this information into an IMC Consult Note",
    "Create a consultation note from the above text",
  ];
  let phraseOk = true;
  for (const phrase of phrases) {
    const p = `${rawClinical}\n\n${phrase}`;
    if (
      !detectSaveStickyNoteIntent(p)?.matched ||
      detectSaveClinicalNoteDraftIntent(p) ||
      classifyIntentDeterministic(p).methodName !== STICKY_METHOD ||
      detectPracticeWorklistIntent(p) != null
    ) {
      phraseOk = false;
      pass(`14 phrase fails: ${phrase}`, false);
      break;
    }
  }
  if (phraseOk) {
    pass("14 all PRD IMC create phrase variants → sticky, not worklist/draft", true);
  }

  // Report root-cause before/after snapshot
  console.log(
    "\nRouting snapshot:\n",
    JSON.stringify(
      {
        before: {
          "Generate a IMC consult note":
            "WORKFLOW_ACTION / save_encounter_clinical_note_draft (blocked on signed notes)",
        },
        after: {
          "Generate / Genreate / Summarize into IMC":
            "WORKFLOW_ACTION / save_encounter_sticky_note",
          handler: "ActionGateway preview → confirm → POST /notes/sticky-note",
          draft: `${DRAFT_METHOD} remains for progress/SOAP/clinical note drafts`,
          worklist: "detectPracticeWorklistIntent returns null when sticky IMC intent matches",
          globalChatNoPatient:
            "ask to select patient/encounter; never auto-bind; never dump worklist",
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
