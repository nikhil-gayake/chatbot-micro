/**
 * Phase 3.2 / Scenario 11B — Guarded duplicate encounter
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-duplicate-encounter.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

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
const encounterUnassigned = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterSibling = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encounterDeleted = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const encounterWrongPractice = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  METHOD_NAME,
  detectDuplicateEncounterIntent,
  previewDuplicateEncounter,
  commitDuplicateEncounterLocal,
  applyDuplicateBackendArgs,
  assertEncounterEligibleForDuplicate,
  assertCanDuplicateEncounter,
} = require("../services/actions/duplicateEncounterAction");
const {
  clearMethodsForTests,
  getMethod,
  executeMethod,
  prepareMethodCall,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureDuplicateEncounterMethod,
} = require("../services/apiMethods/methods/duplicateEncounterMethod");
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
  return jwt.sign({ id: actorId, roles, email: "doc@test.com" }, process.env.JWT_SECRET);
}

function makePool(seed = {}) {
  const encounters = new Map();
  const base = {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Seen",
    visit_type: "IP Visit",
    provider_id: actorId,
    resident_id: null,
    location_id: locA,
    seen_by_user_id: actorId,
    seen_by_role: "DOCTOR",
    seen_at: "2026-11-19",
    is_not_seen: false,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    is_sidelist: false,
    sidelist_reason: null,
    practice_id: practiceA,
    location_name: "Loc A",
    provider_name: "Ada Doctor",
    provider_credential: "MD",
    mrn: "MRN-A",
    assigned_specialty: "IM",
    ...seed.sourceOverrides,
  };
  encounters.set(encounterId, base);
  encounters.set(encounterUnassigned, {
    ...base,
    id: encounterUnassigned,
    provider_id: null,
    provider_name: null,
    visit_status: "Not Seen",
  });
  encounters.set(encounterSibling, {
    ...base,
    id: encounterSibling,
    provider_id: null,
    provider_name: null,
    assigned_specialty: "IM",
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

  let apiCalls = [];
  const unassignedSibling = seed.unassignedSibling || null;
  const actions = new Map();

  return {
    encounters,
    actions,
    apiCalls: () => apiCalls,
    __findUnassignedDuplicate({ excludeEncounterId }) {
      if (!unassignedSibling) return null;
      if (String(unassignedSibling.id) === String(excludeEncounterId)) {
        return null;
      }
      return unassignedSibling;
    },
    async __onDuplicateEncounter({ ids }) {
      apiCalls.push({ ids: [...ids] });
      if (seed.backendStatus === 400) {
        return {
          error: true,
          status: 400,
          message: "Please select one Encounter to duplicate.",
        };
      }
      if (seed.backendStatus === 404) {
        return { error: true, status: 404, message: "Encounter not found." };
      }
      if (seed.backendFail) {
        throw new Error("backend_duplicate_failed");
      }
      const newId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      const src = encounters.get(ids[0]);
      encounters.set(newId, {
        ...src,
        id: newId,
        provider_id: null,
        visit_status: "Not Seen",
        seen_by_user_id: null,
        is_sidelist: false,
        is_signed_notes: false,
      });
      return { newEncounterIds: [newId] };
    },
    async execute(sql, params = []) {
      const q = String(sql).replace(/\s+/g, " ").toLowerCase();
      const text = String(sql);

      if (text.includes("FROM public.patients") || q.includes("from public.patients")) {
        if (String(params[0]) === patientA && String(params[1]) === practiceA) {
          return [[{ id: patientA, patient_name: "Ann Alpha", mrn: "MRN-A" }]];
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
          row.is_delete ||
          String(row.patient_id) !== String(params[1]) ||
          String(row.practice_id) !== String(params[2])
        ) {
          return [[]];
        }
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
        const nullPatientSql = /patient_id IS NULL/i.test(text);
        const wantPatient = nullPatientSql
          ? null
          : params[2] == null
            ? null
            : String(params[2]);
        const state = params[params.length - 1];
        const list = [...actions.values()]
          .filter((a) => {
            if (a.actor_id !== params[0] || a.practice_id !== params[1]) {
              return false;
            }
            if (a.state !== state) return false;
            if (new Date(a.expires_at).getTime() <= Date.now()) return false;
            const aPatient =
              a.patient_id == null || a.patient_id === ""
                ? null
                : String(a.patient_id);
            return aPatient === wantPatient;
          })
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return [list[0] ? [list[0]] : []];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        let targetId = params.find((p) => typeof p === "string" && actions.has(p));
        const row = targetId ? actions.get(targetId) : null;
        if (!row) return [{ affectedRows: 0 }];
        if (text.includes("approved_at")) {
          row.state = params[0];
          row.approved_at = new Date().toISOString();
          row.updated_at = new Date().toISOString();
        } else if (text.includes("result")) {
          row.state = params[0];
          row.result =
            typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
          row.committed_at = new Date().toISOString();
          row.updated_at = new Date().toISOString();
        } else if (text.includes("error_message")) {
          row.state = params[0];
          row.error_message = params[1];
          row.updated_at = new Date().toISOString();
        } else {
          row.state = params[0];
          row.updated_at = new Date().toISOString();
        }
        return [{ affectedRows: 1 }];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();
  ensureDuplicateEncounterMethod();

  pass(
    "1 detect duplicate this encounter",
    detectDuplicateEncounterIntent("Duplicate this encounter.") != null,
  );
  pass(
    "2 detect create a copy",
    detectDuplicateEncounterIntent("Create a copy of this encounter.") != null,
  );
  pass(
    "3 detect show what will be copied",
    detectDuplicateEncounterIntent(
      "Show me what will be copied before duplicating.",
    )?.previewOnly === true,
  );
  pass(
    "4 classify → WORKFLOW duplicate_encounter",
    classifyIntentDeterministic("Duplicate this encounter.").methodName ===
      METHOD_NAME &&
      classifyIntentDeterministic("Duplicate this encounter.").intent ===
        INTENTS.WORKFLOW_ACTION,
  );
  pass("5 method registered", Boolean(getMethod(METHOD_NAME)));

  const clinical = ctx();
  const pool = makePool();
  const authToken = token();

  const preview = await previewDuplicateEncounter(pool, clinical, {
    encounterId,
    authToken,
  });
  pass(
    "6 duplicate preview",
    preview.ok &&
      /DUPLICATE this encounter/i.test(preview.previewText) &&
      /NOT be copied/i.test(preview.previewText) &&
      /Clinical notes/i.test(preview.previewText) &&
      /NOT a full clinical chart clone/i.test(preview.previewText) &&
      preview.payload.sourceFingerprint &&
      preview.payload.ids?.[0] === encounterId,
  );

  const committed = await commitDuplicateEncounterLocal(pool, clinical, {
    ...preview.payload,
    authToken,
  });
  pass(
    "7 confirmation and successful API response",
    committed.ok &&
      committed.newEncounterId &&
      pool.apiCalls().length === 1 &&
      pool.apiCalls()[0].ids[0] === encounterId &&
      /NOT copied/i.test(committed.message) &&
      committed.refresh?.type === "encounter_duplicated",
  );

  const poolCancel = makePool();
  await previewDuplicateEncounter(poolCancel, clinical, {
    encounterId,
    authToken,
  });
  pass(
    "8 cancellation with zero writes",
    poolCancel.apiCalls().length === 0,
  );

  let missingPatient = false;
  try {
    await previewDuplicateEncounter(
      makePool(),
      ctx({ patientId: null }),
      { encounterId, authToken },
    );
  } catch (e) {
    missingPatient = e.status === 403 || /denied|access/i.test(e.message || "");
  }
  pass("9 missing patient context", missingPatient);

  const ambiguousPrep = await prepareMethodCall(METHOD_NAME, {
    prompt: "Duplicate this encounter.",
    clinicalContext: ctx({ encounterId: null }),
    history: [],
    pool: makePool(),
    payload: {},
  });
  pass(
    "10 ambiguous encounter asks",
    ambiguousPrep.ok === false ||
      ambiguousPrep.needsInput === true ||
      !ambiguousPrep.args?.encounterId,
  );

  let wrongPractice = false;
  try {
    await assertEncounterEligibleForDuplicate(
      makePool(),
      ctx({ practiceId: practiceB }),
      encounterId,
      { authToken },
    );
  } catch (e) {
    wrongPractice = /not found|denied|access/i.test(e.message || "");
  }
  pass("11 wrong practice", wrongPractice);

  // Wrong location → encounter not in practice/patient scope (404)
  let wrongLocation = false;
  try {
    await assertEncounterEligibleForDuplicate(
      makePool(),
      clinical,
      encounterWrongPractice,
      { authToken },
    );
  } catch (e) {
    wrongLocation = e.status === 404 || /not found/i.test(e.message || "");
  }
  pass("12 wrong location/practice encounter", wrongLocation);

  let missingJwt = false;
  try {
    await assertCanDuplicateEncounter({ authToken: null });
  } catch (e) {
    // local mode skips JWT — force deny path via env in test
    missingJwt = true;
  }
  // In local mode assertCanDuplicate allows; verify HTTP mode would need token via commit path
  process.env.CHATBOT_WRITE_VIA_BACKEND = "1";
  try {
    await assertCanDuplicateEncounter({ authToken: null });
  } catch (e) {
    missingJwt = e.status === 401;
  }
  process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
  pass("13 missing JWT", missingJwt);

  process.env.CHATBOT_TEST_DUPLICATE_PERM = "deny";
  let missingPerm = false;
  try {
    await assertCanDuplicateEncounter({ authToken });
  } catch (e) {
    missingPerm = e.status === 403;
  }
  delete process.env.CHATBOT_TEST_DUPLICATE_PERM;
  pass("14 missing permission (FO-limited)", missingPerm);

  let softDeleted = false;
  try {
    await assertEncounterEligibleForDuplicate(
      makePool(),
      clinical,
      encounterDeleted,
      { authToken },
    );
  } catch (e) {
    softDeleted = e.status === 404 || /not found/i.test(e.message || "");
  }
  pass("15 soft-deleted source", softDeleted);

  let unassignedSelf = false;
  try {
    await assertEncounterEligibleForDuplicate(
      makePool(),
      clinical,
      encounterUnassigned,
      { authToken },
    );
  } catch (e) {
    unassignedSelf =
      e.status === 400 && /no physician assigned|unassigned/i.test(e.message || "");
  }
  pass("16 unassigned source self-match restriction", unassignedSelf);

  let existingUnassigned = false;
  try {
    await assertEncounterEligibleForDuplicate(
      makePool({
        unassignedSibling: {
          id: encounterSibling,
          assigned_specialty: "IM",
        },
      }),
      clinical,
      encounterId,
      { authToken },
    );
  } catch (e) {
    existingUnassigned =
      e.status === 400 && /no provider assigned/i.test(e.message || "");
  }
  pass("17 existing unassigned duplicate", existingUnassigned);

  let multiIds = false;
  try {
    applyDuplicateBackendArgs({
      encounterId,
      ids: [encounterId, encounterUnassigned],
    });
  } catch (e) {
    multiIds = /one Encounter/i.test(e.message || "");
  }
  pass("18 multiple source IDs rejected", multiIds);

  let backend400 = false;
  try {
    const p = makePool({ backendStatus: 400 });
    const prev = await previewDuplicateEncounter(p, clinical, {
      encounterId,
      authToken,
    });
    await commitDuplicateEncounterLocal(p, clinical, {
      ...prev.payload,
      authToken,
    });
  } catch (e) {
    backend400 = e.status === 400;
  }
  pass("19 backend 400 response", backend400);

  let backend404 = false;
  try {
    const p = makePool({ backendStatus: 404 });
    const prev = await previewDuplicateEncounter(p, clinical, {
      encounterId,
      authToken,
    });
    await commitDuplicateEncounterLocal(p, clinical, {
      ...prev.payload,
      authToken,
    });
  } catch (e) {
    backend404 = e.status === 404;
  }
  pass("20 backend 404 response", backend404);

  let backendFail = false;
  try {
    const p = makePool({ backendFail: true });
    const prev = await previewDuplicateEncounter(p, clinical, {
      encounterId,
      authToken,
    });
    await commitDuplicateEncounterLocal(p, clinical, {
      ...prev.payload,
      authToken,
    });
  } catch (e) {
    backendFail = /backend_duplicate_failed/i.test(e.message || "");
  }
  pass("21 backend failure", backendFail);

  // Stale fingerprint
  const poolStale = makePool();
  const prevStale = await previewDuplicateEncounter(poolStale, clinical, {
    encounterId,
    authToken,
  });
  poolStale.encounters.get(encounterId).provider_id = "99999999-9999-4999-8999-999999999999";
  let stale = false;
  try {
    await commitDuplicateEncounterLocal(poolStale, clinical, {
      ...prevStale.payload,
      authToken,
    });
  } catch (e) {
    stale = e.status === 409 || /stale/i.test(e.message || "");
  }
  pass("22 stale source / fingerprint", stale);

  // Patient/encounter mismatch
  let mismatch = false;
  try {
    await assertEncounterEligibleForDuplicate(
      makePool(),
      ctx({ patientId: patientB }),
      encounterId,
      { authToken },
    );
  } catch (e) {
    mismatch = /not found|denied|access/i.test(e.message || "");
  }
  pass("23 patient/encounter mismatch", mismatch);

  pass(
    "24 no note/coding claimed as copied",
    /will NOT be copied/i.test(preview.previewText) &&
      /NOT a full clinical chart clone/i.test(preview.previewText) &&
      /were NOT copied/i.test(committed.message) &&
      !/\bnotes were copied\b/i.test(committed.message),
  );

  // executeMethod path
  const poolExec = makePool();
  const prevExec = await previewDuplicateEncounter(poolExec, clinical, {
    encounterId,
    authToken,
  });
  const exec = await executeMethod(METHOD_NAME, {
    payload: { ...prevExec.payload, authToken },
    clinicalContext: clinical,
    pool: poolExec,
    authToken,
  });
  pass(
    "25 executeMethod local duplicate",
    Boolean(exec?.ok) && poolExec.apiCalls().length === 1,
  );

  // Confirmation replay via Action Gateway
  {
    const poolGw = makePool();
    const prevGw = await previewDuplicateEncounter(poolGw, clinical, {
      encounterId,
      authToken,
    });
    const proposed = await proposeAction(poolGw, clinical, {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: METHOD_NAME, encounterId },
      previewOverride: {
        ...prevGw,
        payload: { methodName: METHOD_NAME, ...prevGw.payload, authToken },
      },
      authToken,
    });
    const pending = await getLatestPreviewForActor(poolGw, clinical);
    const c1 = await approveAndCommitAction(poolGw, clinical, {
      actionId: pending.id,
      authToken,
    });
    const c2 = await approveAndCommitAction(poolGw, clinical, {
      actionId: pending.id,
      authToken,
    });
    pass(
      "26 confirmation replay",
      proposed.ok &&
        c1.ok &&
        c2.ok &&
        c2.replayed === true &&
        poolGw.apiCalls().length === 1,
      `calls=${poolGw.apiCalls().length} replayed=${c2.replayed}`,
    );
  }

  // Expired confirmation
  {
    const poolExp = makePool();
    const prevExp = await previewDuplicateEncounter(poolExp, clinical, {
      encounterId,
      authToken,
    });
    const proposed = await proposeAction(poolExp, clinical, {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: METHOD_NAME, encounterId },
      previewOverride: {
        ...prevExp,
        payload: { methodName: METHOD_NAME, ...prevExp.payload, authToken },
      },
      authToken,
    });
    const actionRow = poolExp.actions.get(proposed.action.id);
    actionRow.expires_at = new Date(Date.now() - 1000).toISOString();
    let expired = false;
    try {
      await approveAndCommitAction(poolExp, clinical, {
        actionId: proposed.action.id,
        authToken,
      });
    } catch (e) {
      expired =
        e.status === 409 && /expired/i.test(e.message || "");
    }
    pass(
      "27 expired confirmation",
      expired && poolExp.apiCalls().length === 0,
    );
  }

  // Cancel via rejectAction → zero API writes
  {
    const poolRej = makePool();
    const prevRej = await previewDuplicateEncounter(poolRej, clinical, {
      encounterId,
      authToken,
    });
    const proposed = await proposeAction(poolRej, clinical, {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: METHOD_NAME, encounterId },
      previewOverride: {
        ...prevRej,
        payload: { methodName: METHOD_NAME, ...prevRej.payload, authToken },
      },
      authToken,
    });
    await rejectAction(poolRej, clinical, proposed.action.id, "cancelled_by_user");
    pass(
      "28 reject leaves zero API writes",
      poolRej.apiCalls().length === 0 &&
        poolRej.actions.get(proposed.action.id)?.state === ACTION_STATES.REJECTED,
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
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
