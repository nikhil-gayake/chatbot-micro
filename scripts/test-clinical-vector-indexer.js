const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chunkClinicalText, replaceClinicalSource } = require("../services/vector/clinicalVectorIndexer");

const context = {
  actorId: "00000000-0000-4000-8000-000000000001",
  practiceId: "00000000-0000-4000-8000-000000000002",
  patientId: "00000000-0000-4000-8000-000000000003",
};
const source = {
  practiceId: context.practiceId,
  patientId: context.patientId,
  type: "transcription_summary",
  recordId: "00000000-0000-4000-8000-000000000004",
  version: "synthetic-v1",
  text: "Synthetic note about blood pressure.",
};

test("chunking is bounded and overlaps long text", () => {
  const chunks = chunkClinicalText("a".repeat(1400));
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 1200);
  assert.equal(chunks[1].length, 350);
});

test("template sections remain separate passages", () => {
  const text = "PATIENT DEMOGRAPHICS\nName: Synthetic Patient\n\nCURRENT MEDICATIONS\n- Example drug\n\nALLERGIES\nNot documented.\n\nASSESSMENT\nExample finding.";
  const chunks = chunkClinicalText(text);
  assert.equal(chunks.length, 4);
  assert.match(chunks[1], /^CURRENT MEDICATIONS/);
  assert.match(chunks[2], /^ALLERGIES/);
  assert.match(chunks[3], /^ASSESSMENT/);
});

test("stored summary HTML preserves heading boundaries", () => {
  const html = '<h3 class="summary-heading"><strong>CURRENT MEDICATIONS</strong></h3><p class="summary-line"><span>- Example drug</span></p><h3 class="summary-heading"><strong>ALLERGIES</strong></h3><p class="summary-paragraph">Not documented.</p>';
  const chunks = chunkClinicalText(html);
  assert.equal(chunks.length, 2);
  assert.match(chunks[0], /^CURRENT MEDICATIONS/);
  assert.match(chunks[1], /^ALLERGIES/);
});

test("an index refresh tombstones old passages and inserts a source version", async () => {
  const calls = [];
  const connection = {
    beginTransaction: async () => calls.push("begin"),
    execute: async (sql, args) => calls.push({ sql, args }),
    commit: async () => calls.push("commit"),
    rollback: async () => calls.push("rollback"),
    release: () => calls.push("release"),
  };
  const pool = { execute: async () => [[{ ok: 1 }]], getConnection: async () => connection };
  const result = await replaceClinicalSource(pool, context, source, {
    embedDocument: async () => Array(768).fill(0.1),
  });
  assert.equal(result.passageCount, 1);
  assert.deepEqual(calls.filter((call) => typeof call === "string"), ["begin", "commit", "release"]);
  assert.match(calls[1].sql, /deleted_at = NOW/);
  assert.match(calls[2].sql, /ON CONFLICT/);
});

test("a cross-patient source never reaches embedding", async () => {
  let embedded = false;
  await assert.rejects(replaceClinicalSource({}, context, {
    ...source, patientId: "00000000-0000-4000-8000-000000000005",
  }, { embedDocument: async () => { embedded = true; } }), /Access denied/);
  assert.equal(embedded, false);
});

test("an operational table cannot be indexed as a chart source", async () => {
  await assert.rejects(replaceClinicalSource({}, context, {
    ...source, type: "billing_invoice",
  }), /Source identity and version/);
});
