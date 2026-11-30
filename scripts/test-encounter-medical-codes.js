/**
 * Scenario 5 / SC-06 — read stored ICD/CPT medical codes
 *
 * Usage:
 *   node scripts/test-encounter-medical-codes.js
 */

require("dotenv").config();
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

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
const encounterOther = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  METHOD_NAME,
  CODE_FILTER,
  detectMedicalCodesIntent,
  isMedicalCodingMutationIntent,
  getEncounterMedicalCodes,
  normalizeCodingPayload,
} = require("../services/actions/encounterMedicalCodesAction");
const {
  resolveEncounterTargetForWrite,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectAssignProviderIntent,
} = require("../services/actions/encounterProviderAssignmentAction");
const {
  detectSidelistWriteIntent,
} = require("../services/actions/encounterSidelistAction");
const {
  clearMethodsForTests,
  getMethod,
  prepareMethodCall,
  executeMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const { routeByFastMatch } = require("../services/apiMethods/methodRouter");
const backendApiClient = require("../services/backendApiClient");
const {
  handleSupportedWorkflowAction,
} = require("../handlers/actionHandler");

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

function sampleCoding({
  icd = true,
  cpt = true,
  session = true,
  sparse = false,
} = {}) {
  const data = {
    session: session
      ? { id: "sess-1", status: "Draft", sent_for_billing: false }
      : null,
    icdCodes: icd
      ? [
          sparse
            ? { icd10_code: "J18.9" }
            : {
                id: "i1",
                icd10_code: "J18.9",
                short_description: "Pneumonia, unspecified",
                long_description: "Pneumonia, unspecified organism",
                is_primary: true,
                sort_order: 0,
                source: "manual",
              },
        ]
      : [],
    cptCodes: cpt
      ? [
          sparse
            ? { cpt_code: "99223" }
            : {
                id: "c1",
                cpt_code: "99223",
                short_description: "Initial hospital care",
                long_description: "Initial hospital care, high complexity",
                modifier: null,
                billing_group: "Admission",
                quantity: 1,
                source: "manual",
              },
        ]
      : [],
    flags: { doNotBill: false, markNoShow: false },
  };
  return data;
}

function memoryPool({ noteStatus = "Final", isFinalize = true } = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Completed",
    provider_id: null,
    provider_name: null,
    resident_id: null,
    location_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: true,
    is_sidelist: false,
    practice_id: practiceA,
    location_name: "TEST LOC",
  });

  const notes = new Map();
  if (noteStatus) {
    notes.set(encounterId, {
      note_id: "nnnnnnnn-nnnn-4nnn-8nnn-nnnnnnnnnnnn",
      encounter_id: encounterId,
      note_type: "progress_note",
      specialty: null,
      dos: "2026-11-19",
      status: noteStatus,
      is_finalize: isFinalize,
      source: null,
      updated_at: "2026-11-19",
      patient_id: patientA,
      encounter_mrn: "MRN1",
      encounter_dos: "2026-11-19",
      visit_status: "Completed",
      practice_id: practiceA,
      transcription_session_id: null,
      raw_transcript: "<p>Assessment pneumonia</p>",
      summarized_text: "<p>Summary</p>",
      is_original_deleted: false,
      is_summary_deleted: false,
    });
  }

  return {
    encounters,
    notes,
    async execute(sql, params = []) {
      const text = String(sql);

      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        const patientId = params[0];
        const practiceId = params[1];
        const hit = [...encounters.values()].some(
          (e) => e.patient_id === patientId && e.practice_id === practiceId,
        );
        return hit ? [[{ ok: 1 }]] : [[]];
      }

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("WHERE e.id = ?")
      ) {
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

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("e.patient_id = ?") &&
        text.includes("ORDER BY")
      ) {
        const patientId = params[0];
        const practiceId = params[1];
        const limit = Number(params[2]) || 25;
        const rows = [...encounters.values()]
          .filter(
            (e) =>
              e.patient_id === patientId &&
              e.practice_id === practiceId &&
              !e.is_delete,
          )
          .slice(0, limit)
          .map((e) => ({
            id: e.id,
            date_of_service: e.date_of_service,
            visit_status: e.visit_status,
            visit_type: null,
            provider_id: e.provider_id,
            provider_name: null,
            fin: null,
            mrn: null,
            bed_assignment: null,
            is_signed_notes: e.is_signed_notes,
            created_at: "2026-11-19",
            location_name: e.location_name,
            practice_id: e.practice_id,
          }));
        return [rows];
      }

      if (text.includes("FROM public.clinical_notes cn")) {
        const encId = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const note = notes.get(encId);
        if (
          note &&
          note.patient_id === patientId &&
          note.practice_id === practiceId
        ) {
          return [[note]];
        }
        return [[]];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();

  let amaCalls = 0;
  let writeCalls = 0;
  const origInvoke = backendApiClient.invokeRegisteredBackendMethod;
  const origRequest = backendApiClient.invokeBackendRequest;

  console.log("\n=== UNIT: intents / registry ===");
  {
    pass(
      "1 method registered read-only",
      Boolean(getMethod(METHOD_NAME)) &&
        getMethod(METHOD_NAME).writeCapable === false &&
        getMethod(METHOD_NAME).requiresConfirm === false,
    );

    pass(
      "2 detect ICD / CPT / final-note intents",
      detectMedicalCodesIntent("Show me the ICD codes for this encounter.")
        ?.codeFilter === CODE_FILTER.ICD &&
        detectMedicalCodesIntent("What CPT codes are saved?")?.codeFilter ===
          CODE_FILTER.CPT &&
        detectMedicalCodesIntent(
          "Extract medical codes from the final note.",
        )?.requireFinalNote === true &&
        detectMedicalCodesIntent("Show ICD and CPT codes.")?.codeFilter ===
          CODE_FILTER.ALL,
    );

    pass(
      "3 generic diagnosis does not trigger codes",
      detectMedicalCodesIntent("what is the patient's diagnosis?") == null &&
        detectMedicalCodesIntent("assessment and plan?") == null &&
        detectMedicalCodesIntent("Add ICD code J18.9 to this encounter") ==
          null &&
        detectMedicalCodesIntent("Remove CPT code 99223") == null &&
        isMedicalCodingMutationIntent("Add ICD-10 J18.9") === true &&
        isMedicalCodingMutationIntent("Show me the ICD codes") === false &&
        // Scenario 4.1 owns exact add; Scenario 5 must not claim it
        routeByFastMatch("Add ICD code J18.9")?.methodName ===
          "add_medical_code_to_encounter" &&
        routeByFastMatch("Remove the CPT codes from this encounter") == null,
    );

    pass(
      "4 fastMatch routes to medical codes",
      routeByFastMatch("List all medical codes for this encounter.")
        ?.methodName === METHOD_NAME,
    );

    pass(
      "5 regressions: assign/sidelist not stolen",
      detectAssignProviderIntent("Assign Dr. Smith to this encounter.") !=
        null &&
        detectSidelistWriteIntent("Add this encounter to my Sidelist.") !=
          null &&
        routeByFastMatch("Add this encounter to my Sidelist.")?.methodName ===
          "update_encounter_sidelist_status",
    );

    const normalized = normalizeCodingPayload({
      success: true,
      data: { icdCodes: [{ icd10_code: "A" }], cptCodes: [] },
    });
    pass(
      "6 normalize tolerates nested data / missing fields",
      normalized.icdCodes.length === 1 &&
        normalized.cptCodes.length === 0 &&
        normalizeCodingPayload(null).icdCodes.length === 0,
    );
  }

  console.log("\n=== UNIT: retrieval ===");
  const pool = memoryPool({ noteStatus: "Final", isFinalize: true });

  global.__CHATBOT_TEST_CODING_SESSION__ = () => sampleCoding();

  {
    const both = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
      codeFilter: CODE_FILTER.ALL,
    });
    pass(
      "7 retrieve both ICD and CPT",
      both.ok &&
        both.icdCodes.length === 1 &&
        both.cptCodes.length === 1 &&
        /ICD-10 CODES/i.test(both.message) &&
        /CPT \/ HCPCS CODES/i.test(both.message) &&
        /coding tables/i.test(both.message),
    );

    const icdOnly = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
      codeFilter: CODE_FILTER.ICD,
    });
    pass(
      "8 retrieve ICD-10 codes (filter)",
      /ICD-10 CODES/i.test(icdOnly.message) &&
        !/CPT \/ HCPCS CODES/i.test(icdOnly.message) &&
        /J18\.9/.test(icdOnly.message),
    );

    const cptOnly = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
      codeFilter: CODE_FILTER.CPT,
    });
    pass(
      "9 retrieve CPT codes (filter)",
      /CPT \/ HCPCS CODES/i.test(cptOnly.message) &&
        !/ICD-10 CODES/i.test(cptOnly.message) &&
        /99223/.test(cptOnly.message),
    );
  }

  {
    global.__CHATBOT_TEST_CODING_SESSION__ = () =>
      sampleCoding({ icd: false, cpt: false, session: true });
    const empty = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
    });
    pass(
      "10 empty coding session arrays",
      /No medical codes are currently saved/i.test(empty.message),
    );

    global.__CHATBOT_TEST_CODING_SESSION__ = () =>
      sampleCoding({ icd: false, cpt: true });
    const emptyIcd = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
      codeFilter: CODE_FILTER.ALL,
    });
    pass(
      "11 empty ICD array still shows CPT",
      /ICD-10 CODES/.test(emptyIcd.message) &&
        /\(none\)/.test(emptyIcd.message) &&
        /99223/.test(emptyIcd.message),
    );

    global.__CHATBOT_TEST_CODING_SESSION__ = () =>
      sampleCoding({ icd: true, cpt: false });
    const emptyCpt = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
    });
    pass(
      "12 empty CPT array still shows ICD",
      /J18\.9/.test(emptyCpt.message) &&
        /CPT \/ HCPCS CODES/.test(emptyCpt.message) &&
        /\(none\)/.test(emptyCpt.message),
    );

    global.__CHATBOT_TEST_CODING_SESSION__ = () => ({
      session: null,
      icdCodes: [],
      cptCodes: [],
      flags: null,
    });
    const missingSession = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
    });
    pass(
      "13 missing coding session → empty message",
      /No medical codes are currently saved/i.test(missingSession.message),
    );

    global.__CHATBOT_TEST_CODING_SESSION__ = () =>
      sampleCoding({ sparse: true });
    const sparse = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
    });
    pass(
      "14 missing optional description fields tolerated",
      sparse.ok && /J18\.9/.test(sparse.message) && /99223/.test(sparse.message),
    );
  }

  console.log("\n=== UNIT: final note / authz ===");
  {
    global.__CHATBOT_TEST_CODING_SESSION__ = () => sampleCoding();
    const finalOk = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
      requireFinalNote: true,
    });
    pass(
      "15 final note present allows retrieval",
      finalOk.ok &&
        finalOk.isFinalized === true &&
        /J18\.9/.test(finalOk.message),
    );

    const draftPool = memoryPool({ noteStatus: "Draft", isFinalize: false });
    const draftReq = await getEncounterMedicalCodes(draftPool, ctx(), {
      encounterId,
      requireFinalNote: true,
    });
    pass(
      "16 draft-only when final required → explain, no codes",
      /No finalized clinical note/i.test(draftReq.message) &&
        draftReq.icdCodes.length === 0 &&
        !/J18\.9/.test(draftReq.message),
    );

    const generalDraft = await getEncounterMedicalCodes(draftPool, ctx(), {
      encounterId,
      requireFinalNote: false,
    });
    pass(
      "17 general request with draft note still returns stored codes",
      /Draft/.test(generalDraft.message) && /J18\.9/.test(generalDraft.message),
    );
  }

  {
    const prepared = await prepareMethodCall(METHOD_NAME, {
      clinicalContext: ctx({ encounterId: null }),
      payload: { hintPrompt: "show medical codes" },
      history: [],
      pool: memoryPool(),
    });
    // sole encounter in pool → resolves; add second encounter for ambiguous
    const pool2 = memoryPool();
    pool2.encounters.set(encounterOther, {
      ...pool2.encounters.get(encounterId),
      id: encounterOther,
      date_of_service: "2026-10-01",
    });
    const ambiguousPrep = await prepareMethodCall(METHOD_NAME, {
      clinicalContext: ctx({ encounterId: null }),
      payload: { hintPrompt: "show medical codes" },
      history: [],
      pool: pool2,
    });
    pass(
      "18 ambiguous encounter asks for id",
      ambiguousPrep.ok === false &&
        ambiguousPrep.needsInput &&
        ambiguousPrep.missing?.some((m) => m.key === "encounterId"),
    );

    pass(
      "19 missing encounter never silent latest",
      resolveEncounterTargetForWrite({
        prompt: "show codes",
        clinicalContext: ctx({ encounterId: null }),
        encounters: [
          { encounterId, dateOfService: "2026-11-19" },
          { encounterId: encounterOther, dateOfService: "2026-10-01" },
        ],
      }).encounterId == null,
    );
    void prepared;

    let mismatch = false;
    try {
      await getEncounterMedicalCodes(pool, ctx({ patientId: patientB }), {
        encounterId,
      });
    } catch (err) {
      mismatch = err.status === 403 || err.status === 404;
    }
    pass("20 patient/encounter mismatch denied", mismatch);

    let wrongPractice = false;
    try {
      await getEncounterMedicalCodes(pool, ctx({ practiceId: practiceB }), {
        encounterId,
      });
    } catch (err) {
      wrongPractice = err.status === 403 || err.status === 404;
    }
    pass("21 wrong practice denied", wrongPractice);
  }

  console.log("\n=== UNIT: JWT / backend failure / no writes ===");
  {
    process.env.CHATBOT_WRITE_VIA_BACKEND = "1";
    process.env.MAIN_BACKEND_URL =
      process.env.MAIN_BACKEND_URL || "http://127.0.0.1:9";
    delete global.__CHATBOT_TEST_CODING_SESSION__;

    let missingJwt = false;
    try {
      await getEncounterMedicalCodes(pool, ctx(), {
        encounterId,
        authToken: null,
      });
    } catch (err) {
      missingJwt = err.status === 401;
    }
    pass("22 missing JWT denied", missingJwt);

    let backendFail = false;
    backendApiClient.invokeRegisteredBackendMethod = async (backend) => {
      if (String(backend.method).toUpperCase() !== "GET") writeCalls += 1;
      if (String(backend.path || "").includes("/coding/")) {
        const { AuthorizationError } = require("../services/authorizationService");
        throw new AuthorizationError(502, "Backend GET coding failed");
      }
      amaCalls += 1;
      throw new Error("unexpected backend call");
    };
    try {
      await getEncounterMedicalCodes(pool, ctx(), {
        encounterId,
        authToken: "fake-token",
      });
    } catch (err) {
      backendFail = /coding failed/i.test(err.message || "");
    }
    pass("23 backend GET failure surfaced", backendFail);

    let authzFail = false;
    try {
      await getEncounterMedicalCodes(pool, ctx({ patientId: patientB }), {
        encounterId,
        authToken: "fake-token",
      });
    } catch (err) {
      authzFail = err.status === 403 || err.status === 404;
    }
    pass("24 authorization failure before GET", authzFail);

    // Successful GET path — ensure only GET coding, no AMA/save
    amaCalls = 0;
    writeCalls = 0;
    let getCalls = 0;
    backendApiClient.invokeRegisteredBackendMethod = async (backend, args) => {
      if (String(backend.method || "").toUpperCase() !== "GET") writeCalls += 1;
      if (/ama|icd\/search|cpt\/search|save-draft|send-for-billing/i.test(
        String(backend.path || ""),
      )) {
        amaCalls += 1;
      }
      if (String(backend.path || "").includes("/coding/:encounterId")) {
        getCalls += 1;
        return {
          ok: true,
          data: { success: true, data: sampleCoding() },
          message: "ok",
        };
      }
      throw new Error(`unexpected path ${backend.path}`);
    };
    const viaBackend = await getEncounterMedicalCodes(pool, ctx(), {
      encounterId,
      authToken: "fake-token",
    });
    pass(
      "25 backend success uses GET coding only",
      viaBackend.ok &&
        getCalls === 1 &&
        amaCalls === 0 &&
        writeCalls === 0 &&
        /J18\.9/.test(viaBackend.message),
    );

    backendApiClient.invokeRegisteredBackendMethod = origInvoke;
    backendApiClient.invokeBackendRequest = origRequest;
    process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
    global.__CHATBOT_TEST_CODING_SESSION__ = () => sampleCoding();
  }

  console.log("\n=== UNIT: conversational handler ===");
  {
    const icdMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Show only ICD-10 codes.",
      history: [],
      forceRoute: true,
    });
    pass(
      "26 ICD-only conversational request",
      /ICD-10 CODES/i.test(icdMsg || "") &&
        !/CPT \/ HCPCS CODES/i.test(icdMsg || ""),
      String(icdMsg).slice(0, 80),
    );

    const cptMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Show only CPT codes.",
      history: [],
      forceRoute: true,
    });
    pass(
      "27 CPT-only conversational request",
      /CPT \/ HCPCS CODES/i.test(cptMsg || "") &&
        !/ICD-10 CODES/i.test(cptMsg || ""),
      String(cptMsg).slice(0, 80),
    );

    const exec = await executeMethod(METHOD_NAME, {
      clinicalContext: ctx(),
      payload: { encounterId, codeFilter: "all" },
      pool,
      authToken: null,
    });
    pass(
      "28 execute is local_execute read path",
      exec.ok && exec.via === "local_execute",
    );
  }

  delete global.__CHATBOT_TEST_CODING_SESSION__;

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed` +
      (failed.length
        ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
