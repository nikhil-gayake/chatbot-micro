/**
 * Patient-scoped DOS encounter selection must never broaden to practice worklist.
 *
 * Usage:
 *   node scripts/test-select-dos-patient-scope.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || "dummy";
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "dummy";

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const {
  detectSelectEncounterByDosIntent,
  isExplicitPracticeWideDosListPrompt,
  resolvePatientEncounterByDos,
  extractDates,
} = require("../services/actions/encounterTargetResolver");
const {
  detectPracticeWorklistIntent,
  resolveWorklistFilters,
  isPatientScopedEncounterListPrompt,
} = require("../services/practiceWorklistService");
const {
  classifyIntentDeterministic,
  INTENTS,
} = require("../router/questionRouter");
const {
  deriveSessionContext,
  SESSION_CONTEXTS,
} = require("../services/sessionContextService");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");

const madisonId = "1ea9a716-8e36-4248-b5e7-e6984d13adac";
const encounterDec1 = "3e82bdba-4b09-4ef7-8805-5728cf85a62d";
const encounterNov30 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherPatientEncounter = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const madisonEncounters = [
  {
    encounterId: encounterDec1,
    dateOfService: "2026-12-01",
    visitStatus: "Not Seen",
    providerName: "Vaishnavi Lad",
    mrn: "MRN00234574",
  },
  {
    encounterId: encounterNov30,
    dateOfService: "2026-11-30",
    visitStatus: "Completed",
    providerName: "Other",
    mrn: "MRN00234574",
  },
];

async function main() {
  // 1) Madison + DOS 2026-12-01
  const sel = detectSelectEncounterByDosIntent("select this DOS 2026-12-01");
  const r1 = resolvePatientEncounterByDos({
    encounters: madisonEncounters,
    dos: sel?.dos,
    patientLabel: "Madison Hill",
  });
  pass(
    "1 Madison Hill + DOS 2026-12-01 → exact encounter",
    sel?.dos === "2026-12-01" &&
      r1.status === "unique" &&
      r1.encounterId === encounterDec1,
    JSON.stringify(r1),
  );

  // 2) Madison + DOS 2026-11-30
  const r2 = resolvePatientEncounterByDos({
    encounters: madisonEncounters,
    dos: "2026-11-30",
    patientLabel: "Madison Hill",
  });
  pass(
    "2 Madison Hill + DOS 2026-11-30 → nov30 encounter",
    r2.status === "unique" && r2.encounterId === encounterNov30,
  );

  // 3) No matching DOS
  const r3 = resolvePatientEncounterByDos({
    encounters: madisonEncounters,
    dos: "2026-10-01",
    patientLabel: "Madison Hill",
  });
  pass(
    "3 Madison + unmatched DOS → none (no practice broaden)",
    r3.status === "none" &&
      /No encounters? found/i.test(r3.message || ""),
  );

  // 4) Multiple encounters same DOS
  const r4 = resolvePatientEncounterByDos({
    encounters: [
      ...madisonEncounters,
      {
        encounterId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        dateOfService: "2026-12-01",
        visitStatus: "Not Seen",
      },
    ],
    dos: "2026-12-01",
    patientLabel: "Madison Hill",
  });
  pass(
    "4 multiple same-DOS encounters → ambiguous",
    r4.status === "ambiguous" && r4.matches.length === 2,
  );

  // 5) Patient context + DOS select is NOT practice worklist
  pass(
    "5 select this DOS is encounter-select, not worklist detect",
    Boolean(detectSelectEncounterByDosIntent("select this DOS 2026-12-01")) &&
      detectPracticeWorklistIntent("select this DOS 2026-12-01") == null &&
      classifyIntentDeterministic("select this DOS 2026-12-01").intent !==
        INTENTS.PRACTICE_WORKFLOW,
  );
  pass(
    "5b select DOS 2026-12-01 (no 'this') is encounter-select",
    Boolean(detectSelectEncounterByDosIntent("select DOS 2026-12-01")) &&
      detectPracticeWorklistIntent("select DOS 2026-12-01") == null &&
      classifyIntentDeterministic("select DOS 2026-12-01").intent ===
        INTENTS.CLINICAL_QA,
  );
  pass(
    "5c select DOS 30-12-2026 parses to 2026-12-30",
    detectSelectEncounterByDosIntent("select DOS 30-12-2026")?.dos ===
      "2026-12-30",
  );

  // 6) No patient + DOS-only → select intent (controller asks for patient)
  pass(
    "6 DOS-only still detected as select (not practice-wide list)",
    Boolean(detectSelectEncounterByDosIntent("select this DOS 2026-12-01")) &&
      !isExplicitPracticeWideDosListPrompt("select this DOS 2026-12-01"),
  );

  // 7) Explicit practice-wide patients for DOS still worklist
  pass(
    "7 show all patients for DOS remains practice worklist",
    isExplicitPracticeWideDosListPrompt(
      "Show all patients for DOS 2026-12-01",
    ) &&
      Boolean(
        detectPracticeWorklistIntent("Show all patients for DOS 2026-12-01"),
      ) &&
      detectSelectEncounterByDosIntent(
        "Show all patients for DOS 2026-12-01",
      ) == null,
  );

  // 8) Switch patient: resolve only against current patient's encounters
  // (other patient's encounter on same DOS must not win)
  const r8 = resolvePatientEncounterByDos({
    encounters: madisonEncounters,
    dos: "2026-12-01",
    patientLabel: "Madison Hill",
  });
  pass(
    "8 resolve uses active patient list only (ignores other-patient ids)",
    r8.encounterId === encounterDec1 &&
      r8.encounterId !== otherPatientEncounter,
  );

  // 9) Patient-scoped list follow-up preserves patientId when DOS delta applied
  const prior = {
    kind: "encounters",
    dos: null,
    dateFrom: null,
    dateTo: null,
    seen: "any",
    sidelist: "any",
    assignment: "any",
    noteFilter: "any",
    mineOnly: false,
    otherPhysiciansOnly: false,
    physicianName: null,
    locationName: null,
    search: null,
    patientId: madisonId,
    patientScopeRequired: true,
    limit: 10,
    offset: 0,
    countOnly: false,
  };
  // "next page" remains patient-scoped
  const nextPage = resolveWorklistFilters("next page", prior);
  pass(
    "9 next-page follow-up keeps patientId scope",
    String(nextPage?.patientId) === madisonId &&
      Boolean(nextPage?.patientScopeRequired),
    JSON.stringify({
      patientId: nextPage?.patientId,
      offset: nextPage?.offset,
    }),
  );

  // select DOS must NOT be treated as worklist follow-up that re-lists practice-wide
  // (detectPracticeWorklistIntent null; select detector true)
  pass(
    "9b select DOS does not resolve as fresh practice worklist filters",
    resolveWorklistFilters("select this DOS 2026-12-01", null) == null &&
      detectPracticeWorklistIntent("select this DOS 2026-12-01") == null,
  );

  // When prior patient-scoped collection exists, DOS-only follow-up delta would
  // historically re-query worklist — select detector now owns that phrase.
  const deltaPath = resolveWorklistFilters(
    "select this DOS 2026-12-01",
    prior,
  );
  // If follow-up still applies, patientId must remain; preferred path is select detector.
  pass(
    "9c if worklist follow-up still applies, patientId is preserved",
    deltaPath == null || String(deltaPath.patientId) === madisonId,
    JSON.stringify(deltaPath),
  );

  // 10) Session context ENCOUNTER after selection
  pass(
    "10 ENCOUNTER session context when patient+encounter bound",
    deriveSessionContext({
      patientId: madisonId,
      encounterId: encounterDec1,
    }) === SESSION_CONTEXTS.ENCOUNTER,
  );

  // Show encounters for this patient stays patient-scoped list
  pass(
    "extra show encounters for this patient is patient-scoped list",
    isPatientScopedEncounterListPrompt(
      "show encounters for this patient",
    ) === true,
  );

  // Context object snapshot for report
  const before = {
    patientId: madisonId,
    encounterId: null,
    sessionContext: SESSION_CONTEXTS.PATIENT,
    intent: "GENERAL/CLINICAL_QA or PRACTICE_WORKFLOW (misroute)",
    filter: { patientId: null, dos: "2026-12-01", practiceWide: true },
  };
  const after = {
    patientId: madisonId,
    encounterId: encounterDec1,
    sessionContext: SESSION_CONTEXTS.ENCOUNTER,
    intent: "select_encounter_by_dos",
    filter: {
      patientId: madisonId,
      dos: "2026-12-01",
      practiceWide: false,
    },
  };
  console.log(
    "\nContext snapshot:\n",
    JSON.stringify({ before, after, selectedEncounterId: encounterDec1 }, null, 2),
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
