const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { searchHybridCurrentSummaries } = require("../services/vector/clinicalHybridRagService");
const { sourceFromRow } = require("../services/vector/clinicalSummaryRagService");
const { splitIntoPassages } = require("../services/bm25/clinicalPassageExtractor");

const source = {
  noteId: "note-a", encounterId: "encounter-a", transcriptionId: "session-a",
  recordId: "session-a", dateOfService: "2026-11-20", noteType: "soap",
  noteStatus: "Final", version: "synthetic-version", updatedAt: null,
  patientId: "00000000-0000-4000-8000-000000000003",
  practiceId: "00000000-0000-4000-8000-000000000002",
  text: "ALLERGIES\nSynthetic penicillin allergy.",
};
const passage = source.text;
const contentHash = createHash("sha256").update(passage).digest("hex");
const injectedContext = {
  actorId: "00000000-0000-4000-8000-000000000001",
  patientId: source.patientId,
  practiceId: source.practiceId,
  epoch: 1,
};

test("hybrid ranking merges current semantic and rechecked keyword hits", async () => {
  const hits = await searchHybridCurrentSummaries({}, injectedContext, "allergy", {
    semanticSearch: async () => [{
      noteId: source.noteId, encounterId: source.encounterId,
      transcriptionId: source.recordId, passageIndex: 0,
      passage, distance: 0.1,
    }],
    lexicalSearch: async () => ({ results: [{
      sourceType: "transcription_summary", sourceRecordId: source.recordId,
      contentHash,
    }] }),
    loadSource: async () => source,
  });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].retrievalMethods, ["semantic", "bm25"]);
  assert.equal(hits[0].noteType, "soap");
});

test("hybrid evidence retains patient/practice/contentHash/evidenceId provenance", async () => {
  const hits = await searchHybridCurrentSummaries({}, injectedContext, "allergy", {
    semanticSearch: async () => [{
      noteId: source.noteId,
      encounterId: source.encounterId,
      transcriptionId: source.recordId,
      dateOfService: source.dateOfService,
      passageIndex: 0,
      passage,
      distance: 0.1,
    }],
    lexicalSearch: async () => ({ results: [] }),
    loadSource: async () => source,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].patientId, source.patientId);
  assert.equal(hits[0].practiceId, source.practiceId);
  assert.equal(hits[0].noteId, source.noteId);
  assert.equal(hits[0].evidenceId, `clinical_note:${source.noteId}`);
  assert.equal(hits[0].dateOfService, source.dateOfService);
  assert.equal(hits[0].contentHash, contentHash);
  assert.equal(hits[0].passage, passage);
  assert.equal(hits[0].retrievalSource, "semantic");
});

test("production semantic evidence path includes DOS and contentHash from source", async () => {
  const context = scopedContext(patientA, practiceA);
  const allergy = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.");
  const pool = recordingPool({
    listRows: [allergy],
    batchRows: [allergy],
    vectorRows: [vectorHit(allergy, context)],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "allergy", {
    embedQuery: async () => Array(768).fill(0.1),
  });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].patientId, patientA);
  assert.equal(hits[0].practiceId, practiceA);
  assert.equal(hits[0].noteId, noteA);
  assert.equal(hits[0].evidenceId, `clinical_note:${noteA}`);
  assert.equal(hits[0].dateOfService, "2026-11-20");
  assert.equal(typeof hits[0].contentHash, "string");
  assert.equal(hits[0].contentHash.length, 64);
  assert.ok(hits[0].passage && hits[0].passage.includes("penicillin"));
});

test("hybrid evidence drops cross-patient provenance mismatches", async () => {
  const hits = await searchHybridCurrentSummaries({}, injectedContext, "allergy", {
    semanticSearch: async () => [{
      noteId: source.noteId,
      patientId: "00000000-0000-4000-8000-000000000099",
      practiceId: source.practiceId,
      transcriptionId: source.recordId,
      passageIndex: 0,
      passage,
      distance: 0.1,
    }],
    lexicalSearch: async () => ({ results: [] }),
    loadSource: async () => source,
  });
  assert.deepEqual(hits, []);
});

test("changed or deleted lexical sources cannot enter hybrid evidence", async () => {
  const hits = await searchHybridCurrentSummaries({}, injectedContext, "allergy", {
    semanticSearch: async () => [],
    lexicalSearch: async () => ({ results: [{
      sourceType: "transcription_summary", sourceRecordId: source.recordId,
      contentHash,
    }] }),
    loadSource: async () => ({ ...source, text: "ALLERGIES\nCorrected summary." }),
  });
  assert.deepEqual(hits, []);
});

test("keyword evidence remains available if vector retrieval is unavailable", async () => {
  const hits = await searchHybridCurrentSummaries({}, injectedContext, "allergy", {
    semanticSearch: async () => { throw new Error("Vector unavailable"); },
    lexicalSearch: async () => ({ results: [{
      sourceType: "transcription_summary", sourceRecordId: source.recordId,
      contentHash,
    }] }),
    loadSource: async () => source,
  });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].retrievalMethods, ["bm25"]);
  assert.equal(hits[0].patientId, source.patientId);
  assert.equal(hits[0].contentHash, contentHash);
  assert.equal(hits[0].evidenceId, `clinical_note:${source.noteId}`);
});

const actorId = "00000000-0000-4000-8000-000000000001";
const practiceA = "00000000-0000-4000-8000-000000000002";
const practiceB = "00000000-0000-4000-8000-0000000000aa";
const patientA = "00000000-0000-4000-8000-000000000003";
const patientB = "00000000-0000-4000-8000-000000000099";
const summaryA = "00000000-0000-4000-8000-000000000004";
const summaryB = "00000000-0000-4000-8000-000000000014";
const noteA = "00000000-0000-4000-8000-000000000005";
const noteB = "00000000-0000-4000-8000-000000000015";
const encounterA = "00000000-0000-4000-8000-000000000006";
const encounterB = "00000000-0000-4000-8000-000000000016";

function scopedContext(patientId, practiceId) {
  return { actorId, practiceId, patientId, epoch: 1 };
}

function summaryRow(id, noteId, encounterId, text, overrides = {}) {
  return {
    transcription_id: id,
    note_id: noteId,
    encounter_id: encounterId,
    date_of_service: "2026-11-20",
    note_status: "Final",
    note_type: "soap",
    summarized_text: text,
    is_summary_deleted: false,
    ...overrides,
  };
}

function vectorHit(row, context, passageIndex = 0) {
  const built = sourceFromRow(row, context);
  const passage = splitIntoPassages(built.text, { passageChars: 1200, overlapChars: 150 })[passageIndex];
  return {
    source_type: "transcription_summary",
    source_record_id: row.transcription_id,
    source_version: built.version,
    passage_index: passageIndex,
    content_hash: createHash("sha256").update(passage.passageText).digest("hex"),
    distance: 0.2,
  };
}

function recordingPool({ authorize = true, exists = true, listRows = [], batchRows = [], vectorRows = [] } = {}) {
  const sqls = [];
  return {
    sqls,
    execute: async (sql, params = []) => {
      sqls.push({ sql, params });
      if (sql.includes("SELECT 1 AS ok")) return authorize ? [[{ ok: 1 }]] : [[]];
      if (sql.includes("SELECT 1 FROM clinical_vector_passages")) return exists ? [[{ ok: 1 }]] : [[]];
      if (sql.includes("embedding <=>")) return [vectorRows];
      if (sql.includes("ANY(?::uuid[])")) {
        const requested = new Set((params[2] || []).map(String));
        return [batchRows.filter((row) => requested.has(String(row.transcription_id)))];
      }
      if (sql.includes("FROM public.transcription_sessions")) return [listRows];
      return [[]];
    },
  };
}

test("hybrid search authorizes once and reuses summaries already loaded for BM25", async () => {
  const context = scopedContext(patientA, practiceA);
  const allergy = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.");
  const medication = summaryRow(summaryB, noteB, encounterB, "MEDICATIONS\nSynthetic metformin dose.");
  let embeds = 0;
  const pool = recordingPool({
    listRows: [allergy, medication],
    batchRows: [allergy, medication],
    vectorRows: [vectorHit(allergy, context), vectorHit(allergy, context)],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "allergy", {
    embedQuery: async () => {
      embeds += 1;
      return Array(768).fill(0.1);
    },
  });
  const labels = pool.sqls.map((entry) => entry.sql);
  assert.equal(labels.filter((sql) => sql.includes("SELECT 1 AS ok")).length, 1);
  assert.equal(labels.filter((sql) => sql.includes("ANY(?::uuid[])")).length, 0);
  assert.equal(labels.filter((sql) => sql.includes("ts.id = ?")).length, 0);
  assert.equal(embeds, 1);
  const list = pool.sqls.find((entry) => entry.sql.includes("ORDER BY cn.updated_at"));
  assert.deepEqual(list.params[0], patientA);
  assert.deepEqual(list.params[1], practiceA);
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].retrievalMethods, ["semantic", "bm25"]);
  assert.equal(hits[0].noteId, noteA);
});

test("a summary outside the BM25 corpus is still batch-loaded once", async () => {
  const context = scopedContext(patientA, practiceA);
  const listed = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.");
  const outside = summaryRow(summaryB, noteB, encounterB, "MEDICATIONS\nSynthetic metformin dose.");
  const pool = recordingPool({
    listRows: [listed],
    batchRows: [listed, outside],
    vectorRows: [vectorHit(outside, context)],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "metformin", {
    embedQuery: async () => Array(768).fill(0.1),
  });
  const batches = pool.sqls.filter((entry) => entry.sql.includes("ANY(?::uuid[])"));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].params[0], patientA);
  assert.deepEqual(batches[0].params[1], practiceA);
  assert.deepEqual(batches[0].params[2], [summaryB]);
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].retrievalMethods, ["semantic"]);
});

test("missing and deleted summaries stay out of hybrid evidence", async () => {
  const context = scopedContext(patientA, practiceA);
  const deleted = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.", {
    is_summary_deleted: true,
  });
  const pool = recordingPool({
    listRows: [],
    batchRows: [deleted],
    vectorRows: [vectorHit(summaryRow(summaryA, noteA, encounterA, deleted.summarized_text), context), {
      source_type: "transcription_summary",
      source_record_id: summaryB,
      source_version: "missing",
      passage_index: 0,
      content_hash: "missing",
      distance: 0.4,
    }],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "allergy", {
    embedQuery: async () => Array(768).fill(0.1),
  });
  assert.deepEqual(hits, []);
  const batch = pool.sqls.find((entry) => entry.sql.includes("ANY(?::uuid[])"));
  assert.equal(batch.params[2].includes(summaryB), true);
});

test("draft summaries are not returned and are not loaded again", async () => {
  const context = scopedContext(patientA, practiceA);
  const draft = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.", {
    note_status: "Draft",
  });
  const pool = recordingPool({
    listRows: [draft],
    batchRows: [draft],
    vectorRows: [vectorHit(summaryRow(summaryA, noteA, encounterA, draft.summarized_text), context)],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "allergy", {
    embedQuery: async () => Array(768).fill(0.1),
  });
  assert.deepEqual(hits, []);
  assert.equal(pool.sqls.some((entry) => entry.sql.includes("ANY(?::uuid[])")), false);
});

test("unauthorized and wrong-practice searches do not load summaries", async () => {
  const denied = recordingPool({ authorize: false, listRows: [summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nAllergy.")] });
  await assert.rejects(
    () => searchHybridCurrentSummaries(denied, scopedContext(patientA, practiceA), "allergy"),
    /Patient not found/,
  );
  assert.equal(denied.sqls.some((entry) => entry.sql.includes("transcription_sessions")), false);

  const wrongPractice = recordingPool({ authorize: false });
  await assert.rejects(
    () => searchHybridCurrentSummaries(wrongPractice, scopedContext(patientA, practiceB), "allergy"),
    /Patient not found/,
  );
  assert.deepEqual(wrongPractice.sqls[0].params, [patientA, practiceB]);
  assert.equal(wrongPractice.sqls.some((entry) => entry.sql.includes("transcription_sessions")), false);
});

test("separate patients each authorize and stay in their own summary query", async () => {
  const allergy = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.");
  const first = recordingPool({ listRows: [allergy], batchRows: [allergy], exists: false });
  const second = recordingPool({ listRows: [], batchRows: [], exists: false });
  await searchHybridCurrentSummaries(first, scopedContext(patientA, practiceA), "allergy");
  await searchHybridCurrentSummaries(second, scopedContext(patientB, practiceA), "allergy");
  const firstList = first.sqls.find((entry) => entry.sql.includes("ORDER BY cn.updated_at"));
  const secondList = second.sqls.find((entry) => entry.sql.includes("ORDER BY cn.updated_at"));
  assert.equal(first.sqls.filter((entry) => entry.sql.includes("SELECT 1 AS ok")).length, 1);
  assert.equal(second.sqls.filter((entry) => entry.sql.includes("SELECT 1 AS ok")).length, 1);
  assert.deepEqual(firstList.params[0], patientA);
  assert.deepEqual(secondList.params[0], patientB);
  assert.equal(first.sqls.some((entry) => entry.sql.includes("ANY(?::uuid[])")), false);
  assert.equal(second.sqls.some((entry) => entry.sql.includes("ANY(?::uuid[])")), false);
});

test("empty vector results still return lexical evidence from the loaded corpus", async () => {
  const context = scopedContext(patientA, practiceA);
  const allergy = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.");
  let embeds = 0;
  const pool = recordingPool({
    exists: false,
    listRows: [allergy],
    batchRows: [allergy],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "allergy", {
    embedQuery: async () => {
      embeds += 1;
      return Array(768).fill(0.1);
    },
  });
  assert.equal(embeds, 0);
  assert.equal(pool.sqls.some((entry) => entry.sql.includes("embedding <=>")), false);
  assert.equal(pool.sqls.some((entry) => entry.sql.includes("ANY(?::uuid[])")), false);
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].retrievalMethods, ["bm25"]);
});

test("empty lexical results still return semantic evidence", async () => {
  const context = scopedContext(patientA, practiceA);
  const allergy = summaryRow(summaryA, noteA, encounterA, "ALLERGIES\nSynthetic penicillin allergy.");
  const pool = recordingPool({
    listRows: [],
    batchRows: [allergy],
    vectorRows: [vectorHit(allergy, context)],
  });
  const hits = await searchHybridCurrentSummaries(pool, context, "allergy", {
    embedQuery: async () => Array(768).fill(0.1),
  });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].retrievalMethods, ["semantic"]);
  assert.equal(pool.sqls.filter((entry) => entry.sql.includes("FROM public.transcription_sessions")).length, 2);
});
