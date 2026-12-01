/**
 * Phase 3.4 / Scenario 6B — Individual encounter-level Sign Notes
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-sign-encounter-notes.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
delete process.env.CHATBOT_TEST_SIGN_PERM;

const jwt = require("jsonwebtoken");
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
const locA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const encounterSigned = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterDeleted = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const encounterWrongPractice = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const encounterNoNote = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encounterDraft = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const encounterFinal = "99999999-9999-4999-8999-999999999999";
const encounterBilled = "88888888-8888-4888-8888-888888888888";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  METHOD_NAME,
  detectSignEncounterNotesIntent,
  detectAmbiguousSignTarget,
  previewSignEncounterNotes,
  commitSignEncounterNotesLocal,
  assertCanSignEncounterNotes,
  assertEncounterEligibleForSign,
  applySignBackendArgs,
  resolveEncounterTargetForWrite,
} = require("../services/actions/signEncounterNotesAction");
const {
  detectSeenUnseenIntent,
  isActionConfirmation,
} = require("../services/actions/encounterTargetResolver");
const {
  detectBulkMarkSeenIntent,
} = require("../services/actions/bulkMarkSeenAction");
const {
  clearMethodsForTests,
  getMethod,
  executeMethod,
  prepareMethodCall,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureSignEncounterNotesMethod,
} = require("../services/apiMethods/methods/signEncounterNotesMethod");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  extractPatientQueryDeterministic,
  resolveNamedPatientFromPrompt,
} = require("../utils/patientSearch");
const { clinicTodayYmd } = require("../services/practiceWorklistService");
const { NO_PATIENT_MESSAGE } = require("../handlers/encounterHandler");

function ctx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    encounterId,
    ...overrides,
  });
}

function token(roles = ["PROVIDER"]) {
  return jwt.sign(
    { id: actorId, roles, email: "doc@test.com" },
    process.env.JWT_SECRET,
  );
}

function makePool(seed = {}) {
  const encounters = new Map();
  const notes = new Map();
  const base = {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Seen",
    visit_type: "IP Visit",
    provider_id: null,
    resident_id: null,
    location_id: locA,
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    is_not_seen: false,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    note_signed_by: null,
    is_sidelist: false,
    practice_id: practiceA,
    location_name: "Loc A",
    provider_name: null,
    mrn: "MRN-A",
    ...seed.sourceOverrides,
  };
  encounters.set(encounterId, { ...base });
  encounters.set(encounterSigned, {
    ...base,
    id: encounterSigned,
    is_signed_notes: true,
    note_signed_by: actorId,
    visit_status: "Completed",
    provider_id: actorId,
  });
  encounters.set(encounterDeleted, {
    ...base,
    id: encounterDeleted,
    is_delete: true,
  });
  encounters.set(encounterWrongPractice, {
    ...base,
    id: encounterWrongPractice,
    practice_id: practiceB,
  });
  encounters.set(encounterNoNote, {
    ...base,
    id: encounterNoNote,
  });
  encounters.set(encounterDraft, {
    ...base,
    id: encounterDraft,
  });
  encounters.set(encounterFinal, {
    ...base,
    id: encounterFinal,
  });
  encounters.set(encounterBilled, {
    ...base,
    id: encounterBilled,
    sent_for_billing: true,
  });

  notes.set(encounterDraft, {
    noteId: "n-draft",
    encounterId: encounterDraft,
    status: "Draft",
    is_finalize: false,
    summarizedText: "draft summary",
  });
  notes.set(encounterFinal, {
    noteId: "n-final",
    encounterId: encounterFinal,
    status: "Final",
    is_finalize: true,
    summarizedText: "final summary",
  });

  let apiCalls = [];
  const actions = new Map();

  return {
    encounters,
    notes,
    actions,
    apiCalls: () => apiCalls,
    async __onSignEncounterNotes({ id, dos }) {
      apiCalls.push({ id, dos });
      if (seed.backendFail) {
        throw new Error("backend_sign_failed");
      }
      if (seed.backendStatus) {
        return {
          error: true,
          status: seed.backendStatus,
          message: seed.backendMessage || "Sign failed",
        };
      }
      const row = encounters.get(id);
      if (!row || row.is_delete) {
        return { error: true, status: 404, message: "Encounter not found" };
      }
      const noteBefore = notes.get(id);
      row.is_signed_notes = true;
      row.note_signed_by = actorId;
      row.visit_status = "Completed";
      row.provider_id = actorId;
      row.seen_by_user_id = actorId;
      row.seen_by_role = "DOCTOR";
      row.seen_at = "2026-11-23T12:00:00Z";
      return {
        noteStatusBefore: noteBefore?.status || null,
        noteFinalizeBefore: noteBefore?.is_finalize || false,
      };
    },
    async execute(sql, params = []) {
      const q = String(sql).replace(/\s+/g, " ").toLowerCase();
      const text = String(sql);

      if (text.includes("FROM public.patients")) {
        if (String(params[0]) === patientA && String(params[1]) === practiceA) {
          return [
            [
              {
                id: patientA,
                first_name: "Ann",
                last_name: "Alpha",
                mrn: "MRN-A",
              },
            ],
          ];
        }
        if (String(params[0]) === patientB) {
          // Cross-practice patient must not resolve for practice A
          return [[]];
        }
        return [[]];
      }

      if (text.includes("FROM public.users u") && text.includes("ula.user_id")) {
        const uid = String(params[0] || "");
        const practice = String(params[1] || "");
        if (practice !== practiceA) return [[]];
        if (uid === actorId) {
          return [
            [
              {
                id: actorId,
                display_name: "Mike Tyson M.D",
                credential: "M.D",
              },
            ],
          ];
        }
        if (uid === "55555555-5555-4555-8555-555555555555") {
          return [
            [
              {
                id: uid,
                display_name: "John Smith MD",
                credential: "MD",
              },
            ],
          ];
        }
        if (uid === "77777777-7777-4777-8777-777777777777") {
          return [
            [
              {
                id: uid,
                display_name: "Ashley Martin",
                credential: null,
              },
            ],
          ];
        }
        // Orphan / unresolved user id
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
          row.is_delete ||
          String(row.patient_id) !== String(params[1]) ||
          String(row.practice_id) !== String(params[2])
        ) {
          return [[]];
        }
        return [[row]];
      }

      if (text.includes("FROM public.clinical_notes") || q.includes("from public.clinical_notes")) {
        const eid = params[0];
        const n = notes.get(eid);
        if (!n) return [[]];
        return [[
          {
            note_id: n.noteId,
            encounter_id: eid,
            status: n.status,
            is_finalize: n.is_finalize,
            summarized_text: n.summarizedText || "",
            raw_transcript: "",
            patient_id: patientA,
            practice_id: practiceA,
          },
        ]];
      }

      if (text.includes("UPDATE public.encounters") && text.includes("RETURNING")) {
        const id = params[params.length - 2];
        const patientId = params[params.length - 1];
        const row = encounters.get(id);
        if (!row || row.patient_id !== patientId) return [[]];
        if (row.is_signed_notes === true) return [[]];
        row.is_signed_notes = true;
        row.note_signed_by = actorId;
        row.visit_status = "Completed";
        row.provider_id = actorId;
        row.seen_by_user_id = actorId;
        row.seen_by_role = "DOCTOR";
        row.seen_at = "2026-11-23T12:00:00Z";
        apiCalls.push({ id, dos: "local" });
        return [[row]];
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
          payload:
            typeof params[7] === "string" ? JSON.parse(params[7]) : params[7],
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
          updated_at: new Date().toISOString(),
        };
        actions.set(row.id, row);
        return [{ affectedRows: 1, rows: [row] }];
      }

      if (text.includes("FROM chatbot_action_requests") && text.includes("WHERE id = ?")) {
        const row = actions.get(params[0]);
        if (row && row.actor_id === params[1]) return [[row]];
        return [[]];
      }

      if (
        text.includes("FROM chatbot_action_requests") &&
        text.includes("state = ?") &&
        text.includes("expires_at > NOW()")
      ) {
        const wantPatient =
          /patient_id IS NULL/i.test(text) ? null : String(params[2]);
        const state = params[params.length - 1];
        const list = [...actions.values()]
          .filter((a) => {
            if (a.actor_id !== params[0] || a.practice_id !== params[1]) {
              return false;
            }
            if (a.state !== state) return false;
            if (new Date(a.expires_at).getTime() <= Date.now()) return false;
            const aPatient =
              a.patient_id == null ? null : String(a.patient_id);
            return aPatient === wantPatient;
          })
          .sort((a, b) =>
            String(b.created_at).localeCompare(String(a.created_at)),
          );
        return [list[0] ? [list[0]] : []];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        let targetId = params.find((p) => typeof p === "string" && actions.has(p));
        const row = targetId ? actions.get(targetId) : null;
        if (!row) return [{ affectedRows: 0 }];
        if (text.includes("approved_at")) {
          row.state = params[0];
          row.approved_at = new Date().toISOString();
        } else if (text.includes("result")) {
          row.state = params[0];
          row.result =
            typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
          row.committed_at = new Date().toISOString();
        } else if (text.includes("error_message")) {
          row.state = params[0];
          row.error_message = params[1];
        } else {
          row.state = params[0];
        }
        row.updated_at = new Date().toISOString();
        return [{ affectedRows: 1 }];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();
  ensureSignEncounterNotesMethod();

  pass(
    "1 detect sign this encounter",
    detectSignEncounterNotesIntent("Sign this encounter.")?.matched === true,
  );
  pass(
    "2 detect Sign Notes for this patient",
    detectSignEncounterNotesIntent("Sign Notes for this patient.")?.matched ===
      true,
  );
  pass(
    "3 detect sign selected / rounding list",
    detectSignEncounterNotesIntent("Sign the selected encounter.")?.matched ===
      true &&
      detectSignEncounterNotesIntent("Sign the Rounding List encounter.")
        ?.matched === true,
  );
  pass(
    "4 bulk sign not matched",
    detectSignEncounterNotesIntent("Sign all unsigned encounters") == null,
  );
  pass(
    "5 clinical-note sign asks clarification",
    detectAmbiguousSignTarget("Sign the clinical note")?.ambiguousClinicalNote ===
      true &&
      classifyIntentDeterministic("Sign the clinical note").intent ===
        INTENTS.CLARIFICATION,
  );
  pass(
    "6 classify → WORKFLOW sign_encounter_notes",
    classifyIntentDeterministic("Sign this encounter.").methodName ===
      METHOD_NAME &&
      classifyIntentDeterministic("Sign this encounter.").intent ===
        INTENTS.WORKFLOW_ACTION,
  );
  pass(
    "7 mark seen/unseen not stolen",
    detectSignEncounterNotesIntent("Mark this encounter as unseen") == null &&
      detectSeenUnseenIntent("Mark this encounter as unseen")?.seen === false &&
      detectBulkMarkSeenIntent("Mark all unseen encounters as seen")?.seen ===
        true,
  );
  pass("8 method registered", Boolean(getMethod(METHOD_NAME)));

  const clinical = ctx();
  const authToken = token();
  const pool = makePool();

  const preview = await previewSignEncounterNotes(pool, clinical, {
    encounterId,
    authToken,
  });
  pass(
    "9 sign eligible unsigned preview",
    preview.ok &&
      !preview.noop &&
      /SIGN NOTES/i.test(preview.previewText) &&
      preview.payload.sourceFingerprint,
  );
  pass(
    "10 preview side-effect disclosure",
    /visit_status → Completed/i.test(preview.previewText) &&
      /provider_id →/i.test(preview.previewText) &&
      /seen_by_role → DOCTOR/i.test(preview.previewText) &&
      /is_signed_notes → true/i.test(preview.previewText) &&
      /NOT finalize the clinical note/i.test(preview.previewText) &&
      /NOT insert a NoteEditor signature/i.test(preview.previewText) &&
      /Patient: Alpha, Ann/i.test(preview.previewText) &&
      /MRN: MRN-A/i.test(preview.previewText) &&
      /Current Provider: Not assigned/i.test(preview.previewText) &&
      /Current Resident: Not assigned/i.test(preview.previewText) &&
      /Signing Provider: Mike Tyson M\.D/i.test(preview.previewText) &&
      /note_signed_by → Mike Tyson M\.D/i.test(preview.previewText) &&
      !new RegExp(actorId, "i").test(preview.previewText),
  );

  const committed = await commitSignEncounterNotesLocal(pool, clinical, {
    ...preview.payload,
    authToken,
  });
  pass(
    "11 confirm executes sign (local)",
    committed.ok &&
      pool.encounters.get(encounterId).is_signed_notes === true &&
      pool.apiCalls().length === 1 &&
      pool.apiCalls()[0].id === encounterId,
  );
  pass(
    "12 is_signed_notes true after success",
    pool.encounters.get(encounterId).is_signed_notes === true &&
      pool.encounters.get(encounterId).visit_status === "Completed" &&
      pool.encounters.get(encounterId).provider_id === actorId,
  );

  const already = await previewSignEncounterNotes(pool, clinical, {
    encounterId: encounterSigned,
    authToken,
  });
  pass(
    "13 already-signed no-op (no API)",
    already.noop === true &&
      /already signed/i.test(already.previewText) &&
      /un-signing/i.test(already.previewText),
  );

  const poolCancel = makePool();
  await previewSignEncounterNotes(poolCancel, clinical, {
    encounterId,
    authToken,
  });
  pass(
    "14 cancel path zero writes before confirm",
    poolCancel.apiCalls().length === 0,
  );

  {
    const poolGw = makePool();
    const prev = await previewSignEncounterNotes(poolGw, clinical, {
      encounterId,
      authToken,
    });
    const proposed = await proposeAction(poolGw, clinical, {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: METHOD_NAME, encounterId },
      previewOverride: {
        ...prev,
        payload: { methodName: METHOD_NAME, ...prev.payload, authToken },
      },
      authToken,
    });
    await rejectAction(
      poolGw,
      clinical,
      proposed.action.id,
      "cancelled_by_user",
    );
    pass(
      "15 cancel via gateway → zero API calls",
      poolGw.apiCalls().length === 0 &&
        poolGw.actions.get(proposed.action.id)?.state === ACTION_STATES.REJECTED,
    );
  }

  let wrongPractice = false;
  try {
    await assertEncounterEligibleForSign(
      makePool(),
      ctx({ practiceId: practiceB }),
      encounterId,
      { authToken },
    );
  } catch (e) {
    wrongPractice = /not found|denied|access/i.test(e.message || "");
  }
  pass("16 wrong practice", wrongPractice);

  let mismatch = false;
  try {
    await assertEncounterEligibleForSign(
      makePool(),
      ctx({ patientId: patientB }),
      encounterId,
      { authToken },
    );
  } catch (e) {
    mismatch = /not found|denied|access/i.test(e.message || "");
  }
  pass("17 patient/encounter mismatch", mismatch);

  let wrongLoc = false;
  try {
    await assertEncounterEligibleForSign(
      makePool(),
      clinical,
      encounterWrongPractice,
      { authToken },
    );
  } catch (e) {
    wrongLoc = e.status === 404 || /not found/i.test(e.message || "");
  }
  pass("18 wrong location/practice encounter", wrongLoc);

  process.env.CHATBOT_WRITE_VIA_BACKEND = "1";
  let missingJwt = false;
  try {
    await assertCanSignEncounterNotes({ authToken: null });
  } catch (e) {
    missingJwt = e.status === 401;
  }
  process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
  pass("19 missing JWT", missingJwt);

  process.env.CHATBOT_TEST_SIGN_PERM = "fo";
  let foBlocked = false;
  try {
    await assertCanSignEncounterNotes({ authToken });
  } catch (e) {
    foBlocked = e.status === 403 && /Front Office/i.test(e.message || "");
  }
  delete process.env.CHATBOT_TEST_SIGN_PERM;
  pass("20 FO-limited user blocked", foBlocked);

  process.env.CHATBOT_TEST_SIGN_PERM = "non_provider";
  let nonProv = false;
  try {
    await assertCanSignEncounterNotes({ authToken });
  } catch (e) {
    nonProv = e.status === 403 && /Provider-family/i.test(e.message || "");
  }
  delete process.env.CHATBOT_TEST_SIGN_PERM;
  pass("21 non-provider-family blocked", nonProv);

  pass(
    "22 provider-family accepted (local)",
    (await assertCanSignEncounterNotes({ authToken })).ok === true,
  );

  let softDeleted = false;
  try {
    await assertEncounterEligibleForSign(
      makePool(),
      clinical,
      encounterDeleted,
      { authToken },
    );
  } catch (e) {
    softDeleted = e.status === 404 || /not found/i.test(e.message || "");
  }
  pass("23 soft-deleted encounter blocked", softDeleted);

  let missingDos = false;
  try {
    applySignBackendArgs({ encounterId, dos: "" });
  } catch (e) {
    missingDos = /date of service|dos/i.test(e.message || "");
  }
  pass("24 missing DOS rejected", missingDos);

  let invalidId = false;
  try {
    await assertEncounterEligibleForSign(makePool(), clinical, null, {
      authToken,
    });
  } catch (e) {
    invalidId = e.status === 400 || /required/i.test(e.message || "");
  }
  pass("25 invalid/missing encounter ID", invalidId);

  const poolStale = makePool();
  const prevStale = await previewSignEncounterNotes(poolStale, clinical, {
    encounterId,
    authToken,
  });
  poolStale.encounters.get(encounterId).provider_id = "99999999-9999-4999-8999-999999999999";
  let stale = false;
  try {
    await commitSignEncounterNotesLocal(poolStale, clinical, {
      ...prevStale.payload,
      authToken,
    });
  } catch (e) {
    stale = e.status === 409 || /stale|changed/i.test(e.message || "");
  }
  pass("26 stale state before confirmation", stale);

  {
    const poolReplay = makePool();
    const prev = await previewSignEncounterNotes(poolReplay, clinical, {
      encounterId,
      authToken,
    });
    await proposeAction(poolReplay, clinical, {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: METHOD_NAME, encounterId },
      previewOverride: {
        ...prev,
        payload: { methodName: METHOD_NAME, ...prev.payload, authToken },
      },
      authToken,
    });
    const pending = await getLatestPreviewForActor(poolReplay, clinical);
    const c1 = await approveAndCommitAction(poolReplay, clinical, {
      actionId: pending.id,
      authToken,
    });
    const c2 = await approveAndCommitAction(poolReplay, clinical, {
      actionId: pending.id,
      authToken,
    });
    pass(
      "27 pending action replay",
      c1.ok && c2.ok && c2.replayed === true && poolReplay.apiCalls().length === 1,
    );
  }

  let backendFail = false;
  try {
    const p = makePool({ backendFail: true });
    const prev = await previewSignEncounterNotes(p, clinical, {
      encounterId,
      authToken,
    });
    await commitSignEncounterNotesLocal(p, clinical, {
      ...prev.payload,
      authToken,
    });
  } catch (e) {
    backendFail = /backend_sign_failed/i.test(e.message || "");
  }
  pass("28 backend failure", backendFail);

  {
    const p = makePool();
    const prev = await previewSignEncounterNotes(p, ctx({ encounterId: encounterNoNote }), {
      encounterId: encounterNoNote,
      authToken,
    });
    pass(
      "29 no clinical note — product allows (API does not require note)",
      prev.ok &&
        !prev.noop &&
        /no clinical note/i.test(prev.previewText),
    );
    const out = await commitSignEncounterNotesLocal(p, ctx({ encounterId: encounterNoNote }), {
      ...prev.payload,
      authToken,
    });
    pass(
      "30 no-note encounter signs successfully",
      out.ok && p.encounters.get(encounterNoNote).is_signed_notes === true,
    );
  }

  {
    const p = makePool();
    const noteBefore = { ...p.notes.get(encounterDraft) };
    const prev = await previewSignEncounterNotes(
      p,
      ctx({ encounterId: encounterDraft }),
      { encounterId: encounterDraft, authToken },
    );
    await commitSignEncounterNotesLocal(p, ctx({ encounterId: encounterDraft }), {
      ...prev.payload,
      authToken,
    });
    const noteAfter = p.notes.get(encounterDraft);
    pass(
      "31 Draft note — encounter signs; note status unchanged",
      p.encounters.get(encounterDraft).is_signed_notes === true &&
        noteAfter.status === noteBefore.status &&
        noteAfter.is_finalize === noteBefore.is_finalize,
    );
  }

  {
    const p = makePool();
    const noteBefore = { ...p.notes.get(encounterFinal) };
    const prev = await previewSignEncounterNotes(
      p,
      ctx({ encounterId: encounterFinal }),
      { encounterId: encounterFinal, authToken },
    );
    await commitSignEncounterNotesLocal(p, ctx({ encounterId: encounterFinal }), {
      ...prev.payload,
      authToken,
    });
    const noteAfter = p.notes.get(encounterFinal);
    pass(
      "32 Final note — encounter-level sign distinct from finalization",
      p.encounters.get(encounterFinal).is_signed_notes === true &&
        noteAfter.status === "Final" &&
        noteAfter.is_finalize === true &&
        noteAfter.status === noteBefore.status,
    );
  }

  {
    // Existing API does not block billed — document + follow product
    const p = makePool();
    const prev = await previewSignEncounterNotes(
      p,
      ctx({ encounterId: encounterBilled }),
      { encounterId: encounterBilled, authToken },
    );
    const out = await commitSignEncounterNotesLocal(
      p,
      ctx({ encounterId: encounterBilled }),
      { ...prev.payload, authToken },
    );
    pass(
      "33 billed encounter — existing API allows (documented)",
      out.ok && p.encounters.get(encounterBilled).is_signed_notes === true,
    );
  }

  {
    const p = makePool();
    p.notes.set(encounterId, {
      noteId: "n1",
      encounterId,
      status: "Draft",
      is_finalize: false,
      summarizedText: "x",
    });
    const before = { ...p.notes.get(encounterId) };
    const prev = await previewSignEncounterNotes(p, clinical, {
      encounterId,
      authToken,
    });
    await commitSignEncounterNotesLocal(p, clinical, {
      ...prev.payload,
      authToken,
    });
    const after = p.notes.get(encounterId);
    pass(
      "34 clinical note status/is_finalize unchanged",
      after.status === before.status &&
        after.is_finalize === before.is_finalize,
    );
  }

  const prepAmbiguous = await prepareMethodCall(METHOD_NAME, {
    prompt: "Sign this encounter.",
    clinicalContext: ctx({ encounterId: null }),
    history: [],
    pool: makePool(),
    payload: {},
  });
  pass(
    "35 ambiguous encounter asks",
    prepAmbiguous.ok === false ||
      prepAmbiguous.needsInput === true ||
      !prepAmbiguous.args?.encounterId,
  );

  // ── Named-patient + today regressions ─────────────────────────────────────
  const namedPrompt = "sign today Wright, Samuel note";
  const namedExtract = extractPatientQueryDeterministic(namedPrompt);
  pass(
    "36 patient name + sign note + today → extract Last, First",
    namedExtract.name === "Wright, Samuel" &&
      detectSignEncounterNotesIntent(namedPrompt)?.matched === true &&
      classifyIntentDeterministic(namedPrompt).intent ===
        INTENTS.WORKFLOW_ACTION &&
      classifyIntentDeterministic(namedPrompt).methodName === METHOD_NAME,
  );

  const todayYmd = clinicTodayYmd();
  const todayEncounterId = "12121212-1212-4121-8121-121212121212";
  const todayEncounters = [
    {
      encounterId: todayEncounterId,
      dateOfService: todayYmd,
      visitStatus: "Seen",
    },
  ];
  const resolvedToday = resolveEncounterTargetForWrite({
    prompt: namedPrompt,
    history: [],
    clinicalContext: ctx({ encounterId: encounterId }),
    encounters: todayEncounters,
  });
  pass(
    "37 named + today prefers today's encounter over sticky context",
    resolvedToday.encounterId === todayEncounterId &&
      resolvedToday.reason === "prompt_date_unique",
  );

  const noDatePrompt = "sign Wright, Samuel note";
  pass(
    "38 patient name + sign note without date → extract + detect",
    extractPatientQueryDeterministic(noDatePrompt).name === "Wright, Samuel" &&
      detectSignEncounterNotesIntent(noDatePrompt)?.matched === true,
  );
  const resolvedNoDate = resolveEncounterTargetForWrite({
    prompt: noDatePrompt,
    history: [],
    clinicalContext: ctx({ encounterId }),
    encounters: todayEncounters,
  });
  pass(
    "39 sign without date uses context encounter (not auto-latest)",
    resolvedNoDate.encounterId === encounterId &&
      resolvedNoDate.reason === "context_encounter",
  );

  const multiToday = resolveEncounterTargetForWrite({
    prompt: namedPrompt,
    history: [],
    clinicalContext: ctx({ encounterId: null }),
    encounters: [
      {
        encounterId: todayEncounterId,
        dateOfService: todayYmd,
        visitStatus: "Seen",
      },
      {
        encounterId: encounterDraft,
        dateOfService: todayYmd,
        visitStatus: "Not Seen",
      },
    ],
  });
  pass(
    "40 multiple matching notes/encounters today → ambiguous",
    multiToday.encounterId == null && multiToday.reason === "ambiguous_date",
  );

  const prepMulti = await prepareMethodCall(METHOD_NAME, {
    clinicalContext: ctx({ encounterId: null }),
    history: [],
    pool: {
      execute: async (sql) => {
        const text = String(sql);
        // assertPatientInPractice
        if (/SELECT 1 AS ok/i.test(text)) {
          return [[{ ok: 1 }]];
        }
        // listPatientEncounters — two same-day visits
        if (/e\.date_of_service/i.test(text) && /e\.patient_id = \?/i.test(text)) {
          return [
            [
              {
                id: todayEncounterId,
                date_of_service: todayYmd,
                visit_status: "Seen",
                visit_type: "IP Visit",
                provider_id: null,
                fin: null,
                mrn: "MRN-A",
                bed_assignment: null,
                is_signed_notes: false,
                created_at: "2026-11-24T10:00:00Z",
                location_name: "Loc A",
                practice_id: practiceA,
                provider_name: null,
              },
              {
                id: encounterDraft,
                date_of_service: todayYmd,
                visit_status: "Not Seen",
                visit_type: "IP Visit",
                provider_id: null,
                fin: null,
                mrn: "MRN-A",
                bed_assignment: null,
                is_signed_notes: false,
                created_at: "2026-11-24T11:00:00Z",
                location_name: "Loc A",
                practice_id: practiceA,
                provider_name: null,
              },
            ],
          ];
        }
        return [[]];
      },
    },
    payload: { hintPrompt: namedPrompt },
  });
  pass(
    "41 multiple matches ask user to select (no auto-sign)",
    prepMulti.needsInput === true &&
      /Multiple encounters match/i.test(prepMulti.message || "") &&
      !prepMulti.payload?.encounterId,
  );

  pass(
    "42 already signed note → noop preview (no write)",
    already.noop === true && /already signed/i.test(already.previewText),
  );

  {
    const searchPool = {
      execute: async () => [[]],
    };
    const missing = await resolveNamedPatientFromPrompt(
      searchPool,
      namedPrompt,
      practiceA,
    );
    pass(
      "43 patient not found",
      missing.status === "not_found" &&
        missing.extracted?.name === "Wright, Samuel",
    );
  }

  {
    const searchPool = {
      execute: async () => [
        [
          {
            patient_id: patientA,
            mrn: "MRN-A",
            first_name: "Samuel",
            last_name: "Wright",
            dob: "1980-01-01",
            gender: "M",
            patient_type: "IP",
          },
          {
            patient_id: patientB,
            mrn: "MRN-B",
            first_name: "Samuel",
            last_name: "Wright",
            dob: "1981-02-02",
            gender: "M",
            patient_type: "IP",
          },
        ],
      ],
    };
    const multiPatients = await resolveNamedPatientFromPrompt(
      searchPool,
      namedPrompt,
      practiceA,
    );
    pass(
      "44 multiple patients named Wright, Samuel → ambiguous (no auto-select)",
      multiPatients.status === "ambiguous" &&
        multiPatients.results.length === 2,
    );
  }

  {
    const searchPool = {
      execute: async () => [
        [
          {
            patient_id: patientA,
            mrn: "MRN-A",
            first_name: "Samuel",
            last_name: "Wright",
            dob: "1980-01-01",
            gender: "M",
            patient_type: "IP",
          },
        ],
      ],
    };
    const unique = await resolveNamedPatientFromPrompt(
      searchPool,
      namedPrompt,
      practiceA,
    );
    pass(
      "45 unique named patient resolves for sign request",
      unique.status === "unique" &&
        unique.patient?.patient_id === patientA,
    );
  }

  process.env.CHATBOT_TEST_SIGN_PERM = "non_provider";
  let unauthorizedPhysician = false;
  try {
    await assertCanSignEncounterNotes({ authToken });
  } catch (e) {
    unauthorizedPhysician =
      e.status === 403 && /Provider-family/i.test(e.message || "");
  }
  delete process.env.CHATBOT_TEST_SIGN_PERM;
  pass("46 unauthorized physician blocked", unauthorizedPhysician);

  pass(
    "47 confirmation phrase required before signing",
    isActionConfirmation("confirm") === true &&
      isActionConfirmation("yes") === true &&
      isActionConfirmation("sign today Wright, Samuel note") === false,
  );

  {
    const poolConfirm = makePool();
    const prev = await previewSignEncounterNotes(poolConfirm, clinical, {
      encounterId,
      authToken,
    });
    await proposeAction(poolConfirm, clinical, {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: METHOD_NAME, encounterId },
      previewOverride: {
        ...prev,
        payload: { methodName: METHOD_NAME, ...prev.payload, authToken },
      },
      authToken,
    });
    pass(
      "48 preview alone does not sign (confirmation required)",
      poolConfirm.apiCalls().length === 0 &&
        poolConfirm.encounters.get(encounterId).is_signed_notes === false,
    );
    const pending = await getLatestPreviewForActor(poolConfirm, clinical);
    const committed = await approveAndCommitAction(poolConfirm, clinical, {
      actionId: pending.id,
      authToken,
    });
    pass(
      "49 confirm then signs via existing action",
      committed.ok === true &&
        poolConfirm.encounters.get(encounterId).is_signed_notes === true,
    );
  }

  pass(
    "50 no patient selected but patient named → not generic encounter-list refuse",
    namedExtract.name === "Wright, Samuel" &&
      classifyIntentDeterministic(namedPrompt).intent ===
        INTENTS.WORKFLOW_ACTION &&
      // Ordinary chart Q&A still uses the select-patient copy; named sign does not.
      NO_PATIENT_MESSAGE.includes("encounter list") &&
      !/encounter list/i.test(
        "Please select a patient first, or include the patient's name",
      ),
  );

  // ── Display-only: patient / provider / resident / signer names ─────────
  const providerAssignedId = "55555555-5555-4555-8555-555555555555";
  const residentAssignedId = "77777777-7777-4777-8777-777777777777";
  const orphanProviderId = "99999999-9999-4999-8999-999999999999";

  {
    const poolAll = makePool({
      sourceOverrides: {
        provider_id: providerAssignedId,
        resident_id: residentAssignedId,
        provider_name: "John Smith MD",
        resident_name: "Ashley Martin",
      },
    });
    const prev = await previewSignEncounterNotes(poolAll, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "51 display: patient + provider + resident all assigned",
      /Patient: Alpha, Ann/i.test(prev.previewText) &&
        /MRN: MRN-A/i.test(prev.previewText) &&
        /Current Provider: John Smith MD/i.test(prev.previewText) &&
        /Current Resident: Ashley Martin/i.test(prev.previewText) &&
        /Signing Provider: Mike Tyson M\.D/i.test(prev.previewText) &&
        !new RegExp(providerAssignedId, "i").test(prev.previewText) &&
        !new RegExp(residentAssignedId, "i").test(prev.previewText),
      prev.previewText?.slice(0, 280),
    );
  }

  {
    const poolNoRes = makePool({
      sourceOverrides: {
        provider_id: providerAssignedId,
        resident_id: null,
        provider_name: "John Smith MD",
        resident_name: null,
      },
    });
    const prev = await previewSignEncounterNotes(poolNoRes, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "52 display: provider assigned, resident null → Not assigned",
      /Current Provider: John Smith MD/i.test(prev.previewText) &&
        /Current Resident: Not assigned/i.test(prev.previewText),
    );
  }

  {
    const poolNone = makePool({
      sourceOverrides: {
        provider_id: null,
        resident_id: null,
        provider_name: null,
        resident_name: null,
      },
    });
    const prev = await previewSignEncounterNotes(poolNone, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "53 display: provider+resident null → Not assigned",
      /Current Provider: Not assigned/i.test(prev.previewText) &&
        /Current Resident: Not assigned/i.test(prev.previewText),
    );
  }

  {
    const poolOrphan = makePool({
      sourceOverrides: {
        provider_id: orphanProviderId,
        resident_id: null,
        provider_name: null,
        resident_name: null,
      },
    });
    const prev = await previewSignEncounterNotes(poolOrphan, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "54 display: unresolved provider id → Name unavailable (no raw UUID)",
      /Current Provider: Name unavailable/i.test(prev.previewText) &&
        !new RegExp(orphanProviderId, "i").test(prev.previewText),
    );
  }

  {
    const poolDiff = makePool({
      sourceOverrides: {
        provider_id: providerAssignedId,
        resident_id: null,
        provider_name: "John Smith MD",
        resident_name: null,
      },
    });
    const prev = await previewSignEncounterNotes(poolDiff, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "55 display: signing provider differs from current provider",
      /Current Provider: John Smith MD/i.test(prev.previewText) &&
        /Signing Provider: Mike Tyson M\.D/i.test(prev.previewText) &&
        /note_signed_by → Mike Tyson M\.D/i.test(prev.previewText) &&
        /provider_id → Mike Tyson M\.D/i.test(prev.previewText) &&
        /seen_by_user_id → Mike Tyson M\.D/i.test(prev.previewText),
      prev.previewText?.slice(0, 320),
    );
  }

  {
    const poolX = makePool();
    // Force patient lookup for patientB against practice A → empty
    const origExecute = poolX.execute.bind(poolX);
    poolX.execute = async (sql, params = []) => {
      const text = String(sql);
      if (text.includes("FROM public.patients")) {
        return [[]];
      }
      return origExecute(sql, params);
    };
    // Still need a valid encounter — use clinical with patientA encounter but empty patient row
    const prev = await previewSignEncounterNotes(poolX, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "56 display: patient record missing → Name unavailable (not blank dash-only line)",
      /Patient: Name unavailable/i.test(prev.previewText) &&
        /MRN:/i.test(prev.previewText),
      prev.previewText?.slice(0, 200),
    );
  }

  {
    const poolCancel = makePool({
      sourceOverrides: {
        provider_id: providerAssignedId,
        provider_name: "John Smith MD",
      },
    });
    const prev = await previewSignEncounterNotes(poolCancel, clinical, {
      encounterId,
      authToken,
    });
    pass(
      "57 cancel preserves no write after named preview",
      prev.ok &&
        !prev.noop &&
        poolCancel.apiCalls().length === 0 &&
        poolCancel.encounters.get(encounterId).is_signed_notes === false,
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\n── Summary ──");
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    failed.forEach((f) =>
      console.log(`FAIL: ${f.name}${f.detail ? ` | ${f.detail}` : ""}`),
    );
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
