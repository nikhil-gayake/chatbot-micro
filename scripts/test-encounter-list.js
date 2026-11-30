/**
 * Slice 01 — Encounter list intent + get_patient_encounters tool
 *
 * Usage:
 *   node scripts/test-encounter-list.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = process.env.INTENT_USE_GEMINI || "0";

const {
  INTENTS,
  classifyIntentDeterministic,
  classifyIntent,
} = require("../router/questionRouter");

const {
  createClinicalContext,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");

const {
  clearRegistryForTests,
  executeTool,
  getTool,
  listTools,
} = require("../services/toolRegistry");

const {
  ensureRegistered,
} = require("../services/tools/readOnlyClinicalTools");

const {
  listPatientEncounters,
  clampLimit,
  MAX_LIST_LIMIT,
} = require("../services/encounterService");

const {
  handleEncounterList,
  formatEncounterListResult,
  NO_PATIENT_MESSAGE,
  EMPTY_MESSAGE,
} = require("../handlers/encounterHandler");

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

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId: null,
    epoch: 1,
    ...overrides,
  });
}

function sampleEncounterRow(overrides = {}) {
  return {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    date_of_service: "2026-01-15",
    visit_status: "Active",
    visit_type: "Inpatient",
    provider_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    fin: "FIN1",
    mrn: "5590414002",
    bed_assignment: "A1",
    is_signed_notes: false,
    created_at: "2026-01-15 09:00:00",
    location_name: "Unit A",
    practice_id: practiceA,
    provider_name: "Jane Doe",
    ...overrides,
  };
}

function mockPool(handler) {
  return {
    execute: async (sql, params = []) => handler(sql, params),
  };
}

function encounterAwarePool({
  authorizePatient = true,
  rows = [sampleEncounterRow()],
} = {}) {
  return mockPool(async (sql, params) => {
    if (sql.includes("SELECT 1 AS ok") && sql.includes("encounters")) {
      return authorizePatient ? [[{ ok: 1 }]] : [[]];
    }
    if (
      sql.includes("FROM public.encounters e") &&
      sql.includes("provider_name")
    ) {
      const limit = Number(params[params.length - 1]);
      const filtered = rows.filter((r) => !r.__deleted);
      if (Number.isFinite(limit) && limit > 0) {
        return [filtered.slice(0, limit)];
      }
      return [filtered];
    }
    return [[]];
  });
}

function resetTools() {
  clearRegistryForTests();
  ensureRegistered();
}

async function runTests() {
  console.log("\n=== UNIT: ENCOUNTER_LIST intent ===");
  resetTools();

  {
    const phrases = [
      "encounter list",
      "show encounters",
      "visit history",
      "patient encounters",
      "list visits",
      "previous visits",
      "encounter history",
    ];
    let allOk = true;
    for (const p of phrases) {
      const r = classifyIntentDeterministic(p);
      if (r.intent !== INTENTS.ENCOUNTER_LIST || !r.requiresPatient) {
        allOk = false;
        pass(`phrase "${p}"`, false, r.intent);
      }
    }
    pass("1 encounter-list phrases → ENCOUNTER_LIST", allOk);
  }

  {
    const asyncResult = await classifyIntent("encounter list", {
      useGemini: false,
      hasPatientContext: true,
    });
    pass(
      "2 async classify with patient stays ENCOUNTER_LIST",
      asyncResult.intent === INTENTS.ENCOUNTER_LIST &&
        asyncResult.requiresClinicalRetrieval === true,
      asyncResult.intent,
    );
  }

  {
    const g = classifyIntentDeterministic("hello");
    const meds = classifyIntentDeterministic(
      "What medications is the patient on?",
    );
    pass(
      "3 existing intent regressions GENERAL / CLINICAL_QA",
      g.intent === INTENTS.GENERAL && meds.intent === INTENTS.CLINICAL_QA,
    );
  }

  console.log("\n=== UNIT: get_patient_encounters tool ===");

  {
    pass(
      "4 tool registered",
      Boolean(getTool("get_patient_encounters")) &&
        listTools().some((t) => t.name === "get_patient_encounters"),
    );
  }

  {
    const r = await executeTool("get_patient_encounters", {}, {
      clinicalContext: authorizedContext(),
      pool: encounterAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "5 active patient context returns encounters",
      r.ok &&
        r.result.found === true &&
        r.result.encounters[0].encounterId ===
          "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" &&
        r.result.encounters[0].providerName === "Jane Doe" &&
        r.result.encounters[0].visitStatus === "Active",
    );
  }

  {
    const generic = createClinicalContext({
      actorId,
      practiceId: practiceA,
      patientId: null,
      epoch: 1,
    });
    const r = await executeTool("get_patient_encounters", {}, {
      clinicalContext: generic,
      pool: encounterAwarePool(),
    });
    pass(
      "6 missing patient context rejected",
      r.ok === false &&
        r.status === 403 &&
        !hasAuthorizedPatientScope(generic),
    );
  }

  {
    const r = await executeTool(
      "get_patient_encounters",
      { patientId: patientB, practiceId: practiceB },
      {
        clinicalContext: authorizedContext(),
        pool: encounterAwarePool({ authorizePatient: false }),
      },
    );
    pass(
      "7 unauthorized / cross-practice blocked (Gemini IDs ignored)",
      r.ok === false,
    );
  }

  {
    const r = await executeTool("get_patient_encounters", {}, {
      clinicalContext: authorizedContext({ patientId: patientB }),
      pool: encounterAwarePool({ authorizePatient: false }),
    });
    pass("8 unauthorized patient blocked", r.ok === false);
  }

  {
    const r = await listPatientEncounters(
      encounterAwarePool({
        rows: [
          sampleEncounterRow({ id: "keep-1" }),
          sampleEncounterRow({ id: "del-1", __deleted: true }),
        ],
      }),
      authorizedContext(),
    );
    // Mock filters __deleted; SQL excludes is_delete — verify SQL shape separately
    pass(
      "9 deleted encounters excluded from result set",
      r.length === 1 && r[0].encounterId === "keep-1",
    );
  }

  {
    const sqlSeen = { text: "" };
    const pool = mockPool(async (sql) => {
      sqlSeen.text = sql;
      if (sql.includes("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      return [[]];
    });
    await listPatientEncounters(pool, authorizedContext());
    pass(
      "10 SQL excludes deleted + scopes patient/practice + orders",
      sqlSeen.text.includes("COALESCE(e.is_delete, false) = false") &&
        sqlSeen.text.includes("e.patient_id = ?") &&
        sqlSeen.text.includes("l.practice_id = ?") &&
        sqlSeen.text.includes("ORDER BY") &&
        sqlSeen.text.includes("date_of_service DESC"),
    );
  }

  {
    const r = await executeTool("get_patient_encounters", {}, {
      clinicalContext: authorizedContext(),
      pool: encounterAwarePool({ rows: [] }),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "11 empty results",
      r.ok && r.result.found === false && r.result.count === 0,
    );
  }

  {
    const r = await executeTool("get_patient_encounters", {}, {
      clinicalContext: authorizedContext(),
      pool: encounterAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: false, reason: "stale" }),
    });
    pass("12 context epoch mismatch", r.ok === false && r.status === 409);
  }

  {
    pass(
      "13 hard max clamp",
      clampLimit(999) === MAX_LIST_LIMIT && clampLimit(0) === 25,
    );
  }

  console.log("\n=== UNIT: handler routing behavior ===");

  {
    const text = await handleEncounterList({
      clinicalContext: authorizedContext({ patientId: null, practiceId: null }),
      pool: encounterAwarePool(),
    });
    pass("14 handler missing patient asks to select", text === NO_PATIENT_MESSAGE);
  }

  {
    const text = await handleEncounterList({
      clinicalContext: authorizedContext(),
      pool: encounterAwarePool({ rows: [] }),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass("15 handler empty encounters message", text === EMPTY_MESSAGE);
  }

  {
    const text = await handleEncounterList({
      clinicalContext: authorizedContext(),
      pool: encounterAwarePool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "16 handler returns actual encounter fields",
      /Encounters?\b/i.test(text) &&
        text.includes("Active") &&
        text.includes("Jane Doe") &&
        text.includes("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb") &&
        text.includes("Encounter ID:") &&
        !/role-?playing|tabletop|D&D|hit points/i.test(text),
    );
  }

  {
    const formatted = formatEncounterListResult({
      found: true,
      count: 1,
      limit: 25,
      encounters: [
        {
          encounterId: "e1",
          dateOfService: "2026-02-01",
          visitStatus: "Completed",
          location: "Ward",
          providerName: null,
        },
      ],
    });
    pass(
      "17 formatter includes DOS/status without inventing provider",
      formatted.includes("2026-02-01") &&
        formatted.includes("Completed") &&
        formatted.includes("Encounter ID: e1") &&
        !formatted.includes(" | ") &&
        !formatted.includes("Provider:"),
    );
  }

  {
    // Tool regression: prior progress-note tools still present
    const names = listTools().map((t) => t.name);
    pass(
      "18 existing tool registry regressions",
      names.includes("get_latest_progress_note") &&
        names.includes("get_recent_progress_notes") &&
        names.includes("get_patient_clinical_summary") &&
        names.includes("get_patient_encounters"),
      names.join(","),
    );
  }

  console.log("\n=== SUMMARY ===");
  const failed = results.filter((r) => !r.ok);
  console.log(
    `Passed ${results.length - failed.length}/${results.length}` +
      (failed.length
        ? ` | Failed: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

runTests().catch((err) => {
  console.error("TEST_HARNESS_FAILED", err.message);
  process.exit(1);
});
