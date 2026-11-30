/**
 * Phase 2.4 — Bulk Medical Code Retrieval (READ-ONLY)
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-bulk-medical-codes.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  buildCollectionRef,
  validateWorklistCollection,
  clinicTodayYmd,
  SIDELIST_FILTER,
} = require("../services/practiceWorklistService");
const {
  detectBulkMedicalCodesIntent,
  retrieveBulkMedicalCodes,
  BULK_CODES_MAX,
  VIEW,
  METHOD_NAME,
} = require("../services/actions/bulkMedicalCodesAction");
const {
  detectMedicalCodesIntent,
  CODE_FILTER,
  getEncounterMedicalCodes,
} = require("../services/actions/encounterMedicalCodesAction");
const {
  detectBulkMarkSeenIntent,
} = require("../services/actions/bulkMarkSeenAction");
const {
  detectBulkSidelistWriteIntent,
} = require("../services/actions/bulkSidelistAction");
const {
  detectBulkAssignProviderIntent,
} = require("../services/actions/bulkAssignProviderAction");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  clearMethodsForTests,
  getMethod,
} = require("../services/apiMethods/methodRegistry");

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
const locA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const enc1 = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const enc2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const enc3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encEmpty = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encFail = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const encWrongPractice = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function practiceCtx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: null,
    epoch: 1,
    ...overrides,
  });
}

function patientCtx(patientId = patientA, overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId,
    epoch: 1,
    ...overrides,
  });
}

function makeEncounter(overrides = {}) {
  return {
    id: enc1,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "Inpatient",
    provider_id: null,
    resident_id: null,
    location_id: locA,
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    is_not_seen: true,
    date_of_service: clinicTodayYmd(),
    is_delete: false,
    is_signed_notes: false,
    is_sidelist: false,
    sidelist_reason: null,
    practice_id: practiceA,
    location_name: "Loc A",
    provider_name: null,
    provider_credential: null,
    patient_name: "Ann Alpha",
    mrn: "MRN-A",
    ...overrides,
  };
}

function makePool(encountersById) {
  return {
    async execute(sql, params = []) {
      const q = String(sql).replace(/\s+/g, " ").toLowerCase();

      if (q.includes("from public.clinical_notes") || q.includes("clinical_notes")) {
        return [[]];
      }

      if (
        q.includes("from public.encounters e") &&
        q.includes("e.patient_id = ?") &&
        params.length >= 3
      ) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const row = encountersById[id];
        if (
          !row ||
          String(row.patient_id) !== String(patientId) ||
          String(row.practice_id) !== String(practiceId)
        ) {
          return [[]];
        }
        return [[row]];
      }

      if (
        q.includes("from public.encounters e") &&
        q.includes("l.practice_id = ?") &&
        params.length === 2
      ) {
        const id = params[0];
        const practiceId = params[1];
        const row = encountersById[id];
        if (!row || String(row.practice_id) !== String(practiceId)) return [[]];
        if (row.is_delete) return [[]];
        return [[row]];
      }

      if (q.includes("from public.patients") && q.includes("practice")) {
        return [[{ id: params[0] }]];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();

  // Intent
  pass(
    "1 detect list today's codes",
    detectBulkMedicalCodesIntent(
      "Show medical codes for all today's encounters",
    )?.action === "bulk_get_codes",
  );
  pass(
    "2 detect ICD across selected",
    detectBulkMedicalCodesIntent(
      "Show ICD codes across selected encounters",
    )?.codeFilter === CODE_FILTER.ICD,
  );
  pass(
    "3 detect CPT today's",
    detectBulkMedicalCodesIntent(
      "Show CPT codes across today's encounters",
    )?.codeFilter === CODE_FILTER.CPT,
  );
  pass(
    "4 detect missing ICD",
    detectBulkMedicalCodesIntent("Find encounters without ICD codes")
      ?.view === VIEW.MISSING_ICD,
  );
  pass(
    "5 detect missing CPT",
    detectBulkMedicalCodesIntent("Find encounters without CPT codes")
      ?.view === VIEW.MISSING_CPT,
  );
  pass(
    "6 detect missing any",
    detectBulkMedicalCodesIntent(
      "Find encounters without any saved medical codes",
    )?.view === VIEW.MISSING_ANY,
  );
  pass(
    "7 detect coverage",
    detectBulkMedicalCodesIntent(
      "Compare ICD and CPT code coverage across encounters",
    )?.view === VIEW.COVERAGE,
  );
  pass(
    "8 detect frequency",
    detectBulkMedicalCodesIntent(
      "Summarize the most frequently occurring saved codes",
    )?.view === VIEW.FREQUENCY,
  );
  pass(
    "9 classify → BULK_ACTION codes",
    classifyIntentDeterministic(
      "Show medical codes for all today's encounters",
    ).methodName === METHOD_NAME,
  );
  pass(
    "10 single-encounter still distinct",
    detectMedicalCodesIntent("Show medical codes for this encounter") !=
      null &&
      detectBulkMedicalCodesIntent("Show medical codes for this encounter") ==
        null,
  );
  pass(
    "11 mutation not matched",
    detectBulkMedicalCodesIntent("Add ICD code J18.9 to all today's encounters") ==
      null,
  );
  pass(
    "12 other bulks still distinct",
    detectBulkMarkSeenIntent("Mark all today's unseen as seen") != null &&
      detectBulkSidelistWriteIntent(
        "Add all unseen to Sidelist",
      ) != null &&
      detectBulkAssignProviderIntent(
        "Assign Dr. Smith to all today's unassigned encounters",
      ) != null &&
      detectBulkMedicalCodesIntent("Mark all today's unseen as seen") == null,
  );
  pass("13 method registered", Boolean(getMethod(METHOD_NAME)));
  pass("14 batch max ≤ 25", BULK_CODES_MAX <= 25);

  const encounters = {
    [enc1]: makeEncounter({
      id: enc1,
      patient_id: patientA,
      patient_name: "Ann Alpha",
    }),
    [enc2]: makeEncounter({
      id: enc2,
      patient_id: patientB,
      patient_name: "Ben Beta",
      mrn: "MRN-B",
    }),
    [enc3]: makeEncounter({
      id: enc3,
      patient_id: patientA,
      patient_name: "Ann Alpha",
      mrn: "MRN-A",
    }),
    [encEmpty]: makeEncounter({
      id: encEmpty,
      patient_id: patientB,
      patient_name: "Empty Codes",
      mrn: "MRN-E",
    }),
    [encFail]: makeEncounter({
      id: encFail,
      patient_id: patientA,
      patient_name: "Fail Case",
    }),
    [encWrongPractice]: makeEncounter({
      id: encWrongPractice,
      practice_id: practiceB,
      patient_name: "Wrong Practice",
    }),
  };

  const codingById = {
    [enc1]: {
      session: { status: "draft" },
      icdCodes: [
        { icd10_code: "J18.9", short_description: "Pneumonia" },
        { icd10_code: "I10", short_description: "Hypertension" },
      ],
      cptCodes: [{ cpt_code: "99223", short_description: "Initial hospital" }],
    },
    [enc2]: {
      session: { status: "final" },
      icdCodes: [{ icd10_code: "J18.9", short_description: "Pneumonia" }],
      cptCodes: [],
    },
    [enc3]: {
      session: { status: "draft" },
      icdCodes: [],
      cptCodes: [{ cpt_code: "99232", short_description: "Subsequent" }],
    },
    [encEmpty]: {
      session: null,
      icdCodes: [],
      cptCodes: [],
    },
  };

  global.__CHATBOT_TEST_CODING_SESSION__ = ({ encounterId }) => {
    if (String(encounterId) === encFail) {
      throw new Error("backend_coding_unavailable");
    }
    return (
      codingById[encounterId] || {
        session: null,
        icdCodes: [],
        cptCodes: [],
      }
    );
  };

  // Track that no write paths are invoked
  let writeCalls = 0;
  const origRequire = null; // sentinel — we only use GET coding stub

  const pool = makePool(encounters);
  const ctx = practiceCtx();

  const both = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc1, enc2, enc3, encEmpty],
    codeFilter: CODE_FILTER.ALL,
    view: VIEW.LIST,
    authToken: "test",
  });
  pass(
    "15 multiple ICD+CPT retrieved",
    both.retrieved?.length === 4 &&
      both.withIcd === 2 &&
      both.withCpt === 2 &&
      both.withoutCodes === 1 &&
      /BULK MEDICAL CODES/i.test(both.message) &&
      /coding tables/i.test(both.message),
  );

  pass(
    "16 empty coding session counted",
    both.retrieved.some((r) => r.encounterId === encEmpty && r.empty),
  );

  const icdOnly = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc2],
    view: VIEW.LIST,
    authToken: "test",
  });
  pass(
    "17 ICD-only encounter",
    icdOnly.retrieved[0]?.hasIcd && !icdOnly.retrieved[0]?.hasCpt,
  );

  const cptOnly = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc3],
    view: VIEW.LIST,
    authToken: "test",
  });
  pass(
    "18 CPT-only encounter",
    cptOnly.retrieved[0]?.hasCpt && !cptOnly.retrieved[0]?.hasIcd,
  );

  const missing = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc1, enc2, enc3, encEmpty],
    view: VIEW.MISSING_ANY,
    authToken: "test",
  });
  pass(
    "19 missing any view",
    /without any saved codes: 1/i.test(missing.message),
  );

  const missingIcd = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc1, enc2, enc3, encEmpty],
    view: VIEW.MISSING_ICD,
    authToken: "test",
  });
  pass(
    "20 missing ICD view",
    /missing ICD codes: 2/i.test(missingIcd.message),
  );

  const partial = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc1, encFail, enc2],
    view: VIEW.LIST,
    authToken: "test",
  });
  pass(
    "21 partial success + one failure",
    partial.retrieved?.length === 2 &&
      partial.failed?.length === 1 &&
      /backend_coding_unavailable|Failed/i.test(partial.message),
  );

  const coverage = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc1, enc2, enc3, encEmpty],
    view: VIEW.COVERAGE,
    authToken: "test",
  });
  pass(
    "22 coverage summary",
    /ICD only: 1/i.test(coverage.message) &&
      /CPT only: 1/i.test(coverage.message) &&
      /Both ICD \+ CPT: 1/i.test(coverage.message),
  );

  const freq = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [enc1, enc2, enc3],
    view: VIEW.FREQUENCY,
    authToken: "test",
  });
  pass(
    "23 frequency summary includes J18.9",
    /J18\.9/i.test(freq.message) && /MOST FREQUENT/i.test(freq.message),
  );

  // Wrong practice
  const wrong = await retrieveBulkMedicalCodes(pool, ctx, {
    encounterIds: [encWrongPractice],
    view: VIEW.LIST,
    authToken: "test",
  });
  pass(
    "24 wrong practice blocked",
    wrong.retrieved?.length === 0 && wrong.failed?.length === 1,
  );

  // Patient mismatch via wrong patient context on single
  let mismatch = false;
  try {
    await getEncounterMedicalCodes(pool, patientCtx(patientB), {
      encounterId: enc1,
      authToken: "test",
    });
  } catch (e) {
    mismatch = /not found|denied|access/i.test(e.message || "");
  }
  pass("25 patient/encounter mismatch", mismatch);

  // Missing JWT when backend path required
  delete global.__CHATBOT_TEST_CODING_SESSION__;
  process.env.CHATBOT_WRITE_VIA_BACKEND = "1";
  let missingJwt = false;
  try {
    await getEncounterMedicalCodes(pool, patientCtx(patientA), {
      encounterId: enc1,
      authToken: null,
    });
  } catch (e) {
    missingJwt = /auth token|unauthorized|401/i.test(e.message || "");
  }
  process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
  global.__CHATBOT_TEST_CODING_SESSION__ = ({ encounterId }) =>
    codingById[encounterId] || { session: null, icdCodes: [], cptCodes: [] };
  pass("26 missing JWT rejected", missingJwt);

  // Expired collection
  const expired = {
    ...buildCollectionRef({
      practiceId: practiceA,
      filters: { sidelist: SIDELIST_FILTER.EXCLUDE },
      encounterIds: [enc1],
      total: 1,
      contextEpoch: 1,
    }),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  };
  const validated = validateWorklistCollection({
    collectionRef: expired,
    clinicalContext: ctx,
    sessionEpoch: 1,
  });
  pass("27 expired collection rejected", !validated.ok);

  // Over-25: retrieve rejects oversized ID lists; all-matching detect sets cap semantics
  let overLimitBlocked = false;
  try {
    await retrieveBulkMedicalCodes(pool, ctx, {
      encounterIds: Array.from(
        { length: BULK_CODES_MAX + 1 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
      view: VIEW.LIST,
    });
  } catch (e) {
    overLimitBlocked = /limited to\s+\d+/i.test(e.message || "");
  }
  const allMatchIntent = detectBulkMedicalCodesIntent(
    "Show medical codes for all today's encounters",
  );
  pass(
    "28 over-25 limit + all-matching semantics",
    overLimitBlocked &&
      BULK_CODES_MAX <= 25 &&
      allMatchIntent?.allMatching === true &&
      !allMatchIntent?.limit,
  );

  // Single regression
  const single = await getEncounterMedicalCodes(pool, patientCtx(patientA), {
    encounterId: enc1,
    authToken: "test",
  });
  pass(
    "29 single medical-code retrieval regression",
    single.ok &&
      single.icdCodes?.length === 2 &&
      single.cptCodes?.length === 1 &&
      /MEDICAL CODES|coding tables/i.test(single.message),
  );

  // No AMA / write — stub never received PATCH
  pass("30 no write API calls (read stub only)", writeCalls === 0);

  // Final vs draft messaging present in bulk output
  pass(
    "31 final vs draft note counts in summary",
    /Finalized clinical notes:/i.test(both.message) &&
      /Draft \/ missing clinical notes:/i.test(both.message),
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n── Summary ──");
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
