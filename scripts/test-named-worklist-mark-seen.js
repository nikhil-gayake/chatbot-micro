/**
 * Regression: named mark-seen must target worklist encounter, not sticky context.
 *
 * Reproduction:
 *   Worklist has Matthew Clark (Completed) + Jennifer Robinson (Not Seen).
 *   Sticky context = Matthew's encounter.
 *   Prompt: "Can you mark Jennifer Robinson as seen?"
 *   Must resolve to Jennifer's encounter id — never Matthew's.
 *
 * Usage: node scripts/test-named-worklist-mark-seen.js
 */
require("dotenv").config();

const {
  extractPatientQueryDeterministic,
} = require("../utils/patientSearch");
const {
  resolveEncounterTarget,
  detectSeenUnseenIntent,
} = require("../services/actions/encounterTargetResolver");
const {
  resolveNamedWorklistTarget,
  matchNamedPatientInWorklistItems,
  parseWorklistItemsFromHistory,
  namesMatch,
  compactWorklistItems,
} = require("../services/actions/namedWorklistTargetResolver");
const {
  buildCollectionRef,
} = require("../services/practiceWorklistService");
const {
  isCurrentlySeen,
} = require("../services/actions/encounterSeenAction");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const matthewId = "d3c6c77d-45ce-48c2-98af-48f07f3082b4";
const jenniferId = "14514f76-9dec-4d1d-9a3e-d4cdb0cf39c4";
const matthewPatient = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const jenniferPatient = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const worklistRows = [
  {
    encounterId: matthewId,
    patientId: matthewPatient,
    patientName: "Matthew Clark",
    mrn: "MRN00123470",
    dateOfService: "2026-12-01",
    visitStatus: "Completed",
  },
  {
    encounterId: jenniferId,
    patientId: jenniferPatient,
    patientName: "Jennifer Robinson",
    mrn: "MRN00123499",
    dateOfService: "2026-12-01",
    visitStatus: "Not Seen",
  },
];

const collectionRef = buildCollectionRef({
  filters: { dos: "2026-12-01", seen: "any" },
  encounterIds: worklistRows.map((r) => r.encounterId),
  total: 28,
  practiceId: "pppppppp-pppp-4ppp-8ppp-pppppppppppp",
  contextEpoch: 1,
  items: worklistRows,
});

const stickyContext = {
  actorId: "u1",
  practiceId: "pppppppp-pppp-4ppp-8ppp-pppppppppppp",
  patientId: matthewPatient,
  encounterId: matthewId,
};

const prompt = "Can you mark Jennifer Robinson as seen?";

function run() {
  console.log("\n=== Named worklist mark-seen regression ===\n");

  {
    const extracted = extractPatientQueryDeterministic(prompt);
    pass(
      "1 extract First Last from mark-seen prompt",
      extracted.name === "Robinson, Jennifer",
      JSON.stringify(extracted),
    );
  }

  {
    pass(
      "2 detect mark-seen intent",
      detectSeenUnseenIntent(prompt)?.seen === true,
    );
  }

  {
    pass(
      "3 collectionRef persists identity items",
      Array.isArray(collectionRef.items) &&
        collectionRef.items.length === 2 &&
        collectionRef.items.some((i) => i.encounterId === jenniferId),
    );
  }

  {
    const named = resolveNamedWorklistTarget({
      prompt,
      history: [],
      collectionRef,
      clinicalContext: stickyContext,
    });
    pass(
      "4 named worklist resolves Jennifer (not Matthew)",
      named.status === "worklist_unique" &&
        named.encounterId === jenniferId &&
        named.patientId === jenniferPatient,
      `${named.status}:${named.encounterId}`,
    );
  }

  {
    const resolved = resolveEncounterTarget({
      prompt,
      history: [],
      clinicalContext: stickyContext,
      encounters: [
        {
          encounterId: matthewId,
          dateOfService: "2026-12-01",
          visitStatus: "Completed",
        },
      ],
      collectionRef,
    });
    pass(
      "5 resolveEncounterTarget prefers named worklist over sticky",
      resolved.encounterId === jenniferId &&
        resolved.reason === "named_worklist_patient",
      `${resolved.reason}:${resolved.encounterId}`,
    );
  }

  {
    // BEFORE fix: sticky context_encounter would win
    const beforeWouldBe = matthewId;
    const after = resolveEncounterTarget({
      prompt,
      clinicalContext: stickyContext,
      encounters: [],
      collectionRef,
    }).encounterId;
    pass(
      "6 before/after target ids",
      beforeWouldBe === matthewId && after === jenniferId,
      `before=${beforeWouldBe} after=${after}`,
    );
  }

  {
    const history = [
      {
        role: "assistant",
        content: [
          "Found 28 matching encounters (date 2026-12-01).",
          "1. Matthew Clark (MRN MRN00123470) — DOS 2026-12-01 — Unassigned — Completed",
          `   Encounter ID: ${matthewId}`,
          "2. Jennifer Robinson (MRN MRN00123499) — DOS 2026-12-01 — Unassigned — Not Seen",
          `   Encounter ID: ${jenniferId}`,
        ].join("\n"),
      },
    ];
    const fromHistory = parseWorklistItemsFromHistory(history);
    pass(
      "7 history parser recovers Jennifer encounter",
      fromHistory.some((i) => i.encounterId === jenniferId),
      `count=${fromHistory.length}`,
    );

    const resolvedHist = resolveEncounterTarget({
      prompt,
      history,
      clinicalContext: stickyContext,
      encounters: [],
      collectionRef: null,
    });
    pass(
      "8 history fallback still beats sticky Matthew",
      resolvedHist.encounterId === jenniferId,
      `${resolvedHist.reason}:${resolvedHist.encounterId}`,
    );
  }

  {
    const twoJennifer = [
      ...worklistRows,
      {
        encounterId: "99999999-9999-4999-8999-999999999999",
        patientId: jenniferPatient,
        patientName: "Jennifer Robinson",
        mrn: "MRN00123499",
        dateOfService: "2026-11-30",
        visitStatus: "Not Seen",
      },
    ];
    const amb = matchNamedPatientInWorklistItems(
      compactWorklistItems(twoJennifer),
      { name: "Robinson, Jennifer" },
    );
    pass(
      "9 multiple Jennifer encounters → ambiguous",
      amb.status === "ambiguous" && amb.matches.length === 2,
      amb.status,
    );
  }

  {
    const resolvedMissing = resolveEncounterTarget({
      prompt: "Can you mark Not In List as seen?",
      clinicalContext: stickyContext,
      encounters: [
        {
          encounterId: matthewId,
          dateOfService: "2026-12-01",
          visitStatus: "Completed",
        },
      ],
      collectionRef,
    });
    pass(
      "10 named patient not in worklist does not use sticky",
      resolvedMissing.encounterId == null &&
        (resolvedMissing.reason === "named_patient_not_in_worklist" ||
          resolvedMissing.reason === "named_conflicts_sticky_context"),
      resolvedMissing.reason,
    );
  }

  {
    // Part B: visit_status drives mark-seen; is_not_seen is separate
    pass(
      "11 Completed visit_status is currently seen",
      isCurrentlySeen({ visit_status: "Completed", is_not_seen: true }) ===
        true,
    );
    pass(
      "12 Not Seen visit_status is not currently seen even if is_not_seen false",
      isCurrentlySeen({ visit_status: "Not Seen", is_not_seen: false }) ===
        false,
    );
  }

  {
    pass(
      "13 namesMatch Last, First ↔ First Last",
      namesMatch("Robinson, Jennifer", "Jennifer Robinson") &&
        namesMatch("Matthew Clark", "Clark, Matthew"),
    );
  }

  {
    // Sticky follow-up without a name still uses context
    const stickyFollowUp = resolveEncounterTarget({
      prompt: "mark this as seen",
      clinicalContext: stickyContext,
      encounters: [],
      collectionRef,
    });
    pass(
      "14 unnamed follow-up may use sticky context",
      stickyFollowUp.encounterId === matthewId &&
        stickyFollowUp.reason === "context_encounter",
      stickyFollowUp.reason,
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n=== SUMMARY: ${results.length - failed.length}/${results.length} passed ===\n`,
  );
  if (failed.length) process.exitCode = 1;
}

run();
