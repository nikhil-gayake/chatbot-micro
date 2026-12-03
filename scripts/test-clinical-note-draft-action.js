/**
 * Scenario 1 — save / update clinical note draft (unsigned)
 *
 * Usage:
 *   node scripts/test-clinical-note-draft-action.js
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

// Stub LLM before modules that call it
const aiChatEngine = require("../services/aiChatEngine");
aiChatEngine.runChatEngine = async () =>
  [
    "SUBJECTIVE:",
    "Patient presents with cough for 3 days, mild sore throat and nasal congestion.",
    "Denies fever, shortness of breath and chest pain. Reports mild fatigue.",
    "OBJECTIVE:",
    "Alert, no acute distress.",
    "ASSESSMENT:",
    "Viral upper respiratory symptoms (as reported).",
    "PLAN:",
    "Supportive care, hydration, monitor symptoms, follow up if worsens.",
  ].join("\n");

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  extractClinicalFactsFromPrompt,
  resolveEncounterTargetForWrite,
  previewClinicalNoteDraftSave,
  commitClinicalNoteDraftLocal,
  applyDraftOnlyBackendArgs,
  ensureDraftUnderPatientHeader,
  isRestrictedNoteStatus,
  METHOD_NAME,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectSummarizeStickyIntent,
} = require("../services/apiMethods/methods/summarizeStickyNoteMethod");
const {
  clearMethodsForTests,
  getMethod,
  prepareMethodCall,
  executeMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");
const {
  ensureSummarizeStickyNoteMethod,
} = require("../services/apiMethods/methods/summarizeStickyNoteMethod");
const {
  proposeAction,
  approveAndCommitAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  handleSupportedWorkflowAction,
} = require("../handlers/actionHandler");
const { applyMigrations } = require("./apply-migrations");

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
  });

  const notes = new Map();
  const actions = new Map();

  return {
    encounters,
    notes,
    actions,
    patients,
    async execute(sql, params = []) {
      const text = String(sql);

      if (text.includes("FROM public.patients") && text.includes("WHERE id")) {
        const id = params[0];
        const row = patients.get(id);
        return [row ? [row] : []];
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
        const found = [...notes.values()].find(
          (n) =>
            n.encounterId === eid &&
            encounters.get(eid)?.patient_id === patientId &&
            encounters.get(eid)?.practice_id === practiceId,
        );
        if (!found) return [[]];
        return [
          [
            {
              note_id: found.noteId,
              encounter_id: found.encounterId,
              note_type: found.note_type || "progress_note",
              specialty: found.specialty || "General Medicine",
              dos: found.dos || "2026-11-19",
              status: found.status || "Draft",
              source: null,
              updated_at: found.updated_at || new Date().toISOString(),
              patient_id: patientId,
              encounter_mrn: "MRN1",
              encounter_dos: "2026-11-19",
              visit_status: "Not Seen",
              practice_id: practiceId,
              transcription_session_id: "ts1",
              raw_transcript: found.raw_transcript || "",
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
        const id = params[0];
        const actor = params[1];
        const row = actions.get(id);
        if (row && row.actor_id === actor) return [[row]];
        return [[]];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        const id = params.includes(actorId)
          ? params[params.length - 2] || params[2]
          : params[params.length - 1];
        // Best-effort: find by id among params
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
          } else if (text.includes("error_message")) {
            target.state = params[0];
            target.error_message = params[1];
          } else {
            target.state = params[0];
          }
        }
        return [{ affectedRows: 1, rows: target ? [target] : [] }];
      }

      if (text.includes("SELECT 1 AS ok") || text.includes("assertPatient")) {
        return [[{ ok: 1 }]];
      }

      return [[]];
    },
  };
}

async function main() {
  try {
    await applyMigrations();
  } catch {
    // migrations optional for memory-pool tests
  }

  clearMethodsForTests();
  ensureSaveClinicalNoteDraftMethod();
  ensureSummarizeStickyNoteMethod();

  const generateSavePrompt = [
    "Generate a clinical note for the current patient encounter using the clinical information I provided.",
    "Organize it into appropriate clinical sections. Do not add clinical facts that were not provided.",
    "Save or update the note in the current encounter without signing it.",
    "",
    "Patient presents with cough for 3 days, mild sore throat and nasal congestion.",
    "Denies fever, shortness of breath and chest pain. Reports mild fatigue.",
    "Physical examination shows patient alert and in no acute distress.",
    "Plan: supportive care, hydration, monitor symptoms and follow up if symptoms worsen.",
  ].join("\n");

  const updatePrompt = [
    "Update the existing clinical note in the current encounter by adding the following information",
    "to the relevant section without removing or rewriting unrelated existing information:",
    "Patient reports that cough is improving slightly but nasal congestion persists.",
    "Continue supportive care and monitor symptoms. Do not sign the note.",
  ].join(" ");

  // 1 detect save intent
  pass(
    "1 detect generate+save intent",
    Boolean(detectSaveClinicalNoteDraftIntent(generateSavePrompt)),
  );

  // 2 summarize does not steal save intent
  pass(
    "2 summarize ignores save intent",
    detectSummarizeStickyIntent(generateSavePrompt) == null,
  );

  // 3 prepare + named note type IS create/draft; IMC consult uses sticky method;
  // bare prepare without note is not draft
  const {
    detectSaveStickyNoteIntent,
  } = require("../services/actions/stickyNoteSaveAction");
  pass(
    "3 prepare progress is draft; IMC consult is sticky; bare prepare is not",
    Boolean(
      detectSaveClinicalNoteDraftIntent(
        "Prepare a progress note for this patient",
      ),
    ) &&
      detectSaveClinicalNoteDraftIntent("Prepare an IMC consultation note") ==
        null &&
      Boolean(
        detectSaveStickyNoteIntent("Prepare an IMC consultation note")?.matched,
      ) &&
      detectSaveClinicalNoteDraftIntent("Prepare the patient for PT evaluation") ==
        null,
  );

  // 4 facts extraction
  const facts = extractClinicalFactsFromPrompt(generateSavePrompt);
  pass("4 extract clinical facts", /cough for 3 days/i.test(facts), facts.slice(0, 80));

  // 5 write resolver: context encounter
  const resolvedCtx = resolveEncounterTargetForWrite({
    prompt: generateSavePrompt,
    clinicalContext: authorizedContext({ encounterId }),
    encounters: [
      { encounterId, dateOfService: "2026-11-19" },
      { encounterId: encounterOtherPractice, dateOfService: "2026-11-18" },
    ],
  });
  pass(
    "5 resolve uses context encounter (no latest guess)",
    resolvedCtx.encounterId === encounterId &&
      resolvedCtx.reason === "context_encounter",
    resolvedCtx.reason,
  );

  // 6 missing encounter rejected by resolver
  const unresolved = resolveEncounterTargetForWrite({
    prompt: "Save the clinical note without signing",
    clinicalContext: authorizedContext({ encounterId: null }),
    encounters: [
      { encounterId, dateOfService: "2026-11-19" },
      { encounterId: encounterOtherPractice, dateOfService: "2026-11-18" },
    ],
  });
  pass(
    "6 ambiguous encounters → unresolved (no silent latest)",
    unresolved.encounterId == null,
    unresolved.reason,
  );

  const pool = memoryPool();
  const ctx = authorizedContext({ encounterId });

  // 7 method registered
  pass("7 method registered", Boolean(getMethod(METHOD_NAME)));

  // 8 prepare asks when encounter missing
  const preparedMissing = await prepareMethodCall(METHOD_NAME, {
    clinicalContext: authorizedContext({ encounterId: null }),
    payload: { clinicalFacts: facts, hintPrompt: generateSavePrompt },
    history: [],
    pool,
  });
  pass(
    "8 missing encounter needs input",
    preparedMissing.ok === false && preparedMissing.needsInput === true,
  );

  // 9 preview create (no persist yet)
  const preview = await previewClinicalNoteDraftSave(pool, ctx, {
    encounterId,
    clinicalFacts: facts,
    noteType: detectNoteType(generateSavePrompt),
  });
  pass(
    "9 preview create draft",
    preview.ok &&
      preview.operation === "create" &&
      /UNSIGNED DRAFT/i.test(preview.previewText) &&
      /confirm/i.test(preview.previewText) &&
      Boolean(preview.payload.draftText),
  );
  pass(
    "9b draft includes PATIENT INFORMATION header above body",
    /PATIENT INFORMATION/i.test(preview.payload.draftText) &&
      /Patient Name\s*:/i.test(preview.payload.draftText) &&
      /SUBJECTIVE/i.test(preview.payload.draftText) &&
      preview.payload.draftText.indexOf("PATIENT INFORMATION") <
        preview.payload.draftText.indexOf("SUBJECTIVE"),
    preview.payload.draftText.slice(0, 180),
  );
  pass(
    "9c helper places body under header",
    (() => {
      const out = ensureDraftUnderPatientHeader({
        draftText: "Chief Complaint: cough",
        existingNoteHtml: "",
        patientFields: {
          first_name: "Ricardo",
          last_name: "Journey",
          mrn: "MRN1",
          fin: "FIN1",
          dob: "1980-06-02",
        },
      });
      return (
        /PATIENT INFORMATION/i.test(out) &&
        /Journey, Ricardo/i.test(out) &&
        /Chief Complaint: cough/i.test(out) &&
        out.indexOf("PATIENT INFORMATION") < out.indexOf("Chief Complaint")
      );
    })(),
  );
  pass(
    "10 preview does not persist",
    pool.notes.size === 0,
    `notes=${pool.notes.size}`,
  );

  // 11 unauthorized patient
  let unauthOk = false;
  try {
    await previewClinicalNoteDraftSave(
      pool,
      authorizedContext({ patientId: patientB, encounterId }),
      { encounterId, clinicalFacts: facts },
    );
  } catch (err) {
    unauthOk = /not found|access denied|403|404/i.test(String(err.message));
  }
  pass("11 wrong-patient encounter rejected", unauthOk);

  // 12 wrong practice
  let wrongPractice = false;
  try {
    await previewClinicalNoteDraftSave(
      pool,
      authorizedContext({ practiceId: practiceB, encounterId }),
      { encounterId, clinicalFacts: facts },
    );
  } catch (err) {
    wrongPractice = /not found|access denied|403|404/i.test(String(err.message));
  }
  pass("12 wrong-practice encounter rejected", wrongPractice);

  // 13 draft-only enforcement
  const unsafe = {
    encounterId,
    draftText: "Test draft body",
    status: "Final",
    is_finalize: true,
    trigger_summary: true,
    noteType: "progress_note",
    dos: "11-19-2026",
  };
  applyDraftOnlyBackendArgs(unsafe);
  pass(
    "13 draft-only flags forced",
    unsafe.status === "Draft" &&
      unsafe.is_finalize === false &&
      unsafe.trigger_summary === false &&
      unsafe.raw_transcript === "Test draft body",
  );

  // 14 propose + confirm creates draft
  const proposed = await proposeAction(pool, ctx, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: {
      methodName: METHOD_NAME,
      encounterId,
      clinicalFacts: facts,
      noteType: "progress_note",
    },
    contextEpoch: 1,
    previewOverride: {
      ...preview,
      payload: { methodName: METHOD_NAME, ...preview.payload },
    },
  });
  pass("14 propose stores preview", proposed.ok && !proposed.noop);

  const pending = await getLatestPreviewForActor(pool, ctx);
  pass(
    "15 pending awaiting confirm",
    pending && pending.state === ACTION_STATES.PREVIEW,
  );

  // 16 save without confirm — notes still empty
  pass("16 no save without confirm", pool.notes.size === 0);

  const committed = await approveAndCommitAction(pool, ctx, {
    actionId: pending.id,
  });
  pass(
    "17 confirm saves draft",
    committed.ok &&
      committed.outcome?.status === "Draft" &&
      committed.outcome?.signed === false &&
      pool.notes.size === 1,
    committed.outcome?.message,
  );

  const saved = [...pool.notes.values()][0];
  pass(
    "18 note remains unsigned Draft",
    saved.status === "Draft" && saved.is_finalize === false,
  );

  // 19 update preserves prior content when generating merge (stub returns full note;
  //     commit replaces with new draft text — existing content included by generator input)
  pool.notes.set(saved.noteId, {
    ...saved,
    raw_transcript: "PRIOR UNRELATED CONTENT about chronic hypertension plan.",
  });
  const updatePreview = await previewClinicalNoteDraftSave(pool, ctx, {
    encounterId,
    clinicalFacts: extractClinicalFactsFromPrompt(updatePrompt),
    noteType: "progress_note",
  });
  pass(
    "19 update preview operation",
    updatePreview.operation === "update" && Boolean(updatePreview.noteId),
  );

  const updateCommit = await commitClinicalNoteDraftLocal(pool, ctx, {
    ...updatePreview.payload,
  });
  pass(
    "20 update commit",
    updateCommit.ok && updateCommit.operation === "update",
  );

  // 21 restricted Final note
  pool.notes.set(saved.noteId, { ...saved, status: "Final" });
  let blockedFinal = false;
  try {
    await previewClinicalNoteDraftSave(pool, ctx, {
      encounterId,
      clinicalFacts: facts,
    });
  } catch (err) {
    blockedFinal = /Final|unsigned Draft|409/i.test(String(err.message));
  }
  pass("21 Final note modification rejected", blockedFinal);
  pass("22 restricted status helper", isRestrictedNoteStatus("Signed"));

  // 23 signed encounter
  pool.encounters.get(encounterId).is_signed_notes = true;
  pool.notes.set(saved.noteId, { ...saved, status: "Draft" });
  let blockedSignedEnc = false;
  try {
    await previewClinicalNoteDraftSave(pool, ctx, {
      encounterId,
      clinicalFacts: facts,
    });
  } catch (err) {
    blockedSignedEnc = /signed notes/i.test(String(err.message));
  }
  pass("23 signed encounter rejected", blockedSignedEnc);
  pool.encounters.get(encounterId).is_signed_notes = false;

  // 24 patient switch cannot commit pending for other patient
  const pool2 = memoryPool();
  const preview2 = await previewClinicalNoteDraftSave(
    pool2,
    ctx,
    { encounterId, clinicalFacts: facts },
  );
  await proposeAction(pool2, ctx, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, encounterId, clinicalFacts: facts },
    previewOverride: {
      ...preview2,
      payload: { methodName: METHOD_NAME, ...preview2.payload },
    },
  });
  const pending2 = await getLatestPreviewForActor(pool2, ctx);
  let switchBlocked = false;
  try {
    await approveAndCommitAction(
      pool2,
      authorizedContext({ patientId: patientB }),
      { actionId: pending2.id },
    );
  } catch (err) {
    switchBlocked = /access denied|403/i.test(String(err.message));
  }
  pass("24 patient switch blocks pending commit", switchBlocked);

  // 25 summarize still registered / unaffected
  pass(
    "25 summarize method still registered",
    Boolean(getMethod("summarize_encounter_sticky_note")),
  );
  pass(
    "26 summarize still matches digest-only",
    Boolean(
      detectSummarizeStickyIntent(
        "Summarize the sticky note for this encounter",
      ),
    ),
  );

  // 27 duplicate confirm returns replayed
  const pool3 = memoryPool();
  const p3 = await previewClinicalNoteDraftSave(pool3, ctx, {
    encounterId,
    clinicalFacts: facts,
  });
  const prop3 = await proposeAction(pool3, ctx, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, encounterId },
    previewOverride: {
      ...p3,
      payload: { methodName: METHOD_NAME, ...p3.payload },
    },
  });
  const pend3 = await getLatestPreviewForActor(pool3, ctx);
  const c1 = await approveAndCommitAction(pool3, ctx, { actionId: pend3.id });
  const c2 = await approveAndCommitAction(pool3, ctx, { actionId: pend3.id });
  pass(
    "27 duplicate confirm replay-safe",
    c1.ok && c2.ok && c2.replayed === true && pool3.notes.size === 1,
  );

  // 28 handler end-to-end preview text (no write)
  const pool4 = memoryPool();
  const reply = await handleSupportedWorkflowAction({
    pool: pool4,
    clinicalContext: ctx,
    prompt: generateSavePrompt,
    history: [],
    contextEpoch: 1,
    forceRoute: true,
    preRouted: {
      methodName: METHOD_NAME,
      payload: {
        encounterId,
        clinicalFacts: facts,
        noteType: "progress_note",
      },
      source: "test",
    },
  });
  pass(
    "28 handler returns preview (no persist)",
    typeof reply === "string" &&
      /confirm/i.test(reply) &&
      pool4.notes.size === 0,
  );

  // 29 executeMethod local path
  const exec = await executeMethod(METHOD_NAME, {
    clinicalContext: ctx,
    payload: {
      encounterId,
      draftText: "LOCAL DRAFT ONLY",
      noteType: "progress_note",
      dos: "11-19-2026",
      operation: "create",
    },
    pool: memoryPool(),
  });
  pass(
    "29 local execute draft-only",
    exec.ok && exec.result?.status === "Draft" && exec.result?.signed === false,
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
