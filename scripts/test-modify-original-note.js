/**
 * Phase 2.7 / Scenario 2 — Free-prompt Original Note modification
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-modify-original-note.js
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
const noteId = "n1111111-1111-4111-8111-111111111111";

const EXISTING_SUMMARY = [
  "SUMMARY ASSESSMENT:",
  "Viral URI (summary).",
  "PLAN: Supportive care.",
].join("\n");

const BASE_ORIGINAL = [
  "HPI:",
  "Patient with cough for 3 days.",
  "",
  "EXAMINATION:",
  "HEENT: mild nasal congestion.",
  "",
  "ASSESSMENT:",
  "Viral URI.",
  "",
  "PLAN:",
  "Supportive care.",
].join("\n");

global.__CHATBOT_TEST_MODIFY_ORIGINAL__ = ({ instruction }) => {
  const instr = String(instruction || "");
  if (/hpi|symptoms|cough|sore throat/i.test(instr)) {
    return BASE_ORIGINAL.replace(
      "HPI:\nPatient with cough for 3 days.",
      "HPI:\nPatient with cough for 3 days. Also reports sore throat and nasal congestion.",
    );
  }
  if (/examination|exam/i.test(instr)) {
    return BASE_ORIGINAL.replace(
      "EXAMINATION:\nHEENT: mild nasal congestion.",
      "EXAMINATION:\nHEENT: mild nasal congestion; oropharynx mildly erythematous.",
    );
  }
  if (/assessment/i.test(instr)) {
    return BASE_ORIGINAL.replace(
      "ASSESSMENT:\nViral URI.",
      "ASSESSMENT:\nAcute viral bronchitis.",
    );
  }
  if (/without removing|findings|documentation/i.test(instr)) {
    return `${BASE_ORIGINAL}\n\nADDITIONAL FINDINGS:\nDenies fever.`;
  }
  if (/Ambiguous|conflict|but also remove/i.test(instr)) {
    return `NOTE: Ambiguous instruction — please clarify.\n${BASE_ORIGINAL}`;
  }
  return `${BASE_ORIGINAL}\n\n(revised)`;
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
  detectModifyOriginalNoteIntent,
  detectAmbiguousNoteModifyTarget,
  originalContentHash,
  previewModifyOriginalNote,
  commitModifyOriginalNoteLocal,
  applyOriginalOnlyBackendArgs,
  assertEncounterEligibleForOriginalModify,
} = require("../services/actions/modifyOriginalNoteAction");
const {
  detectModifySummarizedNoteIntent,
} = require("../services/actions/modifySummarizedNoteAction");
const {
  detectSaveClinicalNoteDraftIntent,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  clearMethodsForTests,
  getMethod,
  executeMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureModifyOriginalNoteMethod,
} = require("../services/apiMethods/methods/modifyOriginalNoteMethod");
const {
  ensureModifySummarizedNoteMethod,
} = require("../services/apiMethods/methods/modifySummarizedNoteMethod");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");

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
  visitStatus = "Not Seen",
  originalText = BASE_ORIGINAL,
  summarizedText = EXISTING_SUMMARY,
  missingNote = false,
  emptyOriginal = false,
  putFail = false,
} = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: visitStatus,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: isSignedNotes,
    practice_id: practiceA,
    location_name: "TEST LOC",
  });

  const notes = new Map();
  if (!missingNote) {
    notes.set(noteId, {
      noteId,
      encounterId,
      raw_transcript: emptyOriginal ? "" : originalText,
      summarized_text: summarizedText,
      status: noteStatus,
      is_finalize: isFinalize,
      note_type: "progress_note",
      specialty: "IM",
      dos: "11-19-2026",
    });
  }

  const putCalls = [];
  return {
    notes,
    putCalls: () => putCalls,
    __onNotePut(payload) {
      if (putFail) throw new Error("backend_put_failed");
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
              note_type: n.note_type,
              specialty: n.specialty,
              dos: n.dos,
              status: n.status,
              is_finalize: n.is_finalize || false,
              source: null,
              updated_at: "2026-11-19 10:00:00",
              patient_id: patientA,
              encounter_mrn: "MRN-A",
              encounter_dos: "2026-11-19",
              visit_status: enc.visit_status,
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

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureSaveClinicalNoteDraftMethod();
  ensureModifySummarizedNoteMethod();
  ensureModifyOriginalNoteMethod();

  // Intent routing
  pass(
    "1 add symptoms to HPI → original",
    detectModifyOriginalNoteIntent(
      "Add these symptoms to the HPI: sore throat and nasal congestion.",
    ) != null,
  );
  pass(
    "2 modify examination → original",
    detectModifyOriginalNoteIntent(
      "Update the examination section in the original note: oropharynx erythematous.",
    ) != null,
  );
  pass(
    "3 update assessment in original → original",
    detectModifyOriginalNoteIntent(
      "Correct the assessment in the original note to acute viral bronchitis.",
    ) != null &&
      detectModifySummarizedNoteIntent(
        "Correct the assessment in the original note to acute viral bronchitis.",
      ) == null,
  );
  pass(
    "4 summary assessment stays on Phase 2.6",
    detectModifySummarizedNoteIntent(
      "Update the assessment in the summarized note.",
    ) != null &&
      detectModifyOriginalNoteIntent(
        "Update the assessment in the summarized note.",
      ) == null,
  );
  pass(
    "5 Scenario 1 generate stays on draft",
    detectSaveClinicalNoteDraftIntent(
      "Generate a new clinical note using these findings and save without signing: cough 3 days.",
    ) != null &&
      detectModifyOriginalNoteIntent(
        "Generate a new clinical note using these findings and save without signing: cough 3 days.",
      ) == null,
  );
  pass(
    "6 bare assessment → clarify (not both)",
    detectAmbiguousNoteModifyTarget("Update the assessment.") != null &&
      detectModifyOriginalNoteIntent("Update the assessment.") == null &&
      detectModifySummarizedNoteIntent("Update the assessment.") == null,
  );
  pass(
    "7 classify original method",
    classifyIntentDeterministic(
      "Add these symptoms to the HPI: sore throat.",
    ).methodName === METHOD_NAME,
  );
  pass(
    "8 classify bare assessment → CLARIFICATION",
    classifyIntentDeterministic("Update the assessment.").intent ===
      INTENTS.CLARIFICATION,
  );
  pass("9 method registered", Boolean(getMethod(METHOD_NAME)));

  const ctx = authorizedContext();
  const pool = makePool();

  const previewHpi = await previewModifyOriginalNote(pool, ctx, {
    encounterId,
    instruction:
      "Add these symptoms to the HPI: sore throat and nasal congestion.",
  });
  pass(
    "10 add symptoms to HPI preview",
    previewHpi.ok &&
      /ORIGINAL clinical note/i.test(previewHpi.previewText) &&
      /sore throat/i.test(previewHpi.payload.proposedOriginal) &&
      previewHpi.payload.baseOriginalHash,
  );

  const committed = await commitModifyOriginalNoteLocal(pool, ctx, {
    ...previewHpi.payload,
  });
  pass(
    "11 HPI commit",
    committed.ok &&
      /sore throat/i.test(pool.notes.get(noteId).raw_transcript) &&
      committed.refresh?.type === "original_note_modified",
  );
  pass(
    "12 preserve summarized note",
    pool.notes.get(noteId).summarized_text === EXISTING_SUMMARY &&
      !Object.prototype.hasOwnProperty.call(pool.putCalls()[0].body, "summarized_text"),
  );
  pass(
    "13 PUT body original-only",
    pool.putCalls()[0].body.edited_section === "original" &&
      pool.putCalls()[0].body.trigger_summary === false &&
      pool.putCalls()[0].body.is_finalize === false &&
      String(pool.putCalls()[0].body.raw_transcript || "").trim().length > 0,
  );

  const pExam = await previewModifyOriginalNote(makePool(), ctx, {
    encounterId,
    instruction:
      "Update the examination section in the original note: oropharynx mildly erythematous.",
  });
  pass(
    "14 modify examination",
    /erythematous/i.test(pExam.payload.proposedOriginal) &&
      /HPI:/i.test(pExam.payload.proposedOriginal) &&
      /Supportive care/i.test(pExam.payload.proposedOriginal),
  );

  const pAssess = await previewModifyOriginalNote(makePool(), ctx, {
    encounterId,
    instruction:
      "Correct the assessment in the original note to acute viral bronchitis.",
  });
  pass(
    "15 update assessment in Original Note",
    /bronchitis/i.test(pAssess.payload.proposedOriginal) &&
      /HPI:/i.test(pAssess.payload.proposedOriginal),
  );

  pass(
    "16 preserve unrelated sections",
    /Supportive care/i.test(pAssess.payload.proposedOriginal) &&
      /EXAMINATION:/i.test(pAssess.payload.proposedOriginal),
  );

  pass(
    "17 preserve formatting headings",
    /^HPI:/m.test(pAssess.payload.proposedOriginal) &&
      /^ASSESSMENT:/m.test(pAssess.payload.proposedOriginal),
  );

  let missingOriginal = false;
  try {
    await previewModifyOriginalNote(makePool({ emptyOriginal: true }), ctx, {
      encounterId,
      instruction: "Add these symptoms to the HPI: fever.",
    });
  } catch (e) {
    missingOriginal = /missing or empty/i.test(e.message || "");
  }
  pass("18 missing original content", missingOriginal);

  let missingNoteId = false;
  try {
    await previewModifyOriginalNote(makePool({ missingNote: true }), ctx, {
      encounterId,
      instruction: "Add these symptoms to the HPI: fever.",
    });
  } catch (e) {
    missingNoteId = e.status === 404 || /note ID|No clinical note/i.test(e.message || "");
  }
  pass("19 missing note ID", missingNoteId);

  let finalBlocked = false;
  try {
    await previewModifyOriginalNote(
      makePool({ noteStatus: "Final", isFinalize: true }),
      ctx,
      {
        encounterId,
        instruction: "Add these symptoms to the HPI: fever.",
      },
    );
  } catch (e) {
    finalBlocked = e.status === 409;
  }
  pass("20 Final note blocked", finalBlocked);

  let signedBlocked = false;
  try {
    await previewModifyOriginalNote(makePool({ isSignedNotes: true }), ctx, {
      encounterId,
      instruction: "Add these symptoms to the HPI: fever.",
    });
  } catch (e) {
    signedBlocked = e.status === 409;
  }
  pass("21 Signed note blocked", signedBlocked);

  let completeBlocked = false;
  try {
    await previewModifyOriginalNote(
      makePool({ visitStatus: "Complete" }),
      ctx,
      {
        encounterId,
        instruction: "Add these symptoms to the HPI: fever.",
      },
    );
  } catch (e) {
    completeBlocked = e.status === 409 || /Complete/i.test(e.message || "");
  }
  pass("22 Complete encounter blocked", completeBlocked);

  let wrongPractice = false;
  try {
    await assertEncounterEligibleForOriginalModify(
      makePool(),
      authorizedContext({ practiceId: practiceB }),
      encounterId,
    );
  } catch (e) {
    wrongPractice = /not found|denied|access/i.test(e.message || "");
  }
  pass("23 wrong practice", wrongPractice);

  let mismatch = false;
  try {
    await assertEncounterEligibleForOriginalModify(
      makePool(),
      authorizedContext({ patientId: patientB }),
      encounterId,
    );
  } catch (e) {
    mismatch = /not found|denied|access/i.test(e.message || "");
  }
  pass("24 patient/encounter mismatch", mismatch);

  let missingAuth = false;
  try {
    await previewModifyOriginalNote(
      makePool(),
      createClinicalContext({
        actorId: null,
        practiceId: practiceA,
        patientId: patientA,
        epoch: 1,
      }),
      {
        encounterId,
        instruction: "Add these symptoms to the HPI: fever.",
      },
    );
  } catch (e) {
    missingAuth = e.status === 401;
  }
  pass("25 missing JWT", missingAuth);

  const poolCancel = makePool();
  await previewModifyOriginalNote(poolCancel, ctx, {
    encounterId,
    instruction: "Add these symptoms to the HPI: fever.",
  });
  pass(
    "26 cancel → zero writes",
    poolCancel.putCalls().length === 0 &&
      poolCancel.notes.get(noteId).raw_transcript === BASE_ORIGINAL,
  );

  const poolStale = makePool();
  const prevStale = await previewModifyOriginalNote(poolStale, ctx, {
    encounterId,
    instruction: "Add these symptoms to the HPI: fever.",
  });
  poolStale.notes.get(noteId).raw_transcript = `${BASE_ORIGINAL}\nEdited in NoteEditor.`;
  let staleBlocked = false;
  try {
    await commitModifyOriginalNoteLocal(poolStale, ctx, {
      ...prevStale.payload,
    });
  } catch (e) {
    staleBlocked = e.status === 409 || /stale/i.test(e.message || "");
  }
  pass("27 stale original content hash", staleBlocked);
  pass("28 concurrent update before confirmation", staleBlocked);

  const poolFail = makePool({ putFail: true });
  const prevFail = await previewModifyOriginalNote(poolFail, ctx, {
    encounterId,
    instruction: "Add these symptoms to the HPI: fever.",
  });
  let putFail = false;
  try {
    await commitModifyOriginalNoteLocal(poolFail, ctx, {
      ...prevFail.payload,
    });
  } catch (e) {
    putFail = /backend_put_failed/i.test(e.message || "");
  }
  pass("29 backend PUT failure", putFail);

  let emptyRawBlocked = false;
  try {
    applyOriginalOnlyBackendArgs({
      encounterId,
      noteId,
      proposedOriginal: "   ",
      dos: "11-19-2026",
    });
  } catch (e) {
    emptyRawBlocked = /empty raw_transcript|required/i.test(e.message || "");
  }
  pass("30 missing raw_transcript payload prevention", emptyRawBlocked);

  pass(
    "31 no invented clinical findings",
    !/pneumonia|sepsis|myocardial/i.test(previewHpi.payload.proposedOriginal),
  );

  const conflict = await previewModifyOriginalNote(makePool(), ctx, {
    encounterId,
    instruction:
      "Add fever to the original note but also remove all fever mentions and keep them.",
  });
  pass(
    "32 conflicting instructions warning",
    (conflict.payload.issues || []).length > 0 ||
      /Warnings:|Ambiguous/i.test(conflict.previewText),
  );

  const poolReplay = makePool();
  const prevReplay = await previewModifyOriginalNote(poolReplay, ctx, {
    encounterId,
    instruction: "Add these symptoms to the HPI: fever.",
  });
  await commitModifyOriginalNoteLocal(poolReplay, ctx, {
    ...prevReplay.payload,
  });
  let replayBlocked = false;
  try {
    await commitModifyOriginalNoteLocal(poolReplay, ctx, {
      ...prevReplay.payload,
    });
  } catch (e) {
    replayBlocked = e.status === 409;
  }
  pass("33 duplicate confirmation prevention", replayBlocked);

  pass(
    "34 intent vs Scenario 1",
    detectSaveClinicalNoteDraftIntent(
      "Add these symptoms to the HPI: sore throat.",
    ) == null,
  );
  pass(
    "35 intent vs Phase 2.6",
    detectModifySummarizedNoteIntent(
      "Add these symptoms to the HPI: sore throat.",
    ) == null,
  );

  // Summary-only modification does not execute original write path
  pass(
    "36 summary-only does not match original",
    detectModifyOriginalNoteIntent(
      "Add this information to the summarized note: denies fever.",
    ) == null,
  );

  // Original-only does not send summary
  const argsCheck = {
    encounterId,
    noteId,
    proposedOriginal: "HPI:\nUpdated.",
    dos: "11-19-2026",
    noteType: "progress_note",
    specialty: "IM",
    summarized_text: "SHOULD_BE_DELETED",
  };
  applyOriginalOnlyBackendArgs(argsCheck);
  pass(
    "37 original-only does not execute summary write",
    argsCheck.edited_section === "original" &&
      !Object.prototype.hasOwnProperty.call(argsCheck, "summarized_text") &&
      argsCheck.raw_transcript === "HPI:\nUpdated.",
  );

  pass(
    "38 hash stable",
    originalContentHash(BASE_ORIGINAL) === originalContentHash(BASE_ORIGINAL),
  );

  const poolExec = makePool();
  const previewExec = await previewModifyOriginalNote(poolExec, ctx, {
    encounterId,
    instruction: "Add these symptoms to the HPI: sore throat.",
  });
  const execResult = await executeMethod(METHOD_NAME, {
    payload: previewExec.payload,
    clinicalContext: ctx,
    pool: poolExec,
    authToken: null,
  });
  pass(
    "39 executeMethod local original update",
    Boolean(execResult?.ok) &&
      /sore throat/i.test(poolExec.notes.get(noteId).raw_transcript) &&
      poolExec.notes.get(noteId).summarized_text === EXISTING_SUMMARY,
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n── Summary ──");
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    failed.forEach((f) =>
      console.log(`FAIL: ${f.name}${f.detail ? ` | ${f.detail}` : ""}`),
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
