require("dotenv").config();

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  isConflictSensitiveClinicalQuestion,
  extractConditionQueryTerm,
  detectConflictSignals,
  runClinicalEvidencePreflight,
  seedConversationWithPreflight,
  preflightGuidanceBlock,
} = require("../services/clinicalEvidencePreflight");
const { MENTION_CONTEXT } = require("../services/clinicalMentionContext");
const {
  installSyntheticBackend,
  uninstallSyntheticBackend,
  createCountingPool,
} = require("./lib/phase10SyntheticBackend");
const { createClinicalContext } = require("../services/clinicalContextService");

test("conflict-sensitive detection covers diagnosis/history but skips med-list asks", () => {
  assert.equal(
    isConflictSensitiveClinicalQuestion("Does this patient have diabetes?"),
    true,
  );
  assert.equal(
    isConflictSensitiveClinicalQuestion("What is the medical history?"),
    true,
  );
  assert.equal(
    isConflictSensitiveClinicalQuestion("What medications are documented?"),
    false,
  );
});

test("condition term extraction prefers clinical lexicon roots", () => {
  assert.equal(extractConditionQueryTerm("Does this patient have diabetes?"), "diabetes");
  assert.equal(extractConditionQueryTerm("Does the patient have a headache?"), "headache");
});

test("multi-condition extraction returns all lexicon roots", () => {
  const {
    extractConditionQueryTerms,
    resolveConditionTermsFromHistory,
  } = require("../services/clinicalEvidencePreflight");
  assert.deepEqual(
    extractConditionQueryTerms("Does the patient have diabetes or hypertension?").sort(),
    ["diabetes", "hypertension"],
  );
  assert.deepEqual(
    extractConditionQueryTerms("Does the patient have headaches?"),
    ["headache"],
  );
  const resolved = resolveConditionTermsFromHistory("Has it been ruled out?", [
    { role: "user", content: "Does this patient have diabetes?" },
  ]);
  assert.deepEqual(resolved.terms, ["diabetes"]);
  assert.equal(resolved.fromHistory, true);
  const ambiguous = resolveConditionTermsFromHistory("And the other condition?", [
    { role: "user", content: "Does the patient have diabetes or hypertension?" },
  ]);
  assert.equal(ambiguous.ambiguous, true);
  assert.deepEqual(ambiguous.terms, []);
});

test("conflict signals flag affirming vs denial without resolving", () => {
  const signals = detectConflictSignals({
    term: "diabetes",
    diagnosisItems: [{
      noteId: "a",
      mentionContext: MENTION_CONTEXT.CONFIRMED,
      dateOfService: "2026-01-15",
    }],
    keywordHits: [{
      noteId: "b",
      mentionContext: MENTION_CONTEXT.EXPLICITLY_DENIED,
      dateOfService: "2026-01-15",
    }],
  });
  assert.ok(signals.some((item) => item.type === "affirming_vs_nonaffirming"));
  assert.ok(!/resolve|prefer the newer|override/i.test(JSON.stringify(signals)));
});

test("preflight retrieves diagnoses and keyword hits via existing tools", async () => {
  const scope = {
    practiceId: "a1000000-0000-4000-8000-000000000001",
    patientId: "b2000000-0000-4000-8000-000000000002",
  };
  installSyntheticBackend(
    [
      {
        noteId: "note-dm-confirmed",
        evidenceId: "clinical_note:note-dm-confirmed",
        dateOfService: "2026-01-15",
        passageText: "Assessment:\nType 2 diabetes mellitus, controlled on metformin.",
      },
      {
        noteId: "note-dm-denied",
        evidenceId: "clinical_note:note-dm-denied",
        dateOfService: "2026-01-15",
        passageText: "Review of systems:\nPatient denies diabetes. No polyuria or polydipsia.",
      },
    ],
    scope,
  );
  try {
    const clinicalContext = createClinicalContext({
      actorId: "c3000000-0000-4000-8000-000000000003",
      practiceId: scope.practiceId,
      patientId: scope.patientId,
      encounterId: null,
      epoch: 1,
    });
    const preflight = await runClinicalEvidencePreflight({
      query: "Does this patient have diabetes?",
      clinicalContext,
      pool: createCountingPool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
    });
    assert.equal(preflight.enabled, true);
    assert.equal(preflight.term, "diabetes");
    assert.ok(preflight.diagnosisItems.some((item) => item.noteId === "note-dm-confirmed"));
    assert.ok(preflight.keywordHits.some((item) => item.noteId === "note-dm-denied"));
    assert.ok(preflight.keywordHits.some((item) => item.mentionContext === MENTION_CONTEXT.EXPLICITLY_DENIED));
    assert.ok(preflight.conflictSignals.length >= 1);

    const seeded = seedConversationWithPreflight(
      [{ role: "user", parts: [{ text: "q" }] }],
      preflight,
    );
    assert.equal(seeded.length, 3);
    assert.equal(seeded[1].role, "model");
    assert.equal(seeded[2].role, "user");
    assert.ok(
      seeded[2].parts.some((part) => part.functionResponse?.name === "search_clinical_notes_keyword"),
    );
  } finally {
    uninstallSyntheticBackend();
  }
});

test("preflight guidance block describes conflict signals without resolving them", () => {
  const block = preflightGuidanceBlock({
    enabled: true,
    term: "diabetes",
    diagnosisItems: [{ noteId: "a" }],
    keywordHits: [{ noteId: "b" }],
    conflictSignals: [{
      type: "affirming_vs_nonaffirming",
      guidance: "Report the conflict with citations; do not collapse.",
    }],
  });
  assert.match(block, /ORCHESTRATOR PREFLIGHT/i);
  assert.match(block, /affirming_vs_nonaffirming/);
  assert.match(block, /do not invent a resolution|do not collapse/i);
});

test("cleanup owned redis/db handles", async () => {
  const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
  await closeOwnedTestResources();
});
