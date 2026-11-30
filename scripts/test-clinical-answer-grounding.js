require("dotenv").config();
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  classifyClinicalMentionContext,
  answerViolatesMentionContext,
  annotatePassageMentionContext,
  MENTION_CONTEXT,
} = require("../services/clinicalMentionContext");
const {
  expandOneToken,
  tokenizeForSearch,
  searchExpansionFor,
  segmentByLexicon,
} = require("../services/bm25/clinicalSearchText");
const {
  passagesFromEvidence,
} = require("../services/bm25/clinicalPassageExtractor");
const {
  rankPassages,
} = require("../services/bm25/clinicalBm25SearchService");
const {
  buildToolSystemPreamble,
  runToolCallingLoop,
} = require("../services/geminiToolLoop");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  registerTool,
  clearRegistryForTests,
} = require("../services/toolRegistry");
const {
  ensureRegistered,
} = require("../services/tools/readOnlyClinicalTools");

const fixturePath = path.join(
  __dirname,
  "fixtures",
  "phase9-clinical-context-cases.json",
);
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

function makePassage(caseItem) {
  return passagesFromEvidence({
    noteId: caseItem.noteId,
    encounterId: `enc-${caseItem.noteId}`,
    evidenceId: caseItem.evidenceId,
    noteStatus: "Final",
    dateOfService: "2026-01-15",
    originalTranscript: caseItem.passageText,
    generatedSummary: "",
  })[0];
}

function precisionAt(ranked, relevantIds, k) {
  const top = ranked.slice(0, k);
  if (!top.length) return 0;
  return top.filter((item) => relevantIds.has(item.noteId)).length / top.length;
}

function recallAt(ranked, relevantIds, k) {
  if (!relevantIds.size) return 1;
  const found = new Set(ranked.slice(0, k).map((item) => item.noteId));
  let hits = 0;
  for (const id of relevantIds) if (found.has(id)) hits += 1;
  return hits / relevantIds.size;
}

function mrr(ranked, relevantIds) {
  const index = ranked.findIndex((item) => relevantIds.has(item.noteId));
  return index < 0 ? 0 : 1 / (index + 1);
}

test("fixture labels classify clinical meaning separately from search hits", () => {
  for (const item of fixture.cases) {
    const label = classifyClinicalMentionContext(item.passageText, item.term);
    assert.equal(label, item.expectedLabel, item.id);
    for (const related of item.relatedTerms || []) {
      assert.equal(
        classifyClinicalMentionContext(item.passageText, related.term),
        related.expectedLabel,
        `${item.id}:${related.term}`,
      );
    }
  }
});

test("Phase 8 expansion recovers diabetes without changing passage text or hash", () => {
  const glued = fixture.cases.find((item) => item.id === "dm-concatenated");
  const opaque = fixture.cases.find((item) => item.id === "dm-opaque-negative");
  const pre = fixture.cases.find((item) => item.id === "prediabetes-confirmed");
  const gluedPassage = makePassage(glued);
  const opaquePassage = makePassage(opaque);
  const beforeHash = gluedPassage.contentHash;
  const beforeText = gluedPassage.passageText;

  assert.ok(tokenizeForSearch(glued.passageText).includes("diabetes"));
  assert.ok(gluedPassage.searchExpansion.includes("diabetes"));
  assert.equal(gluedPassage.passageText, beforeText);
  assert.equal(gluedPassage.contentHash, beforeHash);
  assert.ok(tokenizeForSearch(pre.passageText).includes("prediabetes"));
  assert.ok(tokenizeForSearch("prediabetes").includes("diabetes"));
  assert.equal(tokenizeForSearch(opaque.passageText).includes("diabetes"), false);
  assert.deepEqual(rankPassages("diabetes", [opaquePassage]), []);
  assert.equal(segmentByLexicon("diabetesvitamin").join(","), "diabetes,vitamin");
  assert.equal(segmentByLexicon("allergieshistory").join(","), "allergies,history");
});

test("ambiguous lexicon covers stay longest-first and do not invent short crumbs", () => {
  assert.deepEqual(expandOneToken("gram-positive").sort(), [
    "gram-positive",
    "grampositive",
  ]);
  assert.equal(segmentByLexicon("anxietydepression").join(","), "anxiety,depression");
  // Only one greedy full cover is accepted; no alternate clinically misleading cover.
  assert.equal(segmentByLexicon("diabetes"), null);
  assert.equal(searchExpansionFor("assessment").length, 0);
});

test("retrieval metrics on the synthetic fixture set", () => {
  const corpus = fixture.cases.map(makePassage);
  const diabetesRelevant = new Set(
    fixture.cases
      .filter((item) => item.term === "diabetes" && item.expectSearchHit)
      .map((item) => item.noteId),
  );
  const ranked = rankPassages("Does this patient have diabetes?", corpus, { topK: 5 });
  const p5 = precisionAt(ranked, diabetesRelevant, 5);
  const r5 = recallAt(ranked, diabetesRelevant, 5);
  const reciprocal = mrr(ranked, diabetesRelevant);
  assert.ok(p5 > 0, `precision@5=${p5}`);
  assert.ok(r5 > 0, `recall@5=${r5}`);
  assert.ok(reciprocal > 0, `mrr=${reciprocal}`);
  assert.equal(ranked.every((item) => item.noteId && item.evidenceId && item.contentHash), true);
  assert.equal(ranked.some((item) => item.noteId === "note-dm-opaque"), false);

  const headache = rankPassages("headache", corpus, { topK: 5 });
  assert.ok(headache.some((item) => item.noteId === "note-ha-present"));
  assert.ok(headache.some((item) => item.noteId === "note-ha-denied"));

  const unrelated = rankPassages("zebrafish cartilage density", corpus, { topK: 5 });
  assert.deepEqual(unrelated, []);
});

test("unsupported present-tense claims are detected for denied and family-history evidence", () => {
  assert.equal(
    answerViolatesMentionContext(
      "The patient has diabetes.",
      MENTION_CONTEXT.EXPLICITLY_DENIED,
      "diabetes",
    ),
    true,
  );
  assert.equal(
    answerViolatesMentionContext(
      "The note documents that the patient denies diabetes.",
      MENTION_CONTEXT.EXPLICITLY_DENIED,
      "diabetes",
    ),
    false,
  );
  assert.equal(
    answerViolatesMentionContext(
      "The patient has diabetes.",
      MENTION_CONTEXT.FAMILY_HISTORY_ONLY,
      "diabetes",
    ),
    true,
  );
  assert.equal(
    answerViolatesMentionContext(
      "Family history includes diabetes; that is not a patient diagnosis in this note.",
      MENTION_CONTEXT.FAMILY_HISTORY_ONLY,
      "diabetes",
    ),
    false,
  );
  assert.equal(
    answerViolatesMentionContext(
      "The patient has diabetes.",
      MENTION_CONTEXT.INCIDENTAL_MENTION,
      "diabetes",
    ),
    true,
  );
  assert.equal(
    answerViolatesMentionContext(
      "Not enough evidence to confirm diabetes from the retrieved notes.",
      MENTION_CONTEXT.NOT_DOCUMENTED,
      "diabetes",
    ),
    false,
  );
  assert.equal(
    answerViolatesMentionContext(
      "The patient does not have a documented diagnosis of diabetes in the retrieved records. A family history of type 2 diabetes is noted.",
      MENTION_CONTEXT.FAMILY_HISTORY_ONLY,
      "diabetes",
    ),
    false,
  );
  assert.equal(
    answerViolatesMentionContext(
      "The patient does not have a documented diagnosis of diabetes. An incidental mention appears in an interim update.",
      MENTION_CONTEXT.INCIDENTAL_MENTION,
      "diabetes",
    ),
    false,
  );
  assert.equal(
    answerViolatesMentionContext(
      "The patient's mother has type 2 diabetes (note-dm-family, 2026-01-15).",
      MENTION_CONTEXT.FAMILY_HISTORY_ONLY,
      "diabetes",
    ),
    false,
  );
});

test("evidence sent through the tool loop keeps original text, negation, ids, and mentionContext", async () => {
  clearRegistryForTests();
  ensureRegistered();
  registerTool({
    name: "probe_fixture_keyword",
    description: "fixture probe",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      additionalProperties: false,
    },
    validate() {},
    async execute({ args }) {
      const denied = fixture.cases.find((item) => item.id === "dm-denied");
      const family = fixture.cases.find((item) => item.id === "dm-family");
      const concat = fixture.cases.find((item) => item.id === "dm-concatenated");
      return {
        found: true,
        evidenceInterpretation:
          "mentionContext labels how the query term appears in the original passage text.",
        results: [denied, family, concat].map((item) => {
          const passage = makePassage(item);
          return annotatePassageMentionContext({
            score: 1,
            passageText: passage.passageText,
            noteId: passage.noteId,
            evidenceId: passage.evidenceId,
            encounterId: passage.encounterId,
            contentHash: passage.contentHash,
            searchExpansion: passage.searchExpansion,
            algorithm: "okapi_bm25",
          }, args.query);
        }),
      };
    },
  });

  const context = createClinicalContext({
    actorId: "44444444-4444-4444-8444-444444444444",
    practiceId: "11111111-1111-4111-8111-111111111111",
    patientId: "33333333-3333-4333-8333-333333333333",
    encounterId: null,
    epoch: 1,
  });

  let seen;
  const result = await runToolCallingLoop({
    contents: [{ role: "user", parts: [{ text: "Does this patient have diabetes?" }] }],
    clinicalContext: context,
    pool: { execute: async () => [[]] },
    expectedEpoch: 1,
    assertContextActive: async () => ({ ok: true }),
    maxRounds: 1,
    maxCalls: 3,
    generateTurn: async ({ contents, allowTools }) => {
      if (!allowTools || seen) {
        seen = contents;
        const payload = contents[contents.length - 1].parts[0].functionResponse.response.output;
        const texts = payload.results.map((item) => item.passageText).join("\n");
        assert.ok(texts.includes("denies diabetes"));
        assert.ok(texts.includes("Mother with type 2 diabetes"));
        assert.ok(texts.includes("poapre-diabetesvitamin"));
        assert.equal(payload.results[0].mentionContext, MENTION_CONTEXT.EXPLICITLY_DENIED);
        assert.equal(payload.results[1].mentionContext, MENTION_CONTEXT.FAMILY_HISTORY_ONLY);
        assert.equal(payload.results[2].mentionContext, MENTION_CONTEXT.INCIDENTAL_MENTION);
        assert.equal(payload.results.every((item) => item.noteId && item.evidenceId && item.contentHash), true);
        assert.ok(payload.results[2].searchExpansion.includes("diabetes"));
        return {
          text:
            "Retrieved notes mention diabetes in denied, family-history, and incidental contexts. " +
            "There is not enough evidence to confirm diabetes as a current diagnosis. " +
            `Citations: ${payload.results.map((item) => item.noteId).join(", ")}.`,
          functionCalls: [],
        };
      }
      return {
        functionCalls: [
          { id: "c1", name: "probe_fixture_keyword", args: { query: "diabetes" } },
        ],
      };
    },
  });

  assert.equal(/\b(?:has|have|diagnosed with)\b[^.!?\n]{0,40}\bdiabetes\b/i.test(result.text), false);
  assert.ok(/not enough evidence|denied|family-history|incidental/i.test(result.text));
  assert.ok(result.text.includes("note-dm-denied"));
  assert.equal(answerViolatesMentionContext(result.text, MENTION_CONTEXT.EXPLICITLY_DENIED, "diabetes"), false);
  clearRegistryForTests();
  ensureRegistered();
});

test("tool preamble requires clinical-context distinctions and forbids search-token diagnoses", () => {
  const preamble = buildToolSystemPreamble({
    clinicalContext: createClinicalContext({
      actorId: "44444444-4444-4444-8444-444444444444",
      practiceId: "11111111-1111-4111-8111-111111111111",
      patientId: "33333333-3333-4333-8333-333333333333",
      encounterId: null,
      epoch: 1,
    }),
    history: [],
  });
  assert.match(preamble, /keyword hit or search-token expansion is only a mention/i);
  assert.match(preamble, /also run a\s+keyword or hybrid search for the condition term/i);
  assert.match(preamble, /family history only/i);
  assert.match(preamble, /explicitly denied/i);
  assert.match(preamble, /screening or monitoring/i);
  assert.match(preamble, /If evidence is insufficient, abstain/i);
  assert.match(preamble, /do not ignore keyword denials/i);
});

test("mixed history keeps positive and negative statements in the same evidence payload", () => {
  const mixed = fixture.cases.find((item) => item.id === "history-mixed");
  const annotated = annotatePassageMentionContext(
    { passageText: mixed.passageText, noteId: mixed.noteId },
    "diabetes",
  );
  assert.equal(annotated.mentionContext, MENTION_CONTEXT.EXPLICITLY_DENIED);
  assert.equal(
    classifyClinicalMentionContext(mixed.passageText, "hypertension"),
    MENTION_CONTEXT.HISTORICAL,
  );
  assert.ok(mixed.passageText.includes("Hypertension."));
  assert.ok(mixed.passageText.includes("Denies diabetes."));
});

test("cleanup owned redis/db handles", async () => {
  const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
  await closeOwnedTestResources();
});
