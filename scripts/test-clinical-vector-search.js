const assert = require("node:assert/strict");
const { test } = require("node:test");
const { DIMENSIONS, embedClinicalText } = require("../services/vector/clinicalEmbeddingService");
const { searchSemanticCandidates } = require("../services/vector/clinicalVectorSearchService");

const actorId = "00000000-0000-4000-8000-000000000001";
const practiceId = "00000000-0000-4000-8000-000000000002";
const patientId = "00000000-0000-4000-8000-000000000003";
const context = { actorId, practiceId, patientId };

test("embedding provider requests the selected Vertex model and dimensions", async () => {
  let request;
  const client = { models: { embedContent: async (args) => {
    request = args;
    return { embeddings: [{ values: Array(DIMENSIONS).fill(0.1) }] };
  } } };
  const vector = await embedClinicalText("synthetic chart text", "RETRIEVAL_DOCUMENT", client);
  assert.equal(vector.length, DIMENSIONS);
  assert.equal(request.model, "gemini-embedding-2");
  assert.equal(request.config.outputDimensionality, DIMENSIONS);
  assert.equal(request.config.taskType, undefined);
  assert.match(request.contents, /^title: Clinical note summary \| text: synthetic chart text$/);
  await embedClinicalText("synthetic question", "RETRIEVAL_QUERY", client);
  assert.match(request.contents, /^task: question answering \| query: synthetic question$/);
});

test("semantic search uses patient and practice filters and returns references only", async () => {
  let search;
  const pool = { execute: async (sql, args) => {
    if (sql.startsWith("SELECT 1 FROM clinical_vector_passages")) return [[{ ok: 1 }]];
    if (sql.includes("FROM clinical_vector_passages")) {
      search = { sql, args };
      return [[{ source_type: "clinical_note", source_record_id: actorId, distance: 0.2 }]];
    }
    return [[{ id: patientId }]];
  } };
  const rows = await searchSemanticCandidates(pool, context, "synthetic query", {
    embedQuery: async () => Array(DIMENSIONS).fill(0.1),
  });
  assert.equal(rows.length, 1);
  assert.match(search.sql, /practice_id = \? AND patient_id = \?/);
  assert.deepEqual(search.args.slice(1, 4), [practiceId, patientId, "gemini-embedding-2"]);
  assert.equal(search.sql.includes("passage_text"), false);
});

test("invalid embeddings never reach the vector table", async () => {
  let searched = false;
  const pool = { execute: async (sql) => {
    if (sql.startsWith("SELECT 1 FROM clinical_vector_passages")) return [[{ ok: 1 }]];
    if (sql.includes("embedding <=>")) searched = true;
    return [[{ id: patientId }]];
  } };
  await assert.rejects(searchSemanticCandidates(pool, context, "question", {
    embedQuery: async () => [0.1],
  }), /INVALID_CLINICAL_EMBEDDING/);
  assert.equal(searched, false);
});

test("an empty patient index skips the paid query embedding", async () => {
  let embedded = false;
  const pool = { execute: async (sql) =>
    sql.startsWith("SELECT 1 FROM clinical_vector_passages")
      ? [[]] : [[{ id: patientId }]] };
  const rows = await searchSemanticCandidates(pool, context, "question", {
    embedQuery: async () => { embedded = true; return Array(DIMENSIONS).fill(0.1); },
  });
  assert.deepEqual(rows, []);
  assert.equal(embedded, false);
});

test("a forged authorization token does not skip the practice check", async () => {
  let embedded = false;
  const pool = { execute: async () => [[]] };
  await assert.rejects(searchSemanticCandidates(pool, context, "question", {
    requestAuthz: { actorId, practiceId, patientId },
    embedQuery: async () => {
      embedded = true;
      return Array(DIMENSIONS).fill(0.1);
    },
  }), /Patient not found/);
  assert.equal(embedded, false);
});

test("a patient outside the practice is rejected before embedding", async () => {
  let embedded = false;
  const pool = { execute: async () => [[]] };
  await assert.rejects(searchSemanticCandidates(pool, context, "question", {
    embedQuery: async () => {
      embedded = true;
      return Array(DIMENSIONS).fill(0.1);
    },
  }), /Patient not found/);
  assert.equal(embedded, false);
});
