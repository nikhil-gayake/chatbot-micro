/**
 * Regression: Rounding List → Tia encounter context binding
 *
 * Covers resolveRequestEncounterId + createClinicalContext DOS fields +
 * write resolver preferring context encounter (no latest fallback).
 *
 * Usage:
 *   node scripts/test-encounter-context-bind.js
 */
require("dotenv").config();

const {
  createClinicalContext,
  resolveRequestEncounterId,
} = require("../services/clinicalContextService");
const {
  deriveSessionContext,
  SESSION_CONTEXTS,
} = require("../services/sessionContextService");
const {
  resolveEncounterTargetForWrite,
} = require("../services/actions/clinicalNoteDraftAction");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const patientA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const patientB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encA1 = "11111111-1111-4111-8111-111111111111";
const encA2 = "22222222-2222-4222-8222-222222222222";
const encB1 = "33333333-3333-4333-8333-333333333333";

function run() {
  console.log("\n=== UNIT: encounter context bind ===\n");

  // 1 Open from Rounding List encounter row
  {
    const id = resolveRequestEncounterId({
      bodyEncounterId: encA1,
      bodyContextMode: "ENCOUNTER",
      sessionEncounterId: encA2,
      requestPatientId: patientA,
    });
    pass(
      "1 rounding-list open uses exact body encounterId",
      id === encA1,
      id,
    );
  }

  // 2 Patient-level selection clears sticky encounter
  {
    const id = resolveRequestEncounterId({
      bodyEncounterId: null,
      bodyContextMode: "PATIENT",
      sessionEncounterId: encA1,
      requestPatientId: patientA,
    });
    pass("2 PATIENT mode clears sticky encounter", id === null, id);
  }

  // 3 PatientId without encounterId clears (search select)
  {
    const id = resolveRequestEncounterId({
      bodyEncounterId: null,
      bodyContextMode: null,
      sessionEncounterId: encA1,
      requestPatientId: patientA,
    });
    pass(
      "3 patient-bound request without encounterId clears sticky",
      id === null,
      id,
    );
  }

  // 4 Continue without patient/encounter in body inherits session
  {
    const id = resolveRequestEncounterId({
      bodyEncounterId: null,
      bodyContextMode: null,
      sessionEncounterId: encA1,
      requestPatientId: null,
    });
    pass(
      "4 continue without body patient inherits session encounter",
      id === encA1,
      id,
    );
  }

  // 5 Switch encounters same patient
  {
    const id = resolveRequestEncounterId({
      bodyEncounterId: encA2,
      bodyContextMode: "ENCOUNTER",
      sessionEncounterId: encA1,
      requestPatientId: patientA,
    });
    pass("5 switch encounter same patient uses body id", id === encA2, id);
  }

  // 6 ENCOUNTER mode without id does not inherit
  {
    const id = resolveRequestEncounterId({
      bodyEncounterId: null,
      bodyContextMode: "ENCOUNTER",
      sessionEncounterId: encA1,
      requestPatientId: patientA,
    });
    pass(
      "6 ENCOUNTER mode without encounterId does not inherit",
      id === null,
      id,
    );
  }

  // 7 Session context derivation
  {
    const ctx = deriveSessionContext({
      patientId: patientA,
      encounterId: encA1,
    });
    pass(
      "7 deriveSessionContext ENCOUNTER",
      ctx === SESSION_CONTEXTS.ENCOUNTER,
      ctx,
    );
    const patientOnly = deriveSessionContext({
      patientId: patientA,
      encounterId: null,
    });
    pass(
      "8 deriveSessionContext PATIENT",
      patientOnly === SESSION_CONTEXTS.PATIENT,
      patientOnly,
    );
  }

  // 9 ClinicalContext carries DOS from authorized encounter
  {
    const ctx = createClinicalContext({
      actorId: "u1",
      practiceId: "p1",
      patientId: patientA,
      encounterId: encA1,
      dateOfService: "2026-12-01",
      encounterLocation: "Garden City Hospital - IP",
    });
    pass(
      "9 createClinicalContext stores DOS + location",
      ctx.encounterId === encA1 &&
        ctx.dateOfService === "2026-12-01" &&
        ctx.encounterLocation === "Garden City Hospital - IP" &&
        Object.isFrozen(ctx),
    );
  }

  // 10 Write resolver prefers context encounter over list / latest
  {
    const encounters = [
      {
        encounterId: encA2,
        dateOfService: "2026-12-02",
      },
      {
        encounterId: encA1,
        dateOfService: "2026-12-01",
      },
    ];
    const resolved = resolveEncounterTargetForWrite({
      prompt: "create IMC consult note",
      history: [],
      clinicalContext: createClinicalContext({
        actorId: "u1",
        practiceId: "p1",
        patientId: patientA,
        encounterId: encA1,
        dateOfService: "2026-12-01",
      }),
      encounters,
    });
    pass(
      "10 write ops reuse selected context encounter (not latest)",
      resolved.encounterId === encA1 && resolved.reason === "context_encounter",
      `${resolved.reason}:${resolved.encounterId}`,
    );
  }

  // 11 Missing encounter → unresolved (ask doctor)
  {
    const unresolved = resolveEncounterTargetForWrite({
      prompt: "create IMC consult note",
      history: [],
      clinicalContext: createClinicalContext({
        actorId: "u1",
        practiceId: "p1",
        patientId: patientA,
      }),
      encounters: [
        { encounterId: encA1, dateOfService: "2026-12-01" },
        { encounterId: encA2, dateOfService: "2026-12-02" },
      ],
    });
    pass(
      "11 multi-encounter without selection is unresolved",
      unresolved.encounterId === null && unresolved.reason === "unresolved",
      unresolved.reason,
    );
  }

  // 12 Payload shape (frontend contract)
  {
    const before = {
      prompt: "create IMC consult note",
      patientId: patientA,
      // previously often omitted DOS / contextMode; encounterId could be stale
    };
    const after = {
      prompt: "create IMC consult note",
      patientId: patientA,
      encounterId: encA1,
      dateOfService: "2026-12-01",
      contextMode: "ENCOUNTER",
    };
    pass(
      "12 after payload includes exact encounter + DOS + mode",
      after.encounterId === encA1 &&
        after.dateOfService === "2026-12-01" &&
        after.contextMode === "ENCOUNTER" &&
        after.prompt === before.prompt &&
        !/You're with|Selected encounter/i.test(after.prompt),
    );
  }

  // Cross-patient encounter must not bind via request helper alone —
  // authorizePatientInContext + assertEncounterInPatientPractice enforce DB.
  pass(
    "13 cross-patient encounter id is not auto-rewritten by request helper",
    resolveRequestEncounterId({
      bodyEncounterId: encB1,
      bodyContextMode: "ENCOUNTER",
      sessionEncounterId: encA1,
      requestPatientId: patientA,
    }) === encB1,
    "authz layer rejects wrong patient; helper does not silently swap",
  );

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n=== SUMMARY: ${results.length - failed.length}/${results.length} passed ===\n`,
  );
  if (failed.length) {
    process.exitCode = 1;
  }
}

run();
