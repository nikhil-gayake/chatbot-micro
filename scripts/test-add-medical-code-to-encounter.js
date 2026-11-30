/**
 * Scenario 4.1 — Add medical code to encounter (confirmed merge save-draft)
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-add-medical-code-to-encounter.js
 *
 * All tests are mocked (CHATBOT_WRITE_VIA_BACKEND=0). No live DB/API.
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
delete process.env.CHATBOT_TEST_CODING_PERM;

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
const actorId = "44444444-4444-4444-8444-444444444444";
const locA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const encounterWrongPractice = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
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
  CODE_TYPE,
  detectAddMedicalCodeIntent,
  detectAmbiguousAddMedicalCode,
  permissionsAllowCodingSave,
  assertCanSaveCodingDraft,
  validateCodeInCatalog,
  previewAddMedicalCodeToEncounter,
  commitAddMedicalCodeLocal,
  codingStateFingerprint,
  buildMergedSaveDraftPayload,
  CODING_PERM_MODULE,
  CODING_PERM_KEY,
} = require("../services/actions/addMedicalCodeToEncounterAction");
const {
  detectMedicalCodesIntent,
  isMedicalCodingMutationIntent,
} = require("../services/actions/encounterMedicalCodesAction");
const {
  detectBulkMedicalCodesIntent,
} = require("../services/actions/bulkMedicalCodesAction");
const {
  clearMethodsForTests,
  getMethod,
  executeMethod,
  prepareMethodCall,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureAddMedicalCodeToEncounterMethod,
} = require("../services/apiMethods/methods/addMedicalCodeToEncounterMethod");
const {
  ensureGetEncounterMedicalCodesMethod,
} = require("../services/apiMethods/methods/encounterMedicalCodesMethod");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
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
  return jwt.sign(
    { id: actorId, roles, email: "doc@test.com" },
    process.env.JWT_SECRET,
  );
}

function baseCodingSession(overrides = {}) {
  return {
    session: {
      encounter_id: encounterId,
      status: "Draft",
      sent_for_billing: false,
      remarks: "keep-me",
      is_resident_teaching: false,
      is_shared_visit: true,
    },
    icdCodes: [
      {
        id: "i1",
        icd10_code: "I10",
        short_description: "Essential hypertension",
        long_description: "Essential (primary) hypertension",
        is_primary: true,
        sort_order: 0,
        source: "manual",
      },
      {
        id: "i2",
        icd10_code: "E11.9",
        short_description: "Type 2 DM",
        long_description: "Type 2 diabetes mellitus without complications",
        is_primary: false,
        sort_order: 1,
        source: "manual",
      },
    ],
    cptCodes: [
      {
        id: "c1",
        cpt_code: "99232",
        short_description: "Subsequent hospital",
        long_description: "Subsequent hospital care",
        modifier: "25",
        billing_group: "E/M",
        do_not_bill: false,
        mark_no_show: false,
        source: "manual",
        quantity: 2,
      },
    ],
    flags: {
      doNotBill: false,
      markNoShow: false,
      sharedVisit: true,
      residentTeaching: false,
    },
    ...overrides,
  };
}

function makePool(seed = {}) {
  const encounters = new Map();
  const actions = new Map();
  const codingById = new Map();
  const servicesById = new Map();

  const baseEnc = {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Seen",
    visit_type: "IP Visit",
    provider_id: null,
    location_id: locA,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceA,
    location_name: "Loc A",
    mrn: "MRN-A",
  };
  encounters.set(encounterId, { ...baseEnc });
  encounters.set(encounterWrongPractice, {
    ...baseEnc,
    id: encounterWrongPractice,
    practice_id: practiceB,
  });
  encounters.set(encounterBilled, {
    ...baseEnc,
    id: encounterBilled,
  });

  codingById.set(encounterId, baseCodingSession());
  codingById.set(
    encounterBilled,
    baseCodingSession({
      session: {
        encounter_id: encounterBilled,
        status: "Sent",
        sent_for_billing: true,
        remarks: null,
      },
    }),
  );
  servicesById.set(encounterId, [
    { id: "svc-1", cpt_code: "99232" },
  ]);
  servicesById.set(encounterBilled, []);

  let saveCalls = [];
  let getCalls = [];

  return {
    encounters,
    codingById,
    servicesById,
    actions,
    saveCalls: () => saveCalls,
    getCalls: () => getCalls,
    async __onSaveCodingDraft({ encounterId: eid, body }) {
      saveCalls.push({ encounterId: eid, body });
      if (seed.backendFail) {
        return { error: true, status: 500, message: "save failed" };
      }
      if (seed.backendStatus) {
        return {
          error: true,
          status: seed.backendStatus,
          message: seed.backendMessage || "save failed",
        };
      }
      const session = codingById.get(eid)?.session;
      if (session?.sent_for_billing) {
        return {
          error: true,
          status: 400,
          message: "Session already sent for billing",
        };
      }
      // Simulate replace semantics in stub store
      codingById.set(eid, {
        session: {
          ...(codingById.get(eid)?.session || {}),
          status: "Partial",
          remarks: body.remarks,
        },
        icdCodes: (body.icdCodes || []).map((r, i) => ({
          icd10_code: r.code,
          short_description: r.short_desc,
          long_description: r.long_desc,
          is_primary: r.primary,
          sort_order: i,
          source: r.source,
        })),
        cptCodes: (body.cptCodes || []).map((r) => ({
          cpt_code: r.code,
          short_description: r.short_desc,
          long_description: r.long_desc,
          modifier: r.modifier,
          billing_group: r.map,
          quantity: r.quantity,
          do_not_bill: body.doNotBill,
          mark_no_show: body.markNoShow,
          source: r.source,
        })),
        flags: {
          doNotBill: body.doNotBill,
          markNoShow: body.markNoShow,
          sharedVisit: body.isSharedVisit,
          residentTeaching: body.isResidentTeaching,
        },
      });
      servicesById.set(
        eid,
        (body.services || []).map((s) => ({
          id: s.id,
          cpt_code: s.cpt_code,
        })),
      );
      return { ok: true };
    },
    async execute(sql, params = []) {
      const text = String(sql);

      if (text.includes("FROM public.patients")) {
        if (String(params[0]) === patientA && String(params[1]) === practiceA) {
          return [[{ id: patientA, patient_name: "Ann Alpha", mrn: "MRN-A" }]];
        }
        return [[]];
      }

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("e.patient_id = ?")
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

      if (text.includes("FROM public.encounter_service_mapping")) {
        const eid = String(params[0]);
        getCalls.push({ type: "services", encounterId: eid });
        return [servicesById.get(eid) || []];
      }

      if (
        text.includes("FROM chatbot_action_requests") &&
        text.includes("idempotency_key")
      ) {
        const hit = [...actions.values()].find(
          (a) =>
            String(a.actor_id) === String(params[0]) &&
            String(a.idempotency_key) === String(params[1]),
        );
        return [hit ? [hit] : []];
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
        actions.set(String(row.id), row);
        return [{ affectedRows: 1, rows: [row] }];
      }

      if (
        text.includes("FROM chatbot_action_requests") &&
        text.includes("WHERE id = ?")
      ) {
        const row = actions.get(String(params[0]));
        if (row && String(row.actor_id) === String(params[1])) return [[row]];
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
            if (
              String(a.actor_id) !== String(params[0]) ||
              String(a.practice_id) !== String(params[1])
            ) {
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
        let targetId = params.find((p) => typeof p === "string" && actions.has(String(p)));
        const row = targetId ? actions.get(String(targetId)) : null;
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

      // ALTER / ensure nullable patient — ignore
      if (/alter table chatbot_action_requests/i.test(text)) {
        return [{ affectedRows: 0 }];
      }

      return [[]];
    },
  };
}

async function run() {
  console.log("\n=== Scenario 4.1 — add_medical_code_to_encounter ===\n");

  // Catalog stub — exact match only
  global.__CHATBOT_TEST_AMA_LOOKUP__ = async ({ codeType, code }) => {
    const catalog = {
      ICD: {
        "J18.9": {
          shortDescription: "Pneumonia, unspecified organism",
          longDescription: "Pneumonia, unspecified organism",
        },
        I10: {
          shortDescription: "Essential hypertension",
          longDescription: "Essential (primary) hypertension",
        },
        "E11.9": {
          shortDescription: "Type 2 DM",
          longDescription: "Type 2 diabetes mellitus without complications",
        },
      },
      CPT: {
        99223: {
          shortDescription: "Initial hospital care",
          longDescription: "Initial hospital care, high complexity",
        },
        99232: {
          shortDescription: "Subsequent hospital",
          longDescription: "Subsequent hospital care",
        },
      },
    };
    const hit = catalog[codeType]?.[code];
    if (!hit) {
      return {
        ok: false,
        status: 400,
        message: `Code ${code} was not found as an exact match in the AMA catalog.`,
      };
    }
    return { ok: true, ...hit };
  };

  global.__CHATBOT_TEST_CODING_SESSION__ = ({ encounterId: eid }) => {
    const pool = global.__TEST_POOL__;
    return (
      pool?.codingById?.get(eid) || {
        session: null,
        icdCodes: [],
        cptCodes: [],
        flags: {},
      }
    );
  };

  global.__CHATBOT_TEST_CODING_SERVICES__ = ({ encounterId: eid }) => {
    const pool = global.__TEST_POOL__;
    return pool?.servicesById?.get(eid) || [];
  };

  // ── Intent / validation ──────────────────────────────────────────
  pass(
    "1 detect ICD exact",
    detectAddMedicalCodeIntent("Add ICD-10 code J18.9 to this encounter")
      ?.matched === true &&
      detectAddMedicalCodeIntent("Add ICD-10 code J18.9 to this encounter")
        .code === "J18.9",
  );
  pass(
    "2 detect CPT exact",
    detectAddMedicalCodeIntent("Add CPT code 99223 to this encounter")
      ?.code === "99223" &&
      detectAddMedicalCodeIntent("Add CPT code 99223 to this encounter")
        .codeType === CODE_TYPE.CPT,
  );
  pass(
    "3 secondary ICD flag",
    detectAddMedicalCodeIntent(
      "Add ICD code E11.9 as a secondary diagnosis",
    )?.asSecondary === true,
  );
  pass(
    "4 unsupported / missing type asks exact",
    detectAddMedicalCodeIntent("Add medical code XYZ")?.askExactCode === true,
  );
  pass(
    "5 diagnosis-only asks exact (no invent)",
    detectAmbiguousAddMedicalCode("add pneumonia code")?.ambiguous === true,
  );
  pass(
    "6 remove not matched by add detector",
    detectAddMedicalCodeIntent("Remove ICD code J18.9") == null,
  );
  pass(
    "7 show codes stays Scenario 5",
    detectMedicalCodesIntent("Show me the ICD codes") != null &&
      detectAddMedicalCodeIntent("Show me the ICD codes") == null,
  );
  pass(
    "8 mutation intent still true for add",
    isMedicalCodingMutationIntent("Add ICD-10 J18.9") === true,
  );

  const catalogOk = await validateCodeInCatalog({
    codeType: "ICD",
    code: "J18.9",
  });
  pass("9 AMA exact ICD ok", catalogOk.code === "J18.9");

  let catalogBad = false;
  try {
    await validateCodeInCatalog({ codeType: "ICD", code: "ZZ99.9" });
  } catch (e) {
    catalogBad = /not found|exact match/i.test(e.message || "");
  }
  pass("10 AMA invalid rejected", catalogBad);

  pass(
    "11 permissionsAllowCodingSave notes_editor.medical_coding",
    permissionsAllowCodingSave({
      [CODING_PERM_MODULE]: { [CODING_PERM_KEY]: true },
    }) === true,
  );
  pass(
    "12 permissionsAllowCodingSave deny empty",
    permissionsAllowCodingSave({ notes_editor: { medical_coding: false } }) ===
      false,
  );

  // ── Deterministic routing ────────────────────────────────────────
  const routed = classifyIntentDeterministic(
    "Add ICD-10 code J18.9 to this encounter",
  );
  pass(
    "13 classify → add_medical_code_to_encounter",
    routed?.intent === INTENTS.WORKFLOW_ACTION &&
      routed?.methodName === METHOD_NAME,
  );
  const clarify = classifyIntentDeterministic("add pneumonia code");
  pass(
    "14 classify diagnosis-only → clarification",
    clarify?.intent === INTENTS.CLARIFICATION,
  );
  const showRoute = classifyIntentDeterministic(
    "Show medical codes for this encounter",
  );
  pass(
    "15 Scenario 5 read not hijacked",
    showRoute?.methodName !== METHOD_NAME,
  );

  clearMethodsForTests();
  ensureApiMethodsRegistered();
  pass(
    "16 method registered writeCapable",
    getMethod(METHOD_NAME)?.writeCapable === true &&
      getMethod(METHOD_NAME)?.requiresConfirm === true,
  );
  ensureGetEncounterMedicalCodesMethod();
  pass(
    "17 Scenario 5 method still read-only",
    getMethod("get_encounter_medical_codes")?.writeCapable === false,
  );

  // ── Preview / merge preservation ─────────────────────────────────
  const pool = makePool();
  global.__TEST_POOL__ = pool;
  const auth = token(["PROVIDER"]);

  const preview = await previewAddMedicalCodeToEncounter(pool, ctx(), {
    encounterId,
    codeType: "ICD",
    code: "J18.9",
    authToken: auth,
  });
  pass(
    "18 preview ok no noop",
    preview.ok === true && preview.noop !== true,
  );
  pass(
    "19 preview text before/after",
    /BEFORE — ICD/i.test(preview.previewText) &&
      /AFTER — ICD/i.test(preview.previewText) &&
      /J18\.9/.test(preview.previewText),
  );
  pass(
    "20 preview performs no save",
    pool.saveCalls().length === 0,
  );

  const merged = buildMergedSaveDraftPayload({
    coding: pool.codingById.get(encounterId),
    services: pool.servicesById.get(encounterId),
    catalogHit: {
      codeType: "ICD",
      code: "J18.9",
      shortDescription: "Pneumonia, unspecified organism",
      longDescription: "Pneumonia, unspecified organism",
    },
  });
  pass(
    "21 merge preserves sibling ICDs",
    merged.icdCodes.length === 3 &&
      merged.icdCodes[0].code === "I10" &&
      merged.icdCodes[1].code === "E11.9" &&
      merged.icdCodes[2].code === "J18.9",
  );
  pass(
    "22 merge preserves primary",
    merged.icdCodes[0].primary === true &&
      merged.icdCodes[2].primary === false,
  );
  pass(
    "23 merge preserves CPT modifier/qty",
    merged.cptCodes.length === 1 &&
      merged.cptCodes[0].code === "99232" &&
      merged.cptCodes[0].modifier === "25" &&
      merged.cptCodes[0].quantity === 2,
  );
  pass(
    "24 merge preserves flags + remarks + services",
    merged.isSharedVisit === true &&
      merged.doNotBill === false &&
      merged.remarks === "keep-me" &&
      merged.services.length === 1 &&
      merged.services[0].cpt_code === "99232" &&
      merged.skip_log === true,
  );

  const cptMerged = buildMergedSaveDraftPayload({
    coding: pool.codingById.get(encounterId),
    services: pool.servicesById.get(encounterId),
    catalogHit: {
      codeType: "CPT",
      code: "99223",
      shortDescription: "Initial hospital care",
      longDescription: "Initial hospital care, high complexity",
    },
  });
  pass(
    "25 CPT append preserves siblings",
    cptMerged.cptCodes.length === 2 &&
      cptMerged.cptCodes[0].modifier === "25" &&
      cptMerged.cptCodes[1].code === "99223" &&
      cptMerged.cptCodes[1].quantity === 1 &&
      cptMerged.icdCodes.length === 2,
  );

  // Duplicate preview noop
  const dupPreview = await previewAddMedicalCodeToEncounter(pool, ctx(), {
    encounterId,
    codeType: "ICD",
    code: "I10",
    authToken: auth,
  });
  pass(
    "26 duplicate ICD preview noop",
    dupPreview.noop === true &&
      /already present/i.test(dupPreview.previewText),
  );

  // Billed reject
  let billedRejected = false;
  try {
    await previewAddMedicalCodeToEncounter(pool, ctx(), {
      encounterId: encounterBilled,
      codeType: "ICD",
      code: "J18.9",
      authToken: auth,
    });
  } catch (e) {
    billedRejected = /sent for billing/i.test(e.message || "");
  }
  pass("27 billed encounter rejected", billedRejected);

  // Unauthorized encounter
  let unauth = false;
  try {
    await previewAddMedicalCodeToEncounter(pool, ctx(), {
      encounterId: encounterWrongPractice,
      codeType: "ICD",
      code: "J18.9",
      authToken: auth,
    });
  } catch (e) {
    unauth = e.status === 403 || e.status === 404 || /denied|not found|access/i.test(e.message || "");
  }
  pass("28 unauthorized encounter rejected", unauth);

  // Missing patient context
  let missingCtx = false;
  try {
    await previewAddMedicalCodeToEncounter(
      pool,
      ctx({ patientId: null }),
      {
        encounterId,
        codeType: "ICD",
        code: "J18.9",
        authToken: auth,
      },
    );
  } catch (e) {
    missingCtx = e.status === 403 || /denied|access/i.test(e.message || "");
  }
  pass("29 missing patient context rejected", missingCtx);

  // Permission deny
  process.env.CHATBOT_TEST_CODING_PERM = "deny";
  let permDenied = false;
  try {
    await assertCanSaveCodingDraft({ authToken: auth });
  } catch (e) {
    permDenied = e.status === 403;
  }
  delete process.env.CHATBOT_TEST_CODING_PERM;
  pass("30 coding permission denied", permDenied);

  // Empty list first ICD becomes primary
  const emptyMerge = buildMergedSaveDraftPayload({
    coding: {
      session: { sent_for_billing: false, remarks: null },
      icdCodes: [],
      cptCodes: [],
      flags: {},
    },
    services: [],
    catalogHit: {
      codeType: "ICD",
      code: "J18.9",
      shortDescription: "Pneumonia",
      longDescription: "Pneumonia",
    },
  });
  pass(
    "31 first ICD on empty list is primary",
    emptyMerge.icdCodes[0].primary === true,
  );

  // ── Action Gateway confirm / cancel / stale / replay ─────────────
  clearMethodsForTests();
  ensureAddMedicalCodeToEncounterMethod();

  const clinical = ctx();
  const preview2 = await previewAddMedicalCodeToEncounter(pool, clinical, {
    encounterId,
    codeType: "ICD",
    code: "J18.9",
    authToken: auth,
  });
  const proposed = await proposeAction(pool, clinical, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, ...preview2.payload },
    previewOverride: {
      ...preview2,
      payload: { methodName: METHOD_NAME, ...preview2.payload },
    },
    authToken: auth,
    idempotencyKey: `add-code-${Date.now()}-1`,
  });
  pass(
    "32 propose stores preview",
    proposed?.action?.id && proposed.action.state === ACTION_STATES.PREVIEW,
  );

  await rejectAction(
    pool,
    clinical,
    proposed.action.id,
    "cancelled_by_user",
  );
  pass(
    "33 cancel no write",
    pool.saveCalls().length === 0 &&
      pool.actions.get(proposed.action.id)?.state === ACTION_STATES.REJECTED,
  );

  const preview3 = await previewAddMedicalCodeToEncounter(pool, clinical, {
    encounterId,
    codeType: "ICD",
    code: "J18.9",
    authToken: auth,
  });
  const proposed2 = await proposeAction(pool, clinical, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, ...preview3.payload },
    previewOverride: {
      ...preview3,
      payload: { methodName: METHOD_NAME, ...preview3.payload },
    },
    authToken: auth,
    idempotencyKey: `add-code-${Date.now()}-2`,
  });

  const committed = await approveAndCommitAction(pool, clinical, {
    actionId: proposed2.action.id,
    authToken: auth,
  });
  const saveBody = pool.saveCalls()[0]?.body;
  pass(
    "34 confirm writes once with skip_log true",
    pool.saveCalls().length === 1 &&
      saveBody?.skip_log === true &&
      saveBody.icdCodes.some((c) => c.code === "J18.9") &&
      saveBody.icdCodes.some((c) => c.code === "I10" && c.primary === true) &&
      saveBody.cptCodes[0]?.modifier === "25" &&
      saveBody.services?.[0]?.cpt_code === "99232",
  );
  const commitMsg =
    committed?.message ||
    committed?.outcome?.message ||
    committed?.result?.message ||
    "";
  const refreshType =
    committed?.outcome?.refresh?.type ||
    committed?.refresh?.type ||
    committed?.result?.refresh?.type;
  pass(
    "35 commit message / refresh",
    committed?.ok !== false &&
      (/saved|added|draft/i.test(commitMsg) ||
        refreshType === "encounter_medical_code_added"),
  );

  // Replay confirm — idempotent, no second insert of same code
  const savesBeforeReplay = pool.saveCalls().length;
  const replay = await approveAndCommitAction(pool, clinical, {
    actionId: proposed2.action.id,
    authToken: auth,
  });
  pass(
    "36 replayed confirm does not double-write",
    pool.saveCalls().length === savesBeforeReplay ||
      replay?.replayed === true ||
      /already|replay|committed/i.test(String(replay?.message || "")),
  );

  // Stale fingerprint after concurrent FE edit
  const pool2 = makePool();
  global.__TEST_POOL__ = pool2;
  const prev = await previewAddMedicalCodeToEncounter(pool2, clinical, {
    encounterId,
    codeType: "CPT",
    code: "99223",
    authToken: auth,
  });
  const proposed3 = await proposeAction(pool2, clinical, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, ...prev.payload },
    previewOverride: {
      ...prev,
      payload: { methodName: METHOD_NAME, ...prev.payload },
    },
    authToken: auth,
    idempotencyKey: `add-code-${Date.now()}-3`,
  });
  // Concurrent FE edit: change existing CPT modifier
  const coding = pool2.codingById.get(encounterId);
  coding.cptCodes[0].modifier = "59";
  let stale = false;
  try {
    await approveAndCommitAction(pool2, clinical, {
      actionId: proposed3.action.id,
      authToken: auth,
    });
  } catch (e) {
    stale = /stale|changed since preview|conflict/i.test(e.message || "");
  }
  if (!stale) {
    stale = pool2.saveCalls().length === 0;
  }
  pass("37 stale fingerprint blocks overwrite", stale);

  // Provider side-effect guard: skip_log always true on local commit
  const pool3 = makePool();
  global.__TEST_POOL__ = pool3;
  const local = await commitAddMedicalCodeLocal(pool3, clinical, {
    encounterId,
    codeType: "ICD",
    code: "J18.9",
    asSecondary: false,
    sourceFingerprint: codingStateFingerprint({
      encounterId,
      icdCodes: pool3.codingById.get(encounterId).icdCodes,
      cptCodes: pool3.codingById.get(encounterId).cptCodes,
      flags: pool3.codingById.get(encounterId).flags,
      remarks: pool3.codingById.get(encounterId).session.remarks,
      services: pool3.servicesById.get(encounterId),
      proposed: { codeType: "ICD", code: "J18.9", asSecondary: false },
    }),
    authToken: token(["PROVIDER"]),
  });
  pass(
    "38 provider commit uses skip_log true / no side effects flag",
    local.skip_log === true &&
      local.providerSideEffects === false &&
      pool3.saveCalls()[0]?.body?.skip_log === true,
  );

  // Expired action
  const pool4 = makePool();
  global.__TEST_POOL__ = pool4;
  const prevExp = await previewAddMedicalCodeToEncounter(pool4, clinical, {
    encounterId,
    codeType: "ICD",
    code: "J18.9",
    authToken: auth,
  });
  const proposedExp = await proposeAction(pool4, clinical, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, ...prevExp.payload },
    previewOverride: {
      ...prevExp,
      payload: { methodName: METHOD_NAME, ...prevExp.payload },
    },
    authToken: auth,
    idempotencyKey: `add-code-${Date.now()}-exp`,
  });
  const expRow = pool4.actions.get(proposedExp.action.id);
  expRow.expires_at = new Date(Date.now() - 60_000).toISOString();
  let expired = false;
  try {
    await approveAndCommitAction(pool4, clinical, {
      actionId: proposedExp.action.id,
      authToken: auth,
    });
  } catch (e) {
    expired = /expir/i.test(e.message || "");
  }
  pass("39 expired action rejected", expired && pool4.saveCalls().length === 0);

  // Permission revoked between preview and commit
  const pool5 = makePool();
  global.__TEST_POOL__ = pool5;
  const prevPerm = await previewAddMedicalCodeToEncounter(pool5, clinical, {
    encounterId,
    codeType: "ICD",
    code: "J18.9",
    authToken: auth,
  });
  const proposedPerm = await proposeAction(pool5, clinical, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, ...prevPerm.payload },
    previewOverride: {
      ...prevPerm,
      payload: { methodName: METHOD_NAME, ...prevPerm.payload },
    },
    authToken: auth,
    idempotencyKey: `add-code-${Date.now()}-perm`,
  });
  process.env.CHATBOT_TEST_CODING_PERM = "deny";
  let revoked = false;
  try {
    await approveAndCommitAction(pool5, clinical, {
      actionId: proposedPerm.action.id,
      authToken: auth,
    });
  } catch (e) {
    revoked = e.status === 403 || /permission/i.test(e.message || "");
  }
  delete process.env.CHATBOT_TEST_CODING_PERM;
  pass(
    "40 permission revoked on commit rejected",
    revoked && pool5.saveCalls().length === 0,
  );

  // Duplicate CPT check on commit after FE already added it
  const pool6 = makePool();
  global.__TEST_POOL__ = pool6;
  const prevDup = await previewAddMedicalCodeToEncounter(pool6, clinical, {
    encounterId,
    codeType: "CPT",
    code: "99223",
    authToken: auth,
  });
  const proposedDup = await proposeAction(pool6, clinical, {
    actionType: ACTION_TYPES.API_METHOD,
    payload: { methodName: METHOD_NAME, ...prevDup.payload },
    previewOverride: {
      ...prevDup,
      payload: { methodName: METHOD_NAME, ...prevDup.payload },
    },
    authToken: auth,
    idempotencyKey: `add-code-${Date.now()}-dup`,
  });
  // Concurrent add of same code
  pool6.codingById.get(encounterId).cptCodes.push({
    cpt_code: "99223",
    short_description: "Initial",
    modifier: "",
    quantity: 1,
  });
  let dupCommit = false;
  try {
    await approveAndCommitAction(pool6, clinical, {
      actionId: proposedDup.action.id,
      authToken: auth,
    });
  } catch (e) {
    dupCommit = /already present/i.test(e.message || "");
  }
  pass(
    "41 duplicate CPT on commit rejected",
    dupCommit && pool6.saveCalls().length === 0,
  );

  // Bulk medical codes detector unchanged
  pass(
    "42 bulk medical codes detector intact",
    detectBulkMedicalCodesIntent(
      "Show medical codes for all today's encounters",
    ) != null,
  );

  // prepareMethodCall requires fields when context has no encounter to resolve
  clearMethodsForTests();
  ensureAddMedicalCodeToEncounterMethod();
  const prepared = await prepareMethodCall(METHOD_NAME, {
    clinicalContext: ctx({ encounterId: null }),
    payload: { codeType: "ICD", code: "J18.9" },
    pool: null,
    history: [],
  });
  pass(
    "43 prepare asks encounter when missing",
    prepared.ok === false &&
      prepared.needsInput === true &&
      Array.isArray(prepared.missing) &&
      prepared.missing.some((m) => m.key === "encounterId"),
  );

  // Cleanup stubs
  delete global.__CHATBOT_TEST_AMA_LOOKUP__;
  delete global.__CHATBOT_TEST_CODING_SESSION__;
  delete global.__CHATBOT_TEST_CODING_SERVICES__;
  delete global.__TEST_POOL__;
  delete process.env.CHATBOT_TEST_CODING_PERM;

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n=== Results: ${results.length - failed.length}/${results.length} passed ===\n`,
  );
  if (failed.length) {
    for (const f of failed) {
      console.log(`FAIL detail: ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
    }
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
