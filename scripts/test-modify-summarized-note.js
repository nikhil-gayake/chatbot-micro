/**
 * Phase 2.6 / Scenario 7 — Free-prompt summarized note modification
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-modify-summarized-note.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
process.env.AI_ENGINE = process.env.AI_ENGINE || "GENAI";

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const encounterOtherPatient = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterOtherPractice = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const noteId = "n1111111-1111-4111-8111-111111111111";

const BASE_SUMMARY = [
  "SUBJECTIVE:",
  "Patient with cough for 3 days.",
  "",
  "ASSESSMENT:",
  "Viral URI.",
  "",
  "PLAN:",
  "Supportive care.",
  "",
  "FOLLOW-UP:",
  "PRN.",
].join("\n");

const ORIGINAL_RAW = "<p>Original transcript — do not overwrite</p>";

// Deterministic summary rewriter for tests (avoids stubbing destructured runChatEngine)
global.__CHATBOT_TEST_MODIFY_SUMMARY__ = ({ instruction }) => {
  const instr = String(instruction || "");
  if (/denies fever|Add this information/i.test(instr)) {
    return `${BASE_SUMMARY}\n\nADDITIONAL:\nPatient denies fever.`;
  }
  if (/follow-up|return in 1 week/i.test(instr)) {
    return BASE_SUMMARY.replace(
      "FOLLOW-UP:\nPRN.",
      "FOLLOW-UP:\nReturn in 1 week or sooner if worsens.",
    );
  }
  if (/assessment|sinusitis/i.test(instr)) {
    return BASE_SUMMARY.replace(
      "ASSESSMENT:\nViral URI.",
      "ASSESSMENT:\nViral URI; rule out bacterial sinusitis if worsens.",
    );
  }
  if (/plan|hydration/i.test(instr)) {
    return BASE_SUMMARY.replace(
      "PLAN:\nSupportive care.",
      "PLAN:\nSupportive care; hydration; OTC analgesics as needed.",
    );
  }
  if (/clearer clinical language|rewrite/i.test(instr)) {
    return BASE_SUMMARY.replace(
      "Patient with cough for 3 days.",
      "The patient reports a 3-day history of cough.",
    );
  }
  if (/correct|bronchitis|Viral URI/i.test(instr)) {
    return BASE_SUMMARY.replace("Viral URI.", "Acute viral bronchitis.");
  }
  if (/Ambiguous|conflict|but also remove/i.test(instr)) {
    return `NOTE: Ambiguous instruction — please clarify.\n${BASE_SUMMARY}`;
  }
  return `${BASE_SUMMARY}\n\n(revised)`;
};

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  METHOD_NAME,
  detectModifySummarizedNoteIntent,
  summaryContentHash,
  previewModifySummarizedNote,
  commitModifySummarizedNoteLocal,
  applySummarizedOnlyBackendArgs,
  assertEncounterEligibleForSummaryModify,
} = require("../services/actions/modifySummarizedNoteAction");
const {
  detectSaveClinicalNoteDraftIntent,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  clearMethodsForTests,
  getMethod,
  prepareMethodCall,
  executeMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureModifySummarizedNoteMethod,
} = require("../services/apiMethods/methods/modifySummarizedNoteMethod");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    encounterId,
    ...overrides,
  });
}

function makePool({
  noteStatus = "Draft",
  isFinalize = false,
  isSignedNotes = false,
  summarizedText = BASE_SUMMARY,
  rawHtml = ORIGINAL_RAW,
  missingNote = false,
  emptySummary = false,
  putFail = false,
} = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Not Seen",
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: isSignedNotes,
    practice_id: practiceA,
    location_name: "TEST LOC",
  });
  encounters.set(encounterOtherPatient, {
    id: encounterOtherPatient,
    patient_id: patientB,
    visit_status: "Not Seen",
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceA,
    location_name: "TEST LOC",
  });
  encounters.set(encounterOtherPractice, {
    id: encounterOtherPractice,
    patient_id: patientA,
    visit_status: "Not Seen",
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceB,
    location_name: "OTHER",
  });

  const notes = new Map();
  if (!missingNote) {
    notes.set(noteId, {
      noteId,
      encounterId,
      raw_transcript: rawHtml,
      summarized_text: emptySummary ? "" : summarizedText,
      status: noteStatus,
      is_finalize: isFinalize,
      note_type: "progress_note",
      specialty: "IM",
      dos: "11-19-2026",
    });
  }

  let putCalls = [];
  const pool = {
    notes,
    putCalls: () => putCalls,
    __onNotePut(payload) {
      if (putFail) throw new Error("backend_update_failed");
      putCalls.push(payload);
    },
    async execute(sql, params = []) {
      const q = String(sql).replace(/\s+/g, " ").toLowerCase();
      const text = String(sql);

      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        const patientId = params[0];
        const practiceId = params[1];
        for (const enc of encounters.values()) {
          if (
            String(enc.patient_id) === String(patientId) &&
            String(enc.practice_id) === String(practiceId)
          ) {
            return [[{ ok: 1 }]];
          }
        }
        return [[]];
      }

      if (
        q.includes("from public.encounters e") &&
        q.includes("e.patient_id = ?") &&
        params.length >= 3
      ) {
        const row = encounters.get(params[0]);
        if (
          !row ||
          String(row.patient_id) !== String(params[1]) ||
          String(row.practice_id) !== String(params[2])
        ) {
          return [[]];
        }
        return [[row]];
      }

      if (text.includes("FROM public.clinical_notes cn")) {
        const eid = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        if (missingNote || eid !== encounterId) return [[]];
        const enc = encounters.get(eid);
        if (
          !enc ||
          String(enc.patient_id) !== String(patientId) ||
          String(enc.practice_id) !== String(practiceId)
        ) {
          return [[]];
        }
        const n = notes.get(noteId);
        if (!n) return [[]];
        return [
          [
            {
              note_id: noteId,
              encounter_id: encounterId,
              note_type: n.note_type || "progress_note",
              specialty: n.specialty || "IM",
              dos: n.dos || "2026-11-19",
              status: n.status,
              is_finalize: n.is_finalize || false,
              source: null,
              updated_at: "2026-11-19 10:00:00",
              patient_id: patientA,
              encounter_mrn: "MRN-A",
              encounter_dos: "2026-11-19",
              visit_status: "Not Seen",
              practice_id: practiceA,
              transcription_session_id: "ts-1",
              raw_transcript: n.raw_transcript,
              summarized_text: n.summarized_text,
              is_original_deleted: false,
              is_summary_deleted: false,
            },
          ],
        ];
      }

      if (
        q.includes("insert into chatbot_action_requests") ||
        q.includes("from chatbot_action_requests") ||
        q.includes("update chatbot_action_requests")
      ) {
        // action gateway may use PG — tests stub via memory if needed
        return [[]];
      }

      return [[]];
    },
  };
  return pool;
}

async function main() {
  clearMethodsForTests();
  ensureSaveClinicalNoteDraftMethod();
  ensureModifySummarizedNoteMethod();

  // Intent
  pass(
    "1 detect add to summarized note",
    detectModifySummarizedNoteIntent(
      "Add this information to the summarized note: patient denies fever.",
    ) != null,
  );
  pass(
    "2 detect update assessment in summarized note",
    detectModifySummarizedNoteIntent(
      "Update the assessment in the summarized note.",
    ) != null,
  );
  pass(
    "3 detect modify plan in summarized note",
    detectModifySummarizedNoteIntent(
      "Modify the plan in the summarized note: add hydration.",
    ) != null,
  );
  pass(
    "4 detect follow-up",
    detectModifySummarizedNoteIntent(
      "Add follow-up recommendations: return in 1 week.",
    ) != null,
  );
  pass(
    "5 detect rewrite summary",
    detectModifySummarizedNoteIntent(
      "Rewrite the summary in clearer clinical language.",
    ) != null,
  );
  pass(
    "6 draft save does not steal summary edit",
    detectSaveClinicalNoteDraftIntent(
      "Update the assessment section of the summarized note.",
    ) == null &&
      detectModifySummarizedNoteIntent(
        "Update the assessment section of the summarized note.",
      ) != null,
  );
  pass(
    "7 classify → WORKFLOW modify method",
    classifyIntentDeterministic(
      "Add this information to the summarized note: denies fever.",
    ).methodName === METHOD_NAME &&
      classifyIntentDeterministic(
        "Add this information to the summarized note: denies fever.",
      ).intent === INTENTS.WORKFLOW_ACTION,
  );
  pass("8 method registered", Boolean(getMethod(METHOD_NAME)));

  const ctx = authorizedContext();
  const pool = makePool();

  // Preview + commit: add information
  const previewAdd = await previewModifySummarizedNote(pool, ctx, {
    encounterId,
    instruction:
      "Add this information to the summarized note: patient denies fever.",
  });
  pass(
    "9 add information preview",
    previewAdd.ok &&
      /MODIFIED|MODIFY the SUMMARIZED/i.test(previewAdd.previewText) &&
      previewAdd.payload.baseSummaryHash &&
      /denies fever/i.test(previewAdd.payload.proposedSummary),
  );

  const committed = await commitModifySummarizedNoteLocal(pool, ctx, {
    ...previewAdd.payload,
  });
  pass(
    "10 add information commit",
    committed.ok && pool.notes.get(noteId).summarized_text.includes("denies fever"),
  );
  pass(
    "11 preserve original note / raw_transcript",
    pool.notes.get(noteId).raw_transcript === ORIGINAL_RAW,
  );
  pass(
    "12 only summary content updated",
    pool.putCalls().length === 1 &&
      pool.putCalls()[0].body.edited_section === "summary" &&
      pool.putCalls()[0].body.summarized_text.includes("denies fever") &&
      pool.putCalls()[0].body.raw_transcript === ORIGINAL_RAW &&
      pool.putCalls()[0].body.trigger_summary === false &&
      pool.putCalls()[0].body.is_finalize === false,
  );

  // Assessment / plan / follow-up
  const pool2 = makePool();
  const pAssess = await previewModifySummarizedNote(pool2, ctx, {
    encounterId,
    instruction:
      "Update the assessment in the summarized note with bacterial sinusitis precaution.",
  });
  pass(
    "13 modify assessment",
    /sinusitis/i.test(pAssess.payload.proposedSummary) &&
      /SUBJECTIVE:/i.test(pAssess.payload.proposedSummary) &&
      /cough/i.test(pAssess.payload.proposedSummary),
  );

  const pPlan = await previewModifySummarizedNote(makePool(), ctx, {
    encounterId,
    instruction:
      "Modify the plan in the summarized note based on my instructions: add hydration.",
  });
  pass(
    "14 modify plan",
    /hydration/i.test(pPlan.payload.proposedSummary) &&
      /ASSESSMENT:/i.test(pPlan.payload.proposedSummary),
  );

  const pFu = await previewModifySummarizedNote(makePool(), ctx, {
    encounterId,
    instruction: "Add follow-up recommendations: return in 1 week.",
  });
  pass(
    "15 follow-up modification",
    /return in 1 week/i.test(pFu.payload.proposedSummary),
  );

  // Preserve unrelated sections (assessment edit keeps plan/subjective)
  pass(
    "16 preserve unrelated sections",
    /Supportive care/i.test(pAssess.payload.proposedSummary) &&
      /SUBJECTIVE:/i.test(pAssess.payload.proposedSummary),
  );

  // Missing summary
  let missingSummary = false;
  try {
    await previewModifySummarizedNote(makePool({ emptySummary: true }), ctx, {
      encounterId,
      instruction: "Update the assessment section.",
    });
  } catch (e) {
    missingSummary = /missing or empty/i.test(e.message || "");
  }
  pass("17 missing summary blocked", missingSummary);

  // Final note
  let finalBlocked = false;
  try {
    await previewModifySummarizedNote(
      makePool({ noteStatus: "Final", isFinalize: true }),
      ctx,
      { encounterId, instruction: "Update the assessment section." },
    );
  } catch (e) {
    finalBlocked = e.status === 409 || /Final|Draft/i.test(e.message || "");
  }
  pass("18 Final note blocked", finalBlocked);

  // Signed note
  let signedBlocked = false;
  try {
    await previewModifySummarizedNote(
      makePool({ isSignedNotes: true }),
      ctx,
      { encounterId, instruction: "Update the assessment section." },
    );
  } catch (e) {
    signedBlocked = e.status === 409 || /signed/i.test(e.message || "");
  }
  pass("19 Signed note blocked", signedBlocked);

  // Bare assessment without target is no longer summary (Phase 2.7 isolation)
  const bareAssessment = detectModifySummarizedNoteIntent(
    "Update the assessment section.",
  );
  pass(
    "20 bare assessment not routed to summary",
    bareAssessment == null,
  );
  // prepareMethodCall without encounter should ask
  const preparedAsk = await prepareMethodCall(METHOD_NAME, {
    prompt: "Update the assessment section.",
    clinicalContext: authorizedContext({ encounterId: null }),
    history: [],
    pool: makePool(),
  });
  pass(
    "21 ambiguous/missing encounter asks",
    preparedAsk.ok === false ||
      preparedAsk.needsInput === true ||
      preparedAsk.missing?.some((m) => m.key === "encounterId") ||
      !preparedAsk.args?.encounterId,
  );

  // Patient/encounter mismatch
  let mismatch = false;
  try {
    await assertEncounterEligibleForSummaryModify(
      makePool(),
      authorizedContext({ patientId: patientB }),
      encounterId,
    );
  } catch (e) {
    mismatch = /not found|denied|access/i.test(e.message || "");
  }
  pass("22 patient/encounter mismatch", mismatch);

  // Wrong practice
  let wrongPractice = false;
  try {
    await assertEncounterEligibleForSummaryModify(
      makePool(),
      authorizedContext({ practiceId: practiceB }),
      encounterId,
    );
  } catch (e) {
    wrongPractice = /not found|denied|access/i.test(e.message || "");
  }
  pass("23 wrong practice", wrongPractice);

  // Missing JWT / actor
  let missingAuth = false;
  try {
    await previewModifySummarizedNote(
      makePool(),
      createClinicalContext({
        actorId: null,
        practiceId: practiceA,
        patientId: patientA,
        epoch: 1,
      }),
      { encounterId, instruction: "Update the assessment section." },
    );
  } catch (e) {
    missingAuth = e.status === 401 || /unauthorized/i.test(e.message || "");
  }
  pass("24 missing JWT/auth", missingAuth);

  // applySummarizedOnlyBackendArgs preserves raw
  const args = {
    encounterId,
    noteId,
    proposedSummary: "New summary text",
    rawTranscriptHtml: ORIGINAL_RAW,
    dos: "11-19-2026",
    noteType: "progress_note",
    specialty: "IM",
  };
  applySummarizedOnlyBackendArgs(args);
  pass(
    "25 backend args summary-only",
    args.summarized_text === "New summary text" &&
      args.raw_transcript === ORIGINAL_RAW &&
      args.edited_section === "summary" &&
      args.id === noteId &&
      args.trigger_summary === false,
  );

  // Stale preview / content hash
  const poolStale = makePool();
  const prevStale = await previewModifySummarizedNote(poolStale, ctx, {
    encounterId,
    instruction: "Rewrite the summary in clearer clinical language.",
  });
  // Concurrent edit
  poolStale.notes.get(noteId).summarized_text = `${BASE_SUMMARY}\nEdited elsewhere.`;
  let staleBlocked = false;
  try {
    await commitModifySummarizedNoteLocal(poolStale, ctx, {
      ...prevStale.payload,
    });
  } catch (e) {
    staleBlocked = e.status === 409 || /stale|changed since preview/i.test(e.message || "");
  }
  pass("26 stale preview/content hash mismatch", staleBlocked);

  // Backend update failure
  const poolFail = makePool({ putFail: true });
  const prevFail = await previewModifySummarizedNote(poolFail, ctx, {
    encounterId,
    instruction: "Add this information to the summarized note: denies fever.",
  });
  let backendFail = false;
  try {
    await commitModifySummarizedNoteLocal(poolFail, ctx, {
      ...prevFail.payload,
    });
  } catch (e) {
    backendFail = /backend_update_failed/i.test(e.message || "");
  }
  pass("27 backend update failure", backendFail);

  // No invented clinical info — stub only adds instructed content
  pass(
    "28 no invented clinical information",
    !/pneumonia|sepsis|myocardial/i.test(previewAdd.payload.proposedSummary),
  );

  // Conflicting instructions flagged
  const conflictPrev = await previewModifySummarizedNote(makePool(), ctx, {
    encounterId,
    instruction:
      "Add fever to the summarized note but also remove all fever mentions and keep them.",
  });
  pass(
    "29 conflicting instructions warned",
    (conflictPrev.payload.issues || []).length > 0 ||
      /Ambiguous|conflict|Warnings:/i.test(conflictPrev.previewText),
  );

  // Confirmation replay protection via Action Gateway (memory adapter if available)
  // Use executeMethod path after prepare — simulate confirm once then payload replay local
  const poolReplay = makePool();
  const prevReplay = await previewModifySummarizedNote(poolReplay, ctx, {
    encounterId,
    instruction: "Correct an existing summarized-note statement: change Viral URI to Acute viral bronchitis.",
  });
  await commitModifySummarizedNoteLocal(poolReplay, ctx, {
    ...prevReplay.payload,
  });
  // Second commit with same base hash should fail (summary already changed)
  let replayBlocked = false;
  try {
    await commitModifySummarizedNoteLocal(poolReplay, ctx, {
      ...prevReplay.payload,
    });
  } catch (e) {
    replayBlocked = e.status === 409 || /stale|changed since preview/i.test(e.message || "");
  }
  pass("30 confirmation replay / stale after commit", replayBlocked);

  // Cancel → zero writes (preview only, no commit)
  const poolCancel = makePool();
  await previewModifySummarizedNote(poolCancel, ctx, {
    encounterId,
    instruction: "Update the assessment section.",
  });
  pass(
    "31 cancel confirmation → zero writes",
    poolCancel.putCalls().length === 0 &&
      poolCancel.notes.get(noteId).summarized_text === BASE_SUMMARY,
  );

  // Hash helper stable
  pass(
    "32 content hash stable",
    summaryContentHash(BASE_SUMMARY) === summaryContentHash(BASE_SUMMARY) &&
      summaryContentHash(BASE_SUMMARY) !== summaryContentHash(`${BASE_SUMMARY}x`),
  );

  // executeMethod local path
  const poolExec = makePool();
  const previewExec = await previewModifySummarizedNote(poolExec, ctx, {
    encounterId,
    instruction:
      "Add this information to the summarized note: patient denies fever.",
  });
  const execResult = await executeMethod(METHOD_NAME, {
    payload: previewExec.payload,
    clinicalContext: ctx,
    pool: poolExec,
    authToken: null,
  });
  pass(
    "33 executeMethod local summary update",
    Boolean(execResult?.ok) &&
      /denies fever/i.test(poolExec.notes.get(noteId).summarized_text || ""),
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n── Summary ──");
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name}${f.detail ? ` | ${f.detail}` : ""}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
