const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  expandOneToken,
  tokenizeForSearch,
  searchExpansionFor,
  segmentByLexicon,
  clinicalQueryTerms,
} = require("../services/bm25/clinicalSearchText");
const {
  passagesFromEvidence,
} = require("../services/bm25/clinicalPassageExtractor");
const {
  rankPassages,
} = require("../services/bm25/clinicalBm25SearchService");
const {
  scoreOkapiBm25,
  tokenizeClinicalText,
  termFrequencies,
  getK1,
  getB,
} = require("../services/bm25/clinicalBm25Scorer");
const {
  extractSectionItems,
  DIAGNOSIS_SECTION_RE,
  MEDICATION_SECTION_RE,
  looksLikeDiagnosisLine,
  looksLikeMedicationLine,
} = require("../services/clinicalFactReader");

function passage(noteId, text, sourceType = "transcription_raw") {
  return passagesFromEvidence({
    noteId,
    encounterId: `enc-${noteId}`,
    evidenceId: `clinical_note:${noteId}`,
    noteStatus: "Final",
    dateOfService: "2026-01-15",
    originalTranscript: sourceType === "transcription_raw" ? text : "",
    generatedSummary: sourceType === "transcription_summary" ? text : "",
  })[0];
}

test("hyphenated clinical compounds expose searchable component terms", () => {
  assert.deepEqual(expandOneToken("pre-diabetes").sort(), [
    "diabetes",
    "pre-diabetes",
    "prediabetes",
  ]);
  assert.ok(tokenizeForSearch("poa pre-diabetes vitamin").includes("diabetes"));
  assert.ok(tokenizeForSearch("poapre-diabetesvitamin").includes("diabetes"));
  assert.ok(tokenizeForSearch("poapre-diabetesvitamin").includes("vitamin"));
  assert.equal(segmentByLexicon("diabetesvitamin").join(","), "diabetes,vitamin");
});

test("arbitrary hyphen crumbs and short residuals are not invented", () => {
  assert.deepEqual(expandOneToken("gram-positive").sort(), [
    "gram-positive",
    "grampositive",
  ]);
  assert.deepEqual(expandOneToken("high-intensity").sort(), [
    "high-intensity",
    "highintensity",
  ]);
  assert.deepEqual(expandOneToken("assessment"), ["assessment"]);
  assert.equal(segmentByLexicon("poapre"), null);
  assert.equal(segmentByLexicon("diabetes"), null);
  assert.ok(expandOneToken("headaches").includes("headache"));
  assert.ok(tokenizeForSearch("History of migraine headaches").includes("headache"));
});

test("passageText and content hash stay on the original transcript text", () => {
  const text = "Assessment mentions poapre-diabetesvitamin in the transcript.";
  const item = passage("note-glued", text);
  assert.equal(item.passageText, text);
  assert.equal(item.searchableText, text);
  assert.ok(item.searchExpansion.includes("diabetes"));
  assert.ok(item.tokens.includes("diabetes"));
  assert.equal(item.contentHash.length, 64);
  assert.equal(item.noteId, "note-glued");
  assert.equal(item.encounterId, "enc-note-glued");
  assert.equal(item.evidenceId, "clinical_note:note-glued");
});

test("glued diabetes passages are recovered without treating them as a diagnosis section", () => {
  const glued = passage("note-glued", "Continued poapre-diabetesvitamin discussion.");
  const spaced = passage("note-spaced", "Past medical history includes pre-diabetes.");
  const unrelated = passage("note-other", "Ankle sprain last year.");
  const generic = passage(
    "note-generic",
    "Does this patient have a follow-up plan?",
    "transcription_summary",
  );
  const ranked = rankPassages("Does this patient have diabetes?", [
    generic,
    unrelated,
    glued,
    spaced,
  ], { topK: 5 });
  assert.ok(ranked.some((item) => item.noteId === "note-glued"));
  assert.ok(ranked.some((item) => item.noteId === "note-spaced"));
  assert.equal(ranked.every((item) => item.noteId && item.contentHash), true);
  assert.equal(
    ranked.some((item) => item.matchType === "clinical_term_supplement") ||
      ranked.some((item) => item.noteId === "note-glued" && item.matchType === "bm25"),
    true,
  );
  assert.deepEqual(extractSectionItems(
    "Continued poapre-diabetesvitamin discussion.",
    DIAGNOSIS_SECTION_RE,
    looksLikeDiagnosisLine,
  ), []);
  assert.deepEqual(extractSectionItems(
    "Medications: metformin",
    MEDICATION_SECTION_RE,
    looksLikeMedicationLine,
  ), []);
});

test("negated and unrelated mentions stay searchable without becoming structured facts", () => {
  const negated = passage("note-neg", "Patient denies diabetes at this visit.");
  const ranked = rankPassages("diabetes", [negated], { topK: 5 });
  assert.equal(ranked[0].noteId, "note-neg");
  assert.deepEqual(extractSectionItems(
    "Patient denies diabetes at this visit.",
    DIAGNOSIS_SECTION_RE,
    looksLikeDiagnosisLine,
  ), []);
  assert.deepEqual(rankPassages("zebrafish", [negated]), []);
});

test("clinical-term supplement fills top-K when generic BM25 hits crowd out glued evidence", () => {
  const glued = passage("note-glued", "Continued poapre-diabetesvitamin discussion.");
  const generics = Array.from({ length: 8 }, (_, index) => passage(
    `note-generic-${index}`,
    "Does this patient have a follow-up plan after the visit?",
    "transcription_summary",
  ));
  const ranked = rankPassages("Does this patient have diabetes?", [...generics, glued], { topK: 5 });
  assert.ok(ranked.some((item) => item.noteId === "note-glued"));
  assert.ok(ranked.some((item) => item.matchType === "clinical_term_supplement"));
  assert.equal(ranked[0].noteId, "note-glued");
  assert.equal(ranked.every((item) => item.noteId && item.algorithm === "okapi_bm25"), true);
});

test("Okapi BM25 formula constants and idf path stay unchanged", () => {
  assert.equal(getK1(), 1.2);
  assert.equal(getB(), 0.75);
  const tokens = tokenizeClinicalText("diabetes mellitus");
  const score = scoreOkapiBm25({
    queryTokens: ["diabetes"],
    docTermFreq: termFrequencies(tokens),
    docLength: tokens.length,
    avgDocLength: tokens.length,
    docCount: 10,
    termDocFreq: new Map([["diabetes", 1]]),
    fieldWeight: 1,
    docTokens: tokens,
  });
  assert.ok(score > 0);
  assert.deepEqual(clinicalQueryTerms(tokenizeForSearch("Does this patient have diabetes?")), [
    "diabetes",
  ]);
  assert.deepEqual(searchExpansionFor("pre-diabetes").sort(), [
    "diabetes",
    "prediabetes",
  ]);
});
