/**
 * Phase 1 — save_encounter_sticky_note (Pending Sticky / IMC Consult)
 *
 * Usage:
 *   node scripts/test-save-encounter-sticky-note.js
 */

require("dotenv").config();
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
process.env.AI_ENGINE = process.env.AI_ENGINE || "GENAI";

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const encounterOtherPatient = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterOtherPractice = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const STUB_IMC = [
  "Chief Complaint",
  "Cough for 3 days.",
  "History of Present Illness",
  "Patient presents with cough for 3 days, mild sore throat and nasal congestion.",
  "Relevant Medical History",
  "Not provided.",
  "Current Medications",
  "Not provided.",
  "Allergies",
  "Not provided.",
  "Review of Systems",
  "Denies fever, shortness of breath and chest pain.",
  "Physical Examination",
  "Alert, no acute distress.",
  "Vitals",
  "Not provided.",
  "Laboratory and Imaging Results",
  "Not provided.",
  "Assessment",
  "Viral upper respiratory symptoms (as reported).",
  "Plan and Recommendations",
  "Supportive care, hydration, monitor symptoms.",
].join("\n");

const aiChatEngine = require("../services/aiChatEngine");
aiChatEngine.runChatEngine = async () => STUB_IMC;

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  detectSaveStickyNoteIntent,
  previewStickyNoteSave,
  applyStickyPendBackendArgs,
  METHOD_NAME,
  NOTE_TYPE_IMC,
} = require("../services/actions/stickyNoteSaveAction");
const {
  detectSaveClinicalNoteDraftIntent,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectSummarizeStickyIntent,
} = require("../services/apiMethods/methods/summarizeStickyNoteMethod");
const {
  clearMethodsForTests,
  getMethod,
  prepareMethodCall,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureSaveEncounterStickyNoteMethod,
} = require("../services/apiMethods/methods/saveEncounterStickyNoteMethod");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");
const {
  ensureSummarizeStickyNoteMethod,
} = require("../services/apiMethods/methods/summarizeStickyNoteMethod");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const { applyMigrations } = require("./apply-migrations");

const CLINICAL_FACTS = [
  "Patient presents with cough for 3 days, mild sore throat and nasal congestion.",
  "Denies fever, shortness of breath and chest pain. Reports mild fatigue.",
  "Physical examination shows patient alert and in no acute distress.",
  "Plan: supportive care, hydration, monitor symptoms and follow up if symptoms worsen.",
].join("\n");

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    ...overrides,
  });
}

function memoryPool() {
  const patients = new Map();
  patients.set(patientA, {
    id: patientA,
    first_name: "Ricardo",
    last_name: "Journey",
    dob: "1980-06-02",
    gender: "M",
    mrn: "MRN-PAT-A",
  });
  patients.set(patientB, {
    id: patientB,
    first_name: "Other",
    last_name: "Patient",
    dob: "1990-01-01",
    gender: "F",
    mrn: "MRN-PAT-B",
  });

  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "IP Visit",
    provider_id: actorId,
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    is_not_seen: true,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceA,
    location_name: "TEST LOC",
    location_id: "loc-a",
    mrn: "MRN1",
    fin: "FIN1",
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
    location_id: "loc-a",
    mrn: "MRN-B",
  });
  encounters.set(encounterOtherPractice, {
    id: encounterOtherPractice,
    patient_id: patientA,
    visit_status: "Not Seen",
    date_of_service: "2026-11-18",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceB,
    location_name: "OTHER",
    location_id: "loc-b",
    mrn: "MRN1",
  });

  const notes = new Map();
  const sessions = new Map();
  const actions = new Map();

  return {
    encounters,
    notes,
    sessions,
    actions,
    patients,
    async execute(sql, params = []) {
      const text = String(sql);

      if (text.includes("FROM public.patients") && text.includes("WHERE")) {
        const id = params.find((p) => patients.has(p)) || params[params.length - 1];
        const row = patients.get(id);
        if (!row) return [[]];
        return [[row]];
      }

      if (text.includes("SELECT 1 AS ok")) {
        const patientId = params[0];
        const practiceId = params[1];
        const hit = [...encounters.values()].some(
          (e) => e.patient_id === patientId && e.practice_id === practiceId && !e.is_delete,
        );
        return [hit ? [{ ok: 1 }] : []];
      }

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("SELECT e.mrn, e.fin")
      ) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const row = encounters.get(id);
        if (
          row &&
          row.patient_id === patientId &&
          row.practice_id === practiceId
        ) {
          return [[{ mrn: row.mrn || null, fin: row.fin || null }]];
        }
        return [[]];
      }

      if (text.includes("FROM public.encounters e") && text.includes("WHERE e.id")) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const row = encounters.get(id);
        if (
          row &&
          row.patient_id === patientId &&
          row.practice_id === practiceId &&
          !row.is_delete
        ) {
          return [[row]];
        }
        return [[]];
      }

      if (text.includes("FROM public.clinical_notes cn")) {
        const eid = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const wantSticky = /source\s*=\s*'sticky_note'/.test(text);
        const wantMain =
          /source\s*<>\s*'sticky_note'|source\s+IS\s+NULL\s+OR\s+cn\.source/.test(
            text,
          );
        const found = [...notes.values()].find((n) => {
          if (n.encounterId !== eid) return false;
          const enc = encounters.get(eid);
          if (!enc || enc.patient_id !== patientId || enc.practice_id !== practiceId) {
            return false;
          }
          if (wantSticky) return n.source === "sticky_note";
          if (wantMain) return n.source !== "sticky_note";
          return true;
        });
        if (!found) return [[]];
        const sess = sessions.get(found.noteId) || {};
        return [
          [
            {
              note_id: found.noteId,
              encounter_id: found.encounterId,
              note_type: found.note_type || NOTE_TYPE_IMC,
              specialty: found.specialty || "General Medicine",
              dos: found.dos || "2026-11-19",
              status: found.status || "Draft",
              is_finalize: found.is_finalize === true,
              source: found.source || null,
              updated_at: found.updated_at || new Date().toISOString(),
              patient_id: patientId,
              encounter_mrn: "MRN1",
              encounter_dos: "2026-11-19",
              visit_status: "Not Seen",
              practice_id: practiceId,
              transcription_session_id: sess.id || "ts1",
              sticky_note_text: sess.sticky_note_text || found.sticky_note_text || "",
              raw_transcript: sess.raw_transcript || found.raw_transcript || "",
              summarized_text: "",
              is_original_deleted: false,
              is_summary_deleted: false,
            },
          ],
        ];
      }

      if (text.includes("INSERT INTO chatbot_action_requests")) {
        const row = {
          id: params[0],
          actor_id: params[1],
          practice_id: params[2],
          patient_id: params[3],
          encounter_id: params[4],
          action_type: params[5],
          state: params[6],
          payload: typeof params[7] === "string" ? JSON.parse(params[7]) : params[7],
          preview_text: params[8],
          idempotency_key: params[9],
          expected_version: 1,
          context_epoch: params[10],
          expires_at: params[11],
          result: null,
          error_message: null,
          approved_at: null,
          committed_at: null,
          created_at: new Date().toISOString(),
        };
        actions.set(row.id, row);
        return [{ affectedRows: 1, rows: [row] }];
      }

      if (text.includes("FROM chatbot_action_requests") && text.includes("actor_id")) {
        if (text.includes("state = ?") && text.includes("expires_at > NOW()")) {
          const nullPatientSql = /patient_id IS NULL/i.test(text);
          const wantPatient = nullPatientSql
            ? null
            : params[2] == null
              ? null
              : String(params[2]);
          const state = params[params.length - 1];
          const list = [...actions.values()]
            .filter((a) => {
              if (
                a.actor_id !== params[0] ||
                a.practice_id !== params[1] ||
                a.state !== state
              ) {
                return false;
              }
              const aPatient =
                a.patient_id == null || a.patient_id === ""
                  ? null
                  : String(a.patient_id);
              return aPatient === wantPatient;
            })
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          return [list[0] ? [list[0]] : []];
        }
        if (text.includes("idempotency_key")) {
          const actor = params[0];
          const key = params[1];
          const hit = [...actions.values()].find(
            (a) => a.actor_id === actor && a.idempotency_key === key,
          );
          return [hit ? [hit] : []];
        }
        const id = params[0];
        const actor = params[1];
        const row = actions.get(id);
        if (row && row.actor_id === actor) return [[row]];
        return [[]];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        let target = null;
        for (const p of params) {
          if (actions.has(p)) {
            target = actions.get(p);
            break;
          }
        }
        if (!target) {
          for (const a of actions.values()) {
            if (params.includes(a.id)) target = a;
          }
        }
        if (target) {
          if (text.includes("state = ?") && text.includes("approved_at")) {
            target.state = ACTION_STATES.APPROVED;
            target.approved_at = new Date().toISOString();
          } else if (text.includes("committed_at")) {
            target.state = ACTION_STATES.COMMITTED;
            target.result =
              typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
            target.committed_at = new Date().toISOString();
          } else if (text.includes("error_message") || text.includes("REJECTED")) {
            target.state = params[0];
            target.error_message = params[1];
          } else {
            target.state = params[0];
          }
        }
        return [{ affectedRows: 1, rows: target ? [target] : [] }];
      }

      return [[]];
    },
  };
}

async function main() {
  try {
    await applyMigrations();
  } catch {
    // optional for memory-pool tests
  }

  clearMethodsForTests();
  ensureSaveEncounterStickyNoteMethod();
  ensureSaveClinicalNoteDraftMethod();
  ensureSummarizeStickyNoteMethod();

  const stickyPrompt =
    "Generate an IMC Consult Note and save it as a Sticky Note.\n\n" + CLINICAL_FACTS;
  const stickySameMsg =
    "Create a Sticky Note using this information:\n\n" + CLINICAL_FACTS;
  const stickyCmdOnly = "Create an IMC Consult Note as a Sticky Note.";
  const imcOnlyPrompt =
    "Generate an IMC Consult Note.\n\n" + CLINICAL_FACTS;
  const imcConsultPrepare = "Prepare an IMC consultation note from the above.";
  const convertConsult =
    "Convert this clinical text into a consult note.\n\n" + CLINICAL_FACTS;
  const draftProgressPrompt =
    "Generate a progress note and save it without signing.\n\n" + CLINICAL_FACTS;
  const summarizePrompt = "Summarize the sticky note for this encounter";

  // 1 Create pending Sticky from raw clinical text (intent)
  pass(
    "1 create sticky intent from raw clinical text",
    Boolean(detectSaveStickyNoteIntent(stickySameMsg)?.matched),
  );

  // 2 Generate IMC as Sticky (explicit sticky wording)
  pass(
    "2 IMC Consult as Sticky intent",
    Boolean(detectSaveStickyNoteIntent(stickyPrompt)?.matched) &&
      detectSaveStickyNoteIntent(stickyPrompt).wantsImc === true,
  );

  // 2b Generate IMC Consult Note WITHOUT sticky wording → sticky method
  pass(
    "2b Generate IMC Consult Note → sticky (not draft)",
    Boolean(detectSaveStickyNoteIntent(imcOnlyPrompt)?.matched) &&
      detectSaveStickyNoteIntent(imcOnlyPrompt).viaImcConsult === true &&
      detectSaveClinicalNoteDraftIntent(imcOnlyPrompt) == null,
  );

  // 3 Raw + command same message
  pass(
    "3 same-message content+command",
    Boolean(detectSaveStickyNoteIntent(stickySameMsg)?.matched) &&
      Boolean(detectSaveStickyNoteIntent(convertConsult)?.matched),
  );

  // 4 Prior message content + next command (facts collection exercised in preview)
  const priorHistory = [{ role: "user", content: CLINICAL_FACTS }];
  pass(
    "4 prior-message clinical facts pattern",
    Boolean(detectSaveStickyNoteIntent(stickyCmdOnly)?.matched) &&
      Boolean(detectSaveStickyNoteIntent(imcConsultPrepare)?.matched) &&
      CLINICAL_FACTS.length >= 40,
  );

  // 5 Draft intent ignores IMC/sticky; progress note still drafts
  pass(
    "5 draft detector ignores IMC/sticky; progress still drafts",
    detectSaveClinicalNoteDraftIntent(stickyPrompt) == null &&
      detectSaveClinicalNoteDraftIntent(imcOnlyPrompt) == null &&
      Boolean(detectSaveClinicalNoteDraftIntent(draftProgressPrompt)),
  );

  // 6 Summarize sticky still works; does not steal create
  pass(
    "6 sticky summarize intact / ignores create",
    Boolean(detectSummarizeStickyIntent(summarizePrompt)) &&
      detectSummarizeStickyIntent(stickyPrompt) == null &&
      detectSummarizeStickyIntent(imcOnlyPrompt) == null,
  );

  // 7 Deterministic router: IMC → sticky; progress → draft
  const routedSticky = classifyIntentDeterministic(stickyPrompt);
  const routedImc = classifyIntentDeterministic(imcOnlyPrompt);
  const routedDraft = classifyIntentDeterministic(draftProgressPrompt);
  pass(
    "7 router IMC→sticky vs progress→draft",
    routedSticky.methodName === METHOD_NAME &&
      routedImc.methodName === METHOD_NAME &&
      routedDraft.methodName === "save_encounter_clinical_note_draft",
    `${routedImc.methodName} / ${routedDraft.methodName}`,
  );

  // 8 Method registered
  pass("8 method registered", Boolean(getMethod(METHOD_NAME)));

  const pool = memoryPool();
  const ctx = authorizedContext({ encounterId });

  // 9 Patient + encounter selected → preview
  const preview = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
    hintPrompt: stickyPrompt,
  });
  pass(
    "9 patient+encounter preview",
    preview.ok &&
      !preview.noop &&
      preview.payload?.action === "pend" &&
      preview.payload?.is_autosave === false &&
      preview.payload?.note_type === NOTE_TYPE_IMC &&
      /Pending Sticky Note/i.test(preview.previewText) &&
      /MAIN clinical note raw_transcript/i.test(preview.previewText) &&
      /summarized_text/i.test(preview.previewText) &&
      /cough for 3 days/i.test(preview.payload.raw_transcript) &&
      preview.payload.raw_transcript === CLINICAL_FACTS &&
      !/Not provided\./i.test(preview.payload.raw_transcript),
    preview.previewText?.slice(0, 120),
  );

  // 10 Preview without any API write
  pass(
    "10 preview without write",
    pool.notes.size === 0 && pool.sessions.size === 0,
    `notes=${pool.notes.size}`,
  );

  // 11 No encounter selected
  let noEnc = false;
  try {
    await previewStickyNoteSave(
      pool,
      authorizedContext({ encounterId: null }),
      { clinicalFacts: CLINICAL_FACTS, hintPrompt: stickyCmdOnly },
    );
  } catch (err) {
    noEnc = /select an encounter/i.test(String(err.message));
  }
  const preparedMissing = await prepareMethodCall(METHOD_NAME, {
    clinicalContext: authorizedContext({ encounterId: null }),
    payload: { clinicalFacts: CLINICAL_FACTS, hintPrompt: stickyCmdOnly },
    history: [],
    pool,
  });
  pass(
    "11 no encounter selected",
    noEnc ||
      (preparedMissing.ok === false && preparedMissing.needsInput === true),
  );

  // 12 Patient identity mismatch
  const mismatch = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    clinicalFacts:
      CLINICAL_FACTS +
      "\nPatient Name: Completely Different Person\nMRN: ZZ-99999\nDOB: 01/01/1950",
    hintPrompt: stickyCmdOnly,
  });
  pass(
    "12 patient identity mismatch stops",
    mismatch.noop === true && mismatch.identityMismatch === true,
    mismatch.previewText?.slice(0, 100),
  );

  // 13 Encounter belongs to another patient
  let otherPatient = false;
  try {
    await previewStickyNoteSave(
      pool,
      authorizedContext({ encounterId: encounterOtherPatient }),
      {
        encounterId: encounterOtherPatient,
        clinicalFacts: CLINICAL_FACTS,
      },
    );
  } catch (err) {
    otherPatient = /not found|access denied|403|404/i.test(String(err.message));
  }
  pass("13 encounter other patient rejected", otherPatient);

  // 14 Encounter belongs to another practice
  let otherPractice = false;
  try {
    await previewStickyNoteSave(
      pool,
      authorizedContext({
        practiceId: practiceA,
        encounterId: encounterOtherPractice,
      }),
      {
        encounterId: encounterOtherPractice,
        clinicalFacts: CLINICAL_FACTS,
      },
    );
  } catch (err) {
    otherPractice = /not found|access denied|403|404/i.test(String(err.message));
  }
  pass("14 encounter other practice rejected", otherPractice);

  // 15 Actor cannot access (wrong patient scope on same encounter)
  let noAccess = false;
  try {
    await previewStickyNoteSave(
      pool,
      authorizedContext({ patientId: patientB, encounterId }),
      { encounterId, clinicalFacts: CLINICAL_FACTS },
    );
  } catch (err) {
    noAccess = /not found|access denied|403|404/i.test(String(err.message));
  }
  pass("15 actor cannot access encounter", noAccess);

  // 16 Existing Sticky Draft present
  pool.notes.set("sticky-existing", {
    noteId: "sticky-existing",
    encounterId,
    source: "sticky_note",
    status: "Draft",
    sticky_note_text: "Prior sticky body",
    raw_transcript: "Prior sticky body",
    note_type: NOTE_TYPE_IMC,
    dos: "2026-11-19",
  });
  pool.sessions.set("sticky-existing", {
    id: "ts-sticky-existing",
    sticky_note_text: "Prior sticky body",
    raw_transcript: "Prior sticky body",
  });
  const existingDraft = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
    hintPrompt: stickyPrompt,
  });
  pass(
    "16 existing sticky draft → Pend/Save update (PUT)",
    existingDraft.ok &&
      !existingDraft.noop &&
      existingDraft.existingSticky === true &&
      existingDraft.payload?.operation === "update" &&
      existingDraft.payload?.id === "sticky-existing" &&
      existingDraft.payload?.action === "pend" &&
      existingDraft.payload?.is_autosave === false &&
      /Prior sticky body/i.test(existingDraft.payload?.raw_transcript || "") &&
      /cough for 3 days/i.test(existingDraft.payload?.raw_transcript || ""),
    JSON.stringify({
      operation: existingDraft.payload?.operation,
      id: existingDraft.payload?.id,
      action: existingDraft.payload?.action,
    }),
  );
  pool.notes.delete("sticky-existing");
  pool.sessions.delete("sticky-existing");

  // 17 Main clinical note Final
  pool.notes.set("main-final", {
    noteId: "main-final",
    encounterId,
    source: null,
    status: "Final",
    is_finalize: true,
    raw_transcript: "Final main note",
  });
  const mainFinal = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
  });
  pass(
    "17 main clinical Final blocked",
    mainFinal.noop === true && mainFinal.blockedFinal === true,
  );
  pool.notes.delete("main-final");

  // 18 Existing Sticky Final
  pool.notes.set("sticky-final", {
    noteId: "sticky-final",
    encounterId,
    source: "sticky_note",
    status: "Final",
    sticky_note_text: "Final sticky",
    raw_transcript: "Final sticky",
  });
  const stickyFinal = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
  });
  pass(
    "18 sticky Final blocked",
    stickyFinal.noop === true && stickyFinal.blockedFinal === true,
  );
  pool.notes.delete("sticky-final");

  // 19 Prior-message facts → preview
  const priorPreview = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    hintPrompt: stickyCmdOnly,
    history: priorHistory,
  });
  pass(
    "19 prior-message clinical facts preview",
    priorPreview.ok &&
      !priorPreview.noop &&
      Boolean(priorPreview.payload?.raw_transcript),
  );

  // Force pend-only args (note_type must be a StickyNoteModal value)
  const unsafe = {
    encounterId,
    stickyText: STUB_IMC,
    action: "finalize",
    is_autosave: true,
    note_type: "Something Else",
    dos: "2026-11-19",
    hintPrompt: "Create an IMC Consult Note",
  };
  applyStickyPendBackendArgs(unsafe, ctx);
  pass(
    "19b pend-only enforcement",
    unsafe.action === "pend" &&
      unsafe.is_autosave === false &&
      unsafe.raw_transcript === STUB_IMC &&
      unsafe.note_type === NOTE_TYPE_IMC &&
      unsafe.created_by === actorId,
  );

  // 20 Propose + confirm creates exactly one sticky
  const freshPreview = await previewStickyNoteSave(pool, ctx, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
    hintPrompt: stickyPrompt,
    noteType: NOTE_TYPE_IMC,
  });
  const proposed = await proposeAction(pool, ctx, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: {
      methodName: METHOD_NAME,
      encounterId,
      clinicalFacts: CLINICAL_FACTS,
    },
    contextEpoch: 1,
    previewOverride: {
      ...freshPreview,
      payload: { methodName: METHOD_NAME, ...freshPreview.payload },
    },
  });
  pass("20 propose stores preview", proposed.ok && !proposed.noop);

  const pending = await getLatestPreviewForActor(pool, ctx);
  pass(
    "21 pending awaiting confirm",
    pending && pending.state === ACTION_STATES.PREVIEW,
  );
  pass("22 still no write before confirm", pool.notes.size === 0);

  const committed = await approveAndCommitAction(pool, ctx, {
    actionId: pending.id,
  });
  const stickyNotes = [...pool.notes.values()].filter(
    (n) => n.source === "sticky_note",
  );
  pass(
    "23 confirmation creates exactly one sticky",
    committed.ok &&
      stickyNotes.length === 1 &&
      stickyNotes[0].encounterId === encounterId &&
      stickyNotes[0].status === "Draft" &&
      stickyNotes[0].source === "sticky_note" &&
      (stickyNotes[0].action === "pend" ||
        committed.outcome?.action === "pend"),
    `notes=${stickyNotes.length}; ${committed.outcome?.message || ""}`,
  );

  // 24 Confirmation retry does not duplicate
  const retry = await approveAndCommitAction(pool, ctx, {
    actionId: pending.id,
  });
  const stickyAfterRetry = [...pool.notes.values()].filter(
    (n) => n.source === "sticky_note",
  );
  pass(
    "24 confirmation retry no duplicate",
    retry.ok &&
      retry.replayed === true &&
      stickyAfterRetry.length === 1,
  );

  // 25 Cancellation creates no sticky
  const pool2 = memoryPool();
  const ctx2 = authorizedContext({ encounterId });
  const preview2 = await previewStickyNoteSave(pool2, ctx2, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
    hintPrompt: stickyPrompt,
    noteType: NOTE_TYPE_IMC,
  });
  const proposed2 = await proposeAction(pool2, ctx2, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, encounterId },
    contextEpoch: 1,
    previewOverride: {
      ...preview2,
      payload: { methodName: METHOD_NAME, ...preview2.payload },
    },
  });
  const pending2 = await getLatestPreviewForActor(pool2, ctx2);
  await rejectAction(pool2, ctx2, pending2.id, "cancelled");
  pass(
    "25 cancellation creates no sticky",
    proposed2.ok && pool2.notes.size === 0,
  );

  // 26 Existing clinical note draft flow still works for non-IMC (detector + method)
  pass(
    "26 clinical note draft flow intact (progress note)",
    Boolean(detectSaveClinicalNoteDraftIntent(draftProgressPrompt)) &&
      Boolean(getMethod("save_encounter_clinical_note_draft")),
  );

  // 26b Signed encounter still allows Pending Sticky when note is not Final
  const poolSigned = memoryPool();
  poolSigned.encounters.get(encounterId).is_signed_notes = true;
  const ctxSigned = authorizedContext({ encounterId });
  const signedPreview = await previewStickyNoteSave(poolSigned, ctxSigned, {
    encounterId,
    clinicalFacts: CLINICAL_FACTS,
    hintPrompt: stickyPrompt,
    noteType: NOTE_TYPE_IMC,
  });
  pass(
    "26b signed encounter Pending Sticky permitted (not Final)",
    signedPreview.ok &&
      !signedPreview.noop &&
      /notes_signed=true|signed/i.test(signedPreview.previewText) &&
      signedPreview.payload?.action === "pend",
    signedPreview.previewText?.slice(0, 160),
  );

  // 27 Sticky summarization still registered
  pass(
    "27 sticky summarization intact",
    Boolean(detectSummarizeStickyIntent(summarizePrompt)) &&
      Boolean(getMethod("summarize_encounter_sticky_note")),
  );

  // 28 Practice worklist not claimed by sticky create (detector returns matched sticky)
  pass(
    "28 sticky create not worklist",
    routedSticky.intent === "WORKFLOW_ACTION" &&
      routedSticky.methodName === METHOD_NAME,
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `Results: ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    for (const f of failed) {
      console.log(`FAIL detail: ${f.name} — ${f.detail || ""}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
