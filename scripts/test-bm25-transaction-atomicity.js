/**
 * Real PostgreSQL transaction atomicity for BM25 replacePatientPassages.
 *
 * Intentionally fails after the first successful bulk chunk and asserts the
 * prior durable corpus is unchanged (ROLLBACK). Then retries successfully.
 *
 * Usage:
 *   node scripts/test-bm25-transaction-atomicity.js
 *
 * Does not modify clinical source records. Restores BM25 index on exit.
 */

require("dotenv").config();

const { createHash, randomUUID } = require("node:crypto");
const db = require("../config/db");
const { createClinicalContext } = require("../services/clinicalContextService");
const {
  buildExpectedPassages,
  replacePatientPassages,
  ensurePatientBm25Index,
  countPatientBm25Passages,
  assessPatientBm25Index,
  BULK_INSERT_CHUNK,
} = require("../services/bm25/clinicalBm25Indexer");
const { loadPhase8ChartIds } = require("./lib/phase8StableChart");
const { closeOwnedTestResources } = require("./lib/testProcessCleanup");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

function hashId(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
}

async function fingerprintCorpus(pool, clinicalContext) {
  const [rows] = await pool.execute(
    `
      SELECT
        COUNT(*)::int AS n,
        md5(string_agg(content_hash, ',' ORDER BY source_type, source_record_id::text, passage_index)) AS corpus_fp,
        MIN(content_hash) AS min_hash,
        MAX(content_hash) AS max_hash
      FROM clinical_bm25_passages
      WHERE patient_id = ? AND practice_id = ?
    `,
    [clinicalContext.patientId, clinicalContext.practiceId],
  );
  const row = rows?.[0] || {};
  return {
    n: Number(row.n) || 0,
    corpusFp: row.corpus_fp || null,
    minHash: row.min_hash || null,
    maxHash: row.max_hash || null,
  };
}

async function main() {
  const pool = await db.getPool();

  pass(
    "1 pool exposes getConnection for real transactions",
    typeof pool.getConnection === "function",
  );

  const conn = await pool.getConnection();
  let beginOk = false;
  let commitOk = false;
  let releaseOk = false;
  try {
    await conn.beginTransaction();
    beginOk = true;
    await conn.execute("SELECT 1 AS ok");
    await conn.commit();
    commitOk = true;
  } finally {
    conn.release();
    releaseOk = true;
  }
  pass(
    "2 BEGIN/COMMIT/release work on bound client",
    beginOk && commitOk && releaseOk,
  );

  const chart = await loadPhase8ChartIds(db);
  const context = createClinicalContext({
    actorId: process.env.PHASE16_ACTOR_ID || randomUUID(),
    practiceId: chart.practiceId,
    patientId: chart.patientId,
    epoch: 1,
  });
  console.log(
    `chart practice=${hashId(chart.practiceId)} patient=${hashId(chart.patientId)} selection=${chart.selection}`,
  );

  await ensurePatientBm25Index(pool, context, { force: true });
  const before = await fingerprintCorpus(pool, context);
  pass(
    "3 baseline corpus indexed",
    before.n > BULK_INSERT_CHUNK,
    `n=${before.n} need>${BULK_INSERT_CHUNK} for multi-chunk`,
  );

  const { passages } = await buildExpectedPassages(pool, context);
  const marker = "f".repeat(64);
  const poisoned = passages.map((p, i) => ({
    ...p,
    passageText: `PHASE16_TX_POISON_${i}`,
    searchableText: `phase16 tx poison ${i}`,
    contentHash: marker,
  }));

  let failed = false;
  let failCode = null;
  try {
    await replacePatientPassages(pool, context, poisoned, {
      bulkChunkSize: 50,
      failAfterChunk: 1,
    });
  } catch (err) {
    failed = true;
    failCode = err?.code || err?.message || null;
  }
  pass(
    "4 replace fails after first bulk chunk",
    failed && failCode === "BM25_TEST_FAIL_AFTER_CHUNK",
    `code=${failCode}`,
  );

  const afterFail = await fingerprintCorpus(pool, context);
  pass(
    "5 prior corpus intact after ROLLBACK (count)",
    afterFail.n === before.n,
    `before=${before.n} after=${afterFail.n}`,
  );
  pass(
    "6 prior corpus intact after ROLLBACK (hashes)",
    afterFail.corpusFp === before.corpusFp
      && afterFail.minHash === before.minHash
      && afterFail.maxHash === before.maxHash,
    `fpMatch=${afterFail.corpusFp === before.corpusFp}`,
  );

  const [poisonRows] = await pool.execute(
    `
      SELECT COUNT(*)::int AS n
        FROM clinical_bm25_passages
       WHERE patient_id = ? AND practice_id = ? AND content_hash = ?
    `,
    [context.patientId, context.practiceId, marker],
  );
  pass(
    "7 no partially committed replacement corpus exposed",
    Number(poisonRows?.[0]?.n || 0) === 0,
    `poisoned=${poisonRows?.[0]?.n}`,
  );

  await replacePatientPassages(pool, context, passages, {
    bulkChunkSize: 100,
  });
  const afterRetry = await fingerprintCorpus(pool, context);
  const assessed = await assessPatientBm25Index(pool, context);
  pass(
    "8 retry completes successfully",
    afterRetry.n === passages.length && assessed.state === "current",
    `n=${afterRetry.n} state=${assessed.state}`,
  );

  const count = await countPatientBm25Passages(pool, context);
  pass("9 passage count matches expected after retry", count === passages.length, `count=${count}`);

  const failedCases = results.filter((x) => !x.ok);
  console.log(
    `\n${results.length - failedCases.length}/${results.length} passed` +
      (failedCases.length
        ? ` — FAILED: ${failedCases.map((f) => f.name).join(", ")}`
        : ""),
  );
  await closeOwnedTestResources();
  process.exit(failedCases.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try {
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
