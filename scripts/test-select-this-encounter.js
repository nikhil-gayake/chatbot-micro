/**
 * "Select this encounter" must bind session ENCOUNTER context — never
 * ActionGateway / WORKFLOW_ACTION write refuse / practice-wide worklist.
 *
 * Usage:
 *   node scripts/test-select-this-encounter.js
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
  detectSelectEncounterIntent,
  resolveReferencedEncounterCandidate,
  resolvePatientEncounterByDos,
  extractDates,
  isExplicitPracticeWideDosListPrompt,
} = require("../services/actions/encounterTargetResolver");
const {
  parseWorklistDateExpression,
} = require("../services/practiceWorklistService");
const {
  classifyIntentDeterministic,
  buildWorkflowActionResponse,
  INTENTS,
} = require("../router/questionRouter");
const {
  deriveSessionContext,
  SESSION_CONTEXTS,
} = require("../services/sessionContextService");
const {
  formatEncounterSelectionConfirmation,
} = require("../controllers/aiController");
const {
  detectPracticeWorklistIntent,
  isPatientScopedEncounterListPrompt,
} = require("../services/practiceWorklistService");

const madisonId = "1ea9a716-8e36-4248-b5e7-e6984d13adac";
const encounterDec1 = "3e82bdba-4b09-4ef7-8805-5728cf85a62d";
const encounterNov30 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherPracticeEncounter = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const uniqueResolutionHistory = [
  {
    role: "user",
    content: "patient Madison Hill DOS 2026-12-01",
  },
  {
    role: "assistant",
    content: [
      "Patient: Madison Hill",
      "MRN: MRN00234574",
      "DOS: 2026-12-01",
      "Provider: Vaishnavi Lad",
      "Status: Not Seen",
      `Encounter ID: ${encounterDec1}`,
    ].join("\n"),
  },
];

const multiEncounterCollection = {
  kind: "encounters",
  patientId: madisonId,
  items: [
    {
      encounterId: encounterDec1,
      patientId: madisonId,
      dateOfService: "2026-12-01",
      visitStatus: "Not Seen",
      providerName: "Vaishnavi Lad",
      mrn: "MRN00234574",
    },
    {
      encounterId: encounterNov30,
      patientId: madisonId,
      dateOfService: "2026-11-30",
      visitStatus: "Completed",
      providerName: "Other",
      mrn: "MRN00234574",
    },
  ],
};

async function main() {
  // 1) Patient encounter list → select this encounter (unique history wins)
  const phrases = [
    "select this encounter",
    "Select this one",
    "Use this encounter",
    "Work with this encounter",
    "Open this encounter in Tia",
    "select the encounter for this DOS",
    "select the previously found encounter",
    "select DOS 2026-12-01",
    "select DOS 30-12-2026",
  ];
  for (const p of phrases) {
    const det = detectSelectEncounterIntent(p);
    pass(
      `1 detect: "${p}"`,
      Boolean(det?.matched),
      JSON.stringify(det),
    );
  }

  const dosIso = detectSelectEncounterIntent("select DOS 2026-12-01");
  const dosDmy = detectSelectEncounterIntent("select DOS 30-12-2026");
  pass(
    "1b select DOS ISO → mode dos 2026-12-01",
    dosIso?.mode === "dos" && dosIso?.dos === "2026-12-01",
    JSON.stringify(dosIso),
  );
  pass(
    "1c select DOS 30-12-2026 → mode dos 2026-12-30 (not ignored)",
    dosDmy?.mode === "dos" && dosDmy?.dos === "2026-12-30",
    JSON.stringify(dosDmy),
  );

  // 2) Patient name + DOS unique resolution → select uses that ID
  const ref2 = resolveReferencedEncounterCandidate({
    history: uniqueResolutionHistory,
    collectionRef: multiEncounterCollection,
    lastResolvedEncounter: null,
    activePatientId: madisonId,
  });
  pass(
    "2 unique patient+DOS history wins over multi worklist collection",
    ref2.status === "unique" && ref2.encounterId === encounterDec1,
    JSON.stringify(ref2),
  );

  // 3) Multiple encounters same DOS / multi collection without unique history → ask
  const ref3 = resolveReferencedEncounterCandidate({
    history: [
      {
        role: "assistant",
        content: [
          `Encounter ID: ${encounterDec1}`,
          `Encounter ID: ${encounterNov30}`,
        ].join("\n"),
      },
    ],
    collectionRef: multiEncounterCollection,
    activePatientId: madisonId,
  });
  pass(
    "3 multi encounters → ambiguous (no silent first pick)",
    ref3.status === "ambiguous",
    JSON.stringify(ref3),
  );

  // 4) No previous worklist / history → none
  const ref4 = resolveReferencedEncounterCandidate({
    history: [],
    collectionRef: null,
    lastResolvedEncounter: null,
    activePatientId: madisonId,
  });
  pass(
    "4 no prior result → none (ask which encounter)",
    ref4.status === "none",
  );

  // 5) lastResolvedEncounter preferred
  const ref5 = resolveReferencedEncounterCandidate({
    history: [],
    collectionRef: multiEncounterCollection,
    lastResolvedEncounter: {
      encounterId: encounterDec1,
      patientId: madisonId,
      dateOfService: "2026-12-01",
    },
    activePatientId: madisonId,
  });
  pass(
    "5 lastResolvedEncounter preferred for select this encounter",
    ref5.status === "unique" && ref5.encounterId === encounterDec1,
  );

  // 6) Intent classification: CLINICAL_QA, not WORKFLOW_ACTION
  const beforeIntent = "WORKFLOW_ACTION (Gemini misroute → write refuse)";
  const afterCls = classifyIntentDeterministic("select this encounter");
  pass(
    "6 intent after: CLINICAL_QA (not WORKFLOW_ACTION)",
    afterCls.intent === INTENTS.CLINICAL_QA &&
      /encounter context selection/i.test(afterCls.reason || ""),
    JSON.stringify(afterCls),
  );

  // 7) Must not produce clinical write refuse text for select phrasing
  const refuse = buildWorkflowActionResponse({
    intent: INTENTS.WORKFLOW_ACTION,
    methodName: null,
  });
  pass(
    "7 write-refuse text is the prior bug surface",
    /clinical workflow action/i.test(refuse) &&
      /cannot execute chart changes/i.test(refuse),
  );
  pass(
    "7b select this encounter is not WORKFLOW_ACTION",
    afterCls.intent !== INTENTS.WORKFLOW_ACTION &&
      afterCls.methodName == null,
  );

  // 8) Confirmation format
  const conf = formatEncounterSelectionConfirmation({
    patientLabel: "Madison Hill",
    mrn: "MRN00234574",
    encounterId: encounterDec1,
    dos: "2026-12-01",
    visitStatus: "Not Seen",
    providerName: "Vaishnavi Lad",
  });
  pass(
    "8 confirmation uses validated DOS + patient",
    /Selected encounter for Madison Hill/.test(conf) &&
      /MRN: MRN00234574/.test(conf) &&
      /DOS: 2026-12-01/.test(conf) &&
      /Provider: Vaishnavi Lad/.test(conf) &&
      /Status: Not Seen/.test(conf) &&
      /Tia is now working with this encounter/.test(conf),
    conf,
  );

  // Daniel Green reproduction IDs
  const danielEncounter = "a1855ce8-6753-48e9-bedb-31cf5cfd43c3";
  const danielHistory = [
    {
      role: "assistant",
      content: [
        "Found 1 matching encounter (this patient, date 2026-12-01).",
        "1. Daniel Green (MRN MRN00234573) — DOS 2026-12-01 — Vaishnavi Lad — Not Seen",
        `   Encounter ID: ${danielEncounter}`,
      ].join("\n"),
    },
  ];
  const refDaniel = resolveReferencedEncounterCandidate({
    history: danielHistory,
    collectionRef: {
      kind: "PRACTICE_WORKLIST",
      items: [
        {
          encounterId: danielEncounter,
          patientId: "daniel-patient-id",
          dateOfService: "2026-12-01",
        },
      ],
    },
    activePatientId: "daniel-patient-id",
  });
  pass(
    "8b Daniel Green unique DOS card → exact encounter ID",
    refDaniel.status === "unique" &&
      refDaniel.encounterId === danielEncounter,
    JSON.stringify(refDaniel),
  );

  // DOS parsing matrix
  const dateCases = [
    ["2026-12-01", "2026-12-01"],
    ["01/12/2026", null], // ambiguous MDY/DMY → ask, do not invent
    ["12/01/2026", null], // ambiguous
    ["01-12-2026", null], // ambiguous
    ["12-01-2026", null], // ambiguous
    ["30-12-2026", "2026-12-30"], // unambiguous DMY
    ["30/12/2026", "2026-12-30"],
  ];
  for (const [raw, expected] of dateCases) {
    if (expected) {
      const extracted = extractDates(`select DOS ${raw}`);
      const parsed = parseWorklistDateExpression(`select DOS ${raw}`);
      pass(
        `dos parse "${raw}" → ${expected}`,
        extracted[0] === expected || parsed.dos === expected,
        JSON.stringify({ extracted, parsed }),
      );
    } else {
      const p = parseWorklistDateExpression(`select DOS ${raw}`);
      pass(
        `dos parse "${raw}" → clarify (no silent invent)`,
        p.status === "ambiguous" || p.status === "invalid",
        JSON.stringify(p),
      );
    }
  }

  // No matches for valid date with no encounter — never unrestricted list
  const noMatch = resolvePatientEncounterByDos({
    encounters: [
      {
        encounterId: danielEncounter,
        dateOfService: "2026-12-01",
      },
    ],
    dos: "2026-12-30",
    patientLabel: "Daniel Green",
  });
  pass(
    "no encounter on 2026-12-30 → none (not all encounters)",
    noMatch.status === "none" &&
      /No encounters found for Daniel Green on 2026-12-30/i.test(
        noMatch.message || "",
      ),
    JSON.stringify(noMatch),
  );

  const uniqueBind = resolvePatientEncounterByDos({
    encounters: [
      {
        encounterId: danielEncounter,
        dateOfService: "2026-12-01",
        visitStatus: "Not Seen",
        providerName: "Vaishnavi Lad",
      },
    ],
    dos: "2026-12-01",
    patientLabel: "Daniel Green",
  });
  pass(
    "select DOS 2026-12-01 → unique Daniel encounter",
    uniqueBind.status === "unique" &&
      uniqueBind.encounterId === danielEncounter,
    JSON.stringify(uniqueBind),
  );

  // 9) Session context before/after
  const beforeCtx = {
    patientId: madisonId,
    encounterId: null,
    practiceId: "practice-1",
    dateOfService: null,
    contextMode: SESSION_CONTEXTS.PATIENT,
  };
  const afterCtx = {
    patientId: madisonId,
    encounterId: encounterDec1,
    practiceId: "practice-1",
    dateOfService: "2026-12-01",
    contextMode: deriveSessionContext({
      patientId: madisonId,
      encounterId: encounterDec1,
    }),
  };
  pass(
    "9 session context → ENCOUNTER after selection",
    beforeCtx.contextMode === SESSION_CONTEXTS.PATIENT &&
      afterCtx.contextMode === SESSION_CONTEXTS.ENCOUNTER &&
      afterCtx.encounterId === encounterDec1,
    JSON.stringify({ beforeCtx, afterCtx }),
  );

  // 10) Selection must not look like practice-wide worklist
  pass(
    "10 select this encounter is not practice worklist",
    detectPracticeWorklistIntent("select this encounter") == null &&
      !isExplicitPracticeWideDosListPrompt("select this encounter") &&
      detectSelectEncounterIntent("select this encounter")?.matched === true,
  );

  // 11) Explicit practice-wide still works; patient list stays scoped
  pass(
    "11a show all patients for DOS → practice worklist",
    Boolean(
      detectPracticeWorklistIntent("Show all patients for DOS 2026-12-01"),
    ) &&
      detectSelectEncounterIntent("Show all patients for DOS 2026-12-01") ==
        null,
  );
  pass(
    "11b show encounters for this patient → patient-scoped",
    isPatientScopedEncounterListPrompt("Show encounters for this patient") ===
      true,
  );

  // 12) Switch patient invalidates cross-patient lastResolved preference
  const ref12 = resolveReferencedEncounterCandidate({
    history: [],
    collectionRef: null,
    lastResolvedEncounter: {
      encounterId: otherPracticeEncounter,
      patientId: "other-patient-id",
      dateOfService: "2026-12-01",
    },
    activePatientId: madisonId,
  });
  pass(
    "12 other-patient lastResolved rejected for active patient",
    ref12.status === "none" ||
      (ref12.status === "unique" &&
        ref12.encounterId !== otherPracticeEncounter),
    JSON.stringify(ref12),
  );

  // Named phrasing
  const named = detectSelectEncounterIntent(
    "Use Madison Hill's encounter from December 1",
  );
  pass(
    "extra named patient+encounter phrasing detected",
    Boolean(named?.matched) && named.mode === "named",
    JSON.stringify(named),
  );

  console.log("\n--- Report ---");
  console.log(
    JSON.stringify(
      {
        rootCause:
          "Gemini/rules classified 'select this encounter' as WORKFLOW_ACTION with null methodName → buildWorkflowActionResponse refuse (clinical write guard). Encounter selection was not a dedicated context-bind path.",
        intentBefore: beforeIntent,
        intentAfter: afterCls.intent,
        selectedEncounterId: encounterDec1,
        sessionContextBefore: beforeCtx,
        sessionContextAfter: afterCtx,
      },
      null,
      2,
    ),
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
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
