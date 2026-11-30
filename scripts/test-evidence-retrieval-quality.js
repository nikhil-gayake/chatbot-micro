const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const {
  extractSectionItems,
  DIAGNOSIS_SECTION_RE,
  MEDICATION_SECTION_RE,
  looksLikeDiagnosisLine,
  looksLikeMedicationLine,
} = require("../services/clinicalFactReader");
const {
  rankPassages,
  passageMatchesScope,
} = require("../services/bm25/clinicalBm25SearchService");
const { selectSemanticEvidence } = require("../services/vector/clinicalRagEvidenceSelector");
const { mergeHybridEvidence } = require("../services/vector/clinicalHybridRagService");
const {
  sourceFromRow,
  evidenceFromSemanticCandidates,
} = require("../services/vector/clinicalSummaryRagService");
const {
  beginRequest,
  beginCall,
  runTraced,
  runCall,
} = require("../services/evidenceDiagnostics");

function passage(id, noteId, text) {
  return {
    id,
    noteId,
    evidenceId: `clinical_note:${noteId}`,
    passageText: text,
    searchableText: text,
    fieldWeight: 1,
  };
}

function ids(rows) {
  return rows.map((row) => row.noteId || null);
}

function precisionAt(rows, relevant, k) {
  const top = rows.slice(0, k);
  if (!top.length) return 0;
  return top.filter((row) => relevant.has(row.noteId)).length / top.length;
}

function recallAt(rows, relevant, k) {
  if (!relevant.size) return 1;
  const found = new Set(rows.slice(0, k).map((row) => row.noteId));
  let hits = 0;
  for (const id of relevant) if (found.has(id)) hits += 1;
  return hits / relevant.size;
}

function reciprocalRank(rows, relevant) {
  const index = rows.findIndex((row) => relevant.has(row.noteId));
  return index < 0 ? 0 : 1 / (index + 1);
}

test("signed-note diagnosis and medication sections keep their own note ids", () => {
  const diagnosis = extractSectionItems(
    "Assessment:\nDiabetes mellitus type 2\nPlan:\nContinue diet",
    DIAGNOSIS_SECTION_RE,
    looksLikeDiagnosisLine,
  );
  const medication = extractSectionItems(
    "Medications:\nmetformin 500 mg daily\nAllergies:\nPenicillin",
    MEDICATION_SECTION_RE,
    looksLikeMedicationLine,
  );
  assert.deepEqual(diagnosis, ["Diabetes mellitus type 2"]);
  assert.deepEqual(medication, ["metformin 500 mg daily"]);
  const ranked = rankPassages("diabetes", [
    passage("d", "note-signed", "Assessment Diabetes mellitus type 2"),
    passage("k", "note-knee", "Knee replacement scheduled"),
  ]);
  assert.equal(ranked[0].noteId, "note-signed");
  assert.equal(ranked[0].evidenceId, "clinical_note:note-signed");
  assert.equal(ranked.some((row) => row.noteId === "note-knee"), false);
});

test("allergy and multi-note history are keyword evidence with source ids", () => {
  const allergy = rankPassages("penicillin allergy", [
    passage("a", "note-allergy", "Allergies Penicillin"),
    passage("o", "note-other", "Seasonal congestion"),
  ]);
  assert.equal(allergy[0].noteId, "note-allergy");
  const history = rankPassages("asthma", [
    passage("h1", "note-h1", "Past history includes asthma since childhood"),
    passage("h2", "note-h2", "Asthma follow up remains stable"),
    passage("u", "note-unrelated", "Ankle sprain last year"),
  ]);
  const relevant = new Set(["note-h1", "note-h2"]);
  assert.equal(recallAt(history, relevant, 5), 1);
  assert.equal(precisionAt(history, relevant, 5), 1);
  assert.equal(reciprocalRank(history, relevant), 1);
  assert.deepEqual(new Set(ids(history)), relevant);
});

test("negative charts abstain instead of returning an unsupported source", () => {
  assert.deepEqual(extractSectionItems(
    "Review of systems\nNo matching diagnosis is written here",
    DIAGNOSIS_SECTION_RE,
    looksLikeDiagnosisLine,
  ), []);
  assert.deepEqual(extractSectionItems(
    "Medications: metformin",
    MEDICATION_SECTION_RE,
    looksLikeMedicationLine,
  ), []);
  assert.deepEqual(rankPassages("diabetes", [
    passage("u", "note-unrelated", "Ankle sprain last year"),
  ]), []);
  assert.deepEqual(rankPassages("diabetes", [
    passage("g", "note-opaque", "zzzxdiabetesyyy"),
  ]), []);
  const recovered = rankPassages("diabetes", [
    passage("r", "note-glued", "poapre-diabetesvitamin"),
  ]);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].noteId, "note-glued");
  assert.equal(sourceFromRow({
    transcription_id: "session-draft",
    note_id: "note-draft",
    encounter_id: "enc-draft",
    note_status: "Draft",
    summarized_text: "Diabetes mellitus type 2",
    is_summary_deleted: false,
  }, { patientId: "patient-a", practiceId: "practice-a" }), null);
  assert.equal(sourceFromRow({
    transcription_id: "session-deleted",
    note_id: "note-deleted",
    encounter_id: "enc-deleted",
    note_status: "Final",
    summarized_text: "Diabetes mellitus type 2",
    is_summary_deleted: true,
  }, { patientId: "patient-a", practiceId: "practice-a" }), null);
});

test("scope and hash checks drop other patients, practices, and stale summaries", () => {
  const context = { patientId: "patient-a", practiceId: "practice-a" };
  assert.equal(passageMatchesScope({ patientId: "patient-b", practiceId: "practice-a" }, context), false);
  assert.equal(passageMatchesScope({ patientId: "patient-a", practiceId: "practice-b" }, context), false);
  assert.equal(passageMatchesScope({ patientId: "patient-a", practiceId: "practice-a" }, context), true);
  const source = sourceFromRow({
    transcription_id: "session-current",
    note_id: "note-current",
    encounter_id: "enc-current",
    note_status: "Signed",
    note_type: "progress_note",
    summarized_text: "Diabetes mellitus type 2",
    is_summary_deleted: false,
  }, context);
  assert.equal(source.noteId, "note-current");
  const stale = evidenceFromSemanticCandidates([{
    source_type: "transcription_summary",
    source_record_id: source.recordId,
    source_version: source.version,
    passage_index: 0,
    content_hash: "not-the-passage-hash",
    distance: 0.1,
  }], new Map([[source.recordId, source]]));
  assert.deepEqual(stale, []);
  const freshHash = createHash("sha256").update(source.text).digest("hex");
  const fresh = evidenceFromSemanticCandidates([{
    source_type: "transcription_summary",
    source_record_id: source.recordId,
    source_version: source.version,
    passage_index: 0,
    content_hash: freshHash,
    distance: 0.1,
  }], new Map([[source.recordId, source]]));
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].noteId, "note-current");
});

test("hybrid merge keeps both notes and does not invent a citation", () => {
  const merged = mergeHybridEvidence(
    [{
      noteId: "note-h1",
      transcriptionId: "session-h1",
      passageIndex: 0,
      passage: "Asthma is documented in the first note.",
      distance: 0.2,
    }],
    [{
      noteId: "note-h2",
      transcriptionId: "session-h2",
      passageIndex: 0,
      passage: "Asthma follow up is documented in the second note.",
      distance: null,
    }],
  );
  const selected = selectSemanticEvidence(merged, "asthma history across notes", { k: 5 });
  assert.deepEqual(ids(selected.passages).sort(), ["note-h1", "note-h2"]);
  assert.equal(selected.passages.every((item) => item.noteId), true);
  const unlabeled = selectSemanticEvidence([{
    transcriptionId: "session-only",
    passageIndex: 0,
    passage: "Asthma without a note id",
    rankScore: 0.5,
  }], "asthma", { k: 5 });
  assert.equal(unlabeled.passages[0].noteId, undefined);
});

test("fixture retrieval metrics distinguish a hit from a top-k miss", () => {
  const supported = [
    { noteId: "note-diabetes", transcriptionId: "summary-diabetes", passageIndex: 0, passage: "x".repeat(180), distance: 0.12 },
    { noteId: "note-knee", transcriptionId: "summary-knee", passageIndex: 0, passage: "x".repeat(160), distance: 0.41 },
  ];
  const hit = selectSemanticEvidence(supported, "Does this patient have diabetes?", { k: 5 });
  assert.equal(precisionAt(hit.passages, new Set(["note-diabetes"]), 5), 0.5);
  assert.equal(recallAt(hit.passages, new Set(["note-diabetes"]), 5), 1);
  assert.equal(reciprocalRank(hit.passages, new Set(["note-diabetes"])), 1);
  const buried = selectSemanticEvidence([
    ...Array.from({ length: 5 }, (_, index) => ({
      noteId: `note-other-${index}`,
      transcriptionId: `summary-other-${index}`,
      passageIndex: 0,
      passage: "x".repeat(40),
      distance: 0.1 + index * 0.01,
    })),
    {
      noteId: "note-diabetes",
      transcriptionId: "summary-diabetes",
      passageIndex: 0,
      passage: "x".repeat(40),
      distance: 0.9,
    },
  ], "Does this patient have diabetes?", { k: 5 });
  assert.equal(recallAt(buried.passages, new Set(["note-diabetes"]), 5), 0);
  assert.equal(buried.passages.length, 5);
});

test("evidence diagnostics count rejections without changing the selected passages", async () => {
  const candidates = [
    { noteId: "note-a", transcriptionId: "session-a", passageIndex: 0, passage: "Alpha evidence", distance: 0.1 },
    { noteId: "note-a", transcriptionId: "session-a", passageIndex: 0, passage: "Alpha evidence", distance: 0.1 },
    { noteId: "note-b", transcriptionId: "session-b", passageIndex: 0, passage: "Beta evidence", distance: "invalid" },
  ];
  const previousEvidence = process.env.EVIDENCE_TRACE;
  const previousUsage = process.env.GEMINI_USAGE_TRACE;
  delete process.env.EVIDENCE_TRACE;
  delete process.env.GEMINI_USAGE_TRACE;
  const off = selectSemanticEvidence(candidates, "evidence", { k: 5 });
  process.env.EVIDENCE_TRACE = "1";
  const bucket = beginRequest();
  let on;
  await runTraced(bucket, async () => {
    const call = beginCall("search_clinical_summaries_hybrid");
    await runCall(call, async () => {
      on = selectSemanticEvidence(candidates, "evidence", { k: 5 });
      rankPassages("diabetes", [passage("g", "note-opaque", "zzzxdiabetesyyy")]);
    });
  });
  assert.deepEqual(on, off);
  assert.equal(on.passages.length, 1);
  assert.equal(on.passages[0].noteId, "note-a");
  assert.equal(bucket.calls[0].rejected.duplicate_passage, 2);
  assert.equal(bucket.calls[0].rejected.missing_rank_or_distance, 1);
  assert.equal(bucket.calls[0].rejected.zero_score, 1);
  assert.equal(JSON.stringify(bucket).includes("Alpha evidence"), false);
  if (previousEvidence == null) delete process.env.EVIDENCE_TRACE;
  else process.env.EVIDENCE_TRACE = previousEvidence;
  if (previousUsage == null) delete process.env.GEMINI_USAGE_TRACE;
  else process.env.GEMINI_USAGE_TRACE = previousUsage;
});
