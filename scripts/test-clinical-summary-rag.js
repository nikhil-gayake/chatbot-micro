const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const {
  sourceFromRow, loadCurrentSummary, searchCurrentSummaries, summariesStillCurrent,
} = require("../services/vector/clinicalSummaryRagService");

const context = {
  actorId: "00000000-0000-4000-8000-000000000001",
  practiceId: "00000000-0000-4000-8000-000000000002",
  patientId: "00000000-0000-4000-8000-000000000003",
};
const row = {
  transcription_id: "00000000-0000-4000-8000-000000000004",
  note_id: "00000000-0000-4000-8000-000000000005",
  encounter_id: "00000000-0000-4000-8000-000000000006",
  date_of_service: "2026-11-20",
  note_status: "Final",
  note_type: "soap",
  summarized_text: "<p>Documented allergy to penicillin.</p>",
  is_summary_deleted: false,
};

test("summary facts retain their note provenance", () => {
  const source = sourceFromRow(row, context);
  assert.equal(source.text, "Documented allergy to penicillin.");
  assert.equal(source.type, "transcription_summary");
  assert.equal(source.noteId, row.note_id);
  assert.equal(source.noteType, "soap");
  assert.equal(source.dateOfService, "2026-11-20");
  assert.notEqual(source.version, sourceFromRow({ ...row, note_type: "consultation_note" }, context).version);
  assert.equal(sourceFromRow({ ...row, note_status: "Draft" }, context), null);
  assert.equal(sourceFromRow({ ...row, is_summary_deleted: true }, context), null);
});

test("saved note types share the source query and deleted notes are excluded", async () => {
  let sourceSql = "";
  const pool = { execute: async (sql) => {
    if (sql.includes("FROM public.transcription_sessions")) {
      sourceSql = sql;
      return [[row]];
    }
    return [[{ ok: 1 }]];
  } };
  const source = await loadCurrentSummary(pool, context, row.transcription_id);
  assert.equal(source.noteType, "soap");
  assert.match(sourceSql, /COALESCE\(e\.is_delete, false\) = false/);
  assert.doesNotMatch(sourceSql, /cn\.is_delete/);
  assert.doesNotMatch(sourceSql, /cn\.note_type = 'progress_note'/);
});

test("semantic evidence is returned only when the current summary matches the indexed version", async () => {
  const source = sourceFromRow(row, context);
  const hash = createHash("sha256").update(source.text).digest("hex");
  let currentRow = row;
  const pool = { execute: async (sql) => {
    if (sql.includes("FROM clinical_vector_passages")) return [[{
      source_type: "transcription_summary",
      source_record_id: row.transcription_id,
      source_version: source.version,
      passage_index: 0,
      content_hash: hash,
      distance: 0.12,
    }]];
    if (sql.includes("FROM public.transcription_sessions")) return [[currentRow]];
    return [[{ ok: 1 }]];
  } };
  const options = { embedQuery: async () => Array(768).fill(0.1) };
  const fresh = await searchCurrentSummaries(pool, context, "penicillin allergy", options);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].noteId, row.note_id);
  assert.equal(fresh[0].dateOfService, "2026-11-20");
  const references = [{
    transcriptionId: row.transcription_id,
    sourceVersion: source.version,
    passageIndex: 0,
    passage: source.text,
  }];
  assert.equal(await summariesStillCurrent(pool, context, references), true);
  currentRow = { ...row, summarized_text: "Corrected summary without that allergy." };
  assert.equal(await summariesStillCurrent(pool, context, references), false);
  assert.deepEqual(await searchCurrentSummaries(pool, context, "penicillin allergy", options), []);
  currentRow = { ...row, is_summary_deleted: true };
  assert.deepEqual(await searchCurrentSummaries(pool, context, "penicillin allergy", options), []);
});
