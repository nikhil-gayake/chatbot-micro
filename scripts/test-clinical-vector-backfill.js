const assert = require("node:assert/strict");
const { test } = require("node:test");
const { runPatientSummaryBackfill } = require("../services/vector/clinicalVectorBackfillService");

const context = {
  actorId: "00000000-0000-4000-8000-000000000001",
  practiceId: "00000000-0000-4000-8000-000000000002",
  patientId: "00000000-0000-4000-8000-000000000003",
};
const firstId = "00000000-0000-4000-8000-000000000004";

function fakePool() {
  const progress = {
    last_source_id: "00000000-0000-0000-0000-000000000000",
    state: "pending", scanned_count: 0, indexed_count: 0,
  };
  const pool = {
    execute: async () => [[{ ok: 1 }]],
    getConnection: async () => ({
      execute: async (sql, args) => {
        if (sql.includes("pg_try_advisory_lock")) return [[{ locked: true }]];
        if (sql.includes("pg_advisory_unlock")) return [[{ unlocked: true }]];
        if (sql.startsWith("SELECT last_source_id")) return [[{ ...progress }]];
        if (sql.includes("SET last_source_id = ?::uuid")) {
          [progress.last_source_id, progress.state, progress.scanned_count,
            progress.indexed_count] = args;
          return [{ affectedRows: 1 }];
        }
        return [{ affectedRows: 1 }];
      },
      release: () => {},
    }),
  };
  return { pool, progress };
}

test("backfill persists its cursor and resumes without embedding earlier batches", async () => {
  const { pool, progress } = fakePool();
  const cursors = [];
  let cleaned = 0;
  const options = {
    batchSize: 2, maxBatches: 1,
    indexBatch: async (_pool, _context, { afterId }) => {
      cursors.push(afterId);
      return cursors.length === 1
        ? { scanned: 2, indexed: 1, nextAfterId: firstId }
        : { scanned: 0, indexed: 0, nextAfterId: null };
    },
    tombstone: async () => { cleaned += 1; },
  };
  const first = await runPatientSummaryBackfill(pool, context, options);
  assert.equal(first.complete, false);
  assert.equal(progress.last_source_id, firstId);
  const second = await runPatientSummaryBackfill(pool, context, options);
  assert.equal(second.complete, true);
  assert.deepEqual(cursors, ["00000000-0000-0000-0000-000000000000", firstId]);
  assert.equal(progress.indexed_count, 1);
  assert.equal(cleaned, 1);
});

test("cross-patient scope is rejected before the backfill connection is acquired", async () => {
  let connected = false;
  const pool = { execute: async () => [[]], getConnection: async () => {
    connected = true;
  } };
  await assert.rejects(runPatientSummaryBackfill(pool, context), /Patient not found/);
  assert.equal(connected, false);
});
