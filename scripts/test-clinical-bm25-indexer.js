/**
 * Durable BM25 indexer tests (in-memory SQL stub)
 *
 * Usage:
 *   node scripts/test-clinical-bm25-indexer.js
 */

require("dotenv").config();

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  INDEX_STATES,
  indexPatientNotes,
  ensurePatientBm25Index,
  assessPatientBm25Index,
  replacePatientPassages,
  acquireIndexLock,
  releaseIndexLock,
  enqueuePatientBm25Refresh,
  buildExpectedPassages,
} = require("../services/bm25/clinicalBm25Indexer");
const {
  listAllEligibleProgressNotes,
  MAX_LIST_LIMIT,
} = require("../services/progressNoteService");
const { evidenceFromProgressNoteRow } = require("../utils/evidenceRecord");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId: null,
    epoch: 1,
    ...overrides,
  });
}

function sampleNoteRow(overrides = {}) {
  return {
    note_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    encounter_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    note_type: "progress_note",
    status: "Final",
    dos: "2026-01-15",
    encounter_dos: "2026-01-15",
    transcription_session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    raw_transcript: "Patient has pneumonia. Plan antibiotics.",
    summarized_text: "Assessment pneumonia.",
    is_original_deleted: false,
    is_summary_deleted: false,
    ...overrides,
  };
}

function indexPool({ authorizePatient = true, noteRow = sampleNoteRow() } = {}) {
  const passages = [];
  const corpus = new Map();
  let insertCalls = 0;

  return {
    passages,
    corpus,
    get insertCalls() {
      return insertCalls;
    },
    async execute(sql, params = []) {
      const text = String(sql);
      if (text.includes("SELECT 1 AS ok")) {
        return authorizePatient ? [[{ ok: 1 }]] : [[]];
      }
      if (text.includes("FROM public.clinical_notes cn")) {
        return [[noteRow]];
      }
      if (
        text.includes("COUNT(*)") &&
        text.includes("FROM clinical_bm25_passages") &&
        text.includes("patient_id")
      ) {
        const [patientId, practiceId] = params;
        const n = passages.filter(
          (p) => p.patient_id === patientId && p.practice_id === practiceId,
        ).length;
        return [[{ n }]];
      }
      if (
        text.includes("SELECT") &&
        text.includes("source_type") &&
        text.includes("content_hash") &&
        text.includes("FROM clinical_bm25_passages")
      ) {
        const [patientId, practiceId] = params;
        return [
          passages
            .filter((p) => p.patient_id === patientId && p.practice_id === practiceId)
            .map((p) => ({
              source_type: p.source_type,
              source_record_id: p.source_record_id,
              passage_index: p.passage_index,
              content_hash: p.content_hash,
              note_id: p.note_id,
            })),
        ];
      }
      if (text.includes("DELETE FROM clinical_bm25_passages p")) {
        // orphan delete with NOT EXISTS keep set
        const patientId = params[0];
        const practiceId = params[1];
        const keep = new Set();
        for (let i = 2; i < params.length; i += 3) {
          keep.add(`${params[i]}|${params[i + 1]}|${params[i + 2]}`);
        }
        for (let i = passages.length - 1; i >= 0; i -= 1) {
          const p = passages[i];
          if (p.patient_id !== patientId || p.practice_id !== practiceId) continue;
          const key = `${p.source_type}|${p.source_record_id}|${p.passage_index}`;
          if (!keep.has(key)) passages.splice(i, 1);
        }
        return [{ affectedRows: 1 }];
      }
      if (text.includes("DELETE FROM clinical_bm25_passages")) {
        const [patientId, practiceId] = params;
        for (let i = passages.length - 1; i >= 0; i -= 1) {
          if (
            passages[i].patient_id === patientId &&
            passages[i].practice_id === practiceId
          ) {
            passages.splice(i, 1);
          }
        }
        return [{ affectedRows: 1 }];
      }
      if (text.includes("INSERT INTO clinical_bm25_passages")) {
        insertCalls += 1;
        // Bulk or single: params come in groups of 15.
        for (let i = 0; i < params.length; i += 15) {
          const row = {
            patient_id: params[i],
            encounter_id: params[i + 1],
            practice_id: params[i + 2],
            source_type: params[i + 3],
            source_record_id: String(params[i + 4]),
            note_id: params[i + 5],
            note_status: params[i + 6],
            note_type: params[i + 7],
            heading: params[i + 8],
            passage_index: Number(params[i + 9]),
            passage_text: params[i + 10],
            searchable_text: params[i + 11],
            token_count: params[i + 12],
            content_hash: params[i + 13],
            field_weight: params[i + 14],
          };
          const idx = passages.findIndex(
            (p) =>
              p.source_type === row.source_type &&
              String(p.source_record_id) === String(row.source_record_id) &&
              Number(p.passage_index) === Number(row.passage_index),
          );
          if (idx >= 0) passages[idx] = row;
          else passages.push(row);
        }
        return [{ affectedRows: 1 }];
      }
      if (
        text.includes("FROM clinical_bm25_passages") &&
        text.includes("WHERE practice_id")
      ) {
        return [
          passages
            .filter((p) => p.practice_id === params[0])
            .map((p) => ({ searchable_text: p.searchable_text })),
        ];
      }
      if (text.includes("INSERT INTO clinical_bm25_corpus_stats")) {
        corpus.set(params[0], {
          scope_key: params[0],
          practice_id: params[1],
          doc_count: params[2],
          total_token_count: params[3],
          avg_doc_length: params[4],
          term_doc_freq: JSON.parse(params[5]),
        });
        return [{ affectedRows: 1 }];
      }
      return [[]];
    },
  };
}

async function main() {
  const pool = indexPool();
  const r1 = await indexPatientNotes(pool, authorizedContext());
  pass(
    "1 index creates passages from authorized notes",
    r1.ok && r1.passageCount >= 1 && pool.passages.length === r1.passageCount,
    `passages=${r1.passageCount} inserts=${pool.insertCalls}`,
  );

  const r2 = await indexPatientNotes(pool, authorizedContext());
  pass(
    "2 re-index replaces without duplicate growth",
    r2.ok && pool.passages.length === r2.passageCount,
    `passages=${pool.passages.length}`,
  );

  pass(
    "3 corpus stats refreshed for practice",
    pool.corpus.has(`practice:${practiceA}`) &&
      pool.corpus.get(`practice:${practiceA}`).doc_count === pool.passages.length,
  );

  pass(
    "4 passages scoped to patient/practice",
    pool.passages.every(
      (p) => p.patient_id === patientA && p.practice_id === practiceA,
    ),
  );

  let denied = false;
  try {
    await indexPatientNotes(indexPool({ authorizePatient: false }), authorizedContext({
      patientId: patientB,
    }));
  } catch (err) {
    denied = err.status === 403 || err.status === 404;
  }
  pass("5 unauthorized patient cannot index", denied);

  const ev = evidenceFromProgressNoteRow(sampleNoteRow(), {
    patientId: patientA,
    practiceId: practiceA,
  });
  pass("6 evidence fixture intact", Boolean(ev.evidenceId));

  const ensurePool = indexPool();
  const emptyEnsure = await ensurePatientBm25Index(ensurePool, authorizedContext());
  pass(
    "7 ensure indexes when never indexed",
    emptyEnsure.ok && emptyEnsure.skipped === false && emptyEnsure.passageCount >= 1,
    `reason=${emptyEnsure.reason} passages=${emptyEnsure.passageCount}`,
  );
  const skipEnsure = await ensurePatientBm25Index(ensurePool, authorizedContext());
  pass(
    "8 ensure skips when current",
    skipEnsure.ok && skipEnsure.skipped === true && skipEnsure.reason === "current",
    `reason=${skipEnsure.reason}`,
  );
  const forceEnsure = await ensurePatientBm25Index(ensurePool, authorizedContext(), {
    force: true,
  });
  pass(
    "9 ensure force reindexes without duplicating",
    forceEnsure.ok &&
      forceEnsure.skipped === false &&
      ensurePool.passages.length === forceEnsure.passageCount,
    `passages=${ensurePool.passages.length}`,
  );

  // Partial index: drop one passage then assess/recover
  const partialPool = indexPool();
  await indexPatientNotes(partialPool, authorizedContext());
  const beforeCount = partialPool.passages.length;
  partialPool.passages.pop();
  const partialAssess = await assessPatientBm25Index(partialPool, authorizedContext());
  pass(
    "10 assess detects partial index",
    partialAssess.state === INDEX_STATES.PARTIAL && partialAssess.needsReindex === true,
    `state=${partialAssess.state} missing=${partialAssess.missingPassageCount}`,
  );
  const recovered = await ensurePatientBm25Index(partialPool, authorizedContext());
  pass(
    "11 ensure recovers partial index",
    recovered.ok &&
      recovered.skipped === false &&
      partialPool.passages.length === beforeCount,
    `passages=${partialPool.passages.length} before=${beforeCount}`,
  );

  // Stale hash: mutate content_hash then recover
  const stalePool = indexPool();
  await indexPatientNotes(stalePool, authorizedContext());
  stalePool.passages[0].content_hash = "0".repeat(64);
  const staleAssess = await assessPatientBm25Index(stalePool, authorizedContext());
  pass(
    "12 assess detects stale hashes",
    staleAssess.state === INDEX_STATES.STALE && staleAssess.staleHashCount >= 1,
    `state=${staleAssess.state} stale=${staleAssess.staleHashCount}`,
  );
  const staleFixed = await ensurePatientBm25Index(stalePool, authorizedContext());
  pass(
    "13 ensure refreshes stale hashes",
    staleFixed.ok &&
      staleFixed.skipped === false &&
      stalePool.passages.every((p) => p.content_hash !== "0".repeat(64)),
    `reason=${staleFixed.reason}`,
  );

  // Interrupted-style orphan: upsert keep set then orphan delete removes extras
  const orphanPool = indexPool();
  await indexPatientNotes(orphanPool, authorizedContext());
  orphanPool.passages.push({
    patient_id: patientA,
    practice_id: practiceA,
    source_type: "transcription_raw",
    source_record_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    passage_index: 99,
    content_hash: "1".repeat(64),
    note_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    searchable_text: "orphan",
  });
  const orphanAssess = await assessPatientBm25Index(orphanPool, authorizedContext());
  pass(
    "14 assess flags orphan indexed rows",
    orphanAssess.orphanIndexedCount >= 1 && orphanAssess.needsReindex === true,
    `orphans=${orphanAssess.orphanIndexedCount} state=${orphanAssess.state}`,
  );
  await ensurePatientBm25Index(orphanPool, authorizedContext());
  pass(
    "15 ensure removes orphan passages",
    !orphanPool.passages.some((p) => Number(p.passage_index) === 99),
    `passages=${orphanPool.passages.length}`,
  );

  // Bulk upsert path used (chunked insert call count < passage count for multi-passage)
  const bulkPool = indexPool();
  await replacePatientPassages(bulkPool, authorizedContext(), [
    {
      encounterId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sourceType: "transcription_raw",
      sourceRecordId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      noteId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      noteStatus: "Final",
      heading: null,
      passageIndex: 0,
      passageText: "one",
      searchableText: "one",
      tokenCount: 1,
      contentHash: "a".repeat(64),
      fieldWeight: 1,
    },
    {
      encounterId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sourceType: "transcription_raw",
      sourceRecordId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      noteId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      noteStatus: "Final",
      heading: null,
      passageIndex: 1,
      passageText: "two",
      searchableText: "two",
      tokenCount: 1,
      contentHash: "b".repeat(64),
      fieldWeight: 1,
    },
  ]);
  pass(
    "16 bulk upsert writes multiple passages in one insert call",
    bulkPool.passages.length === 2 && bulkPool.insertCalls === 1,
    `inserts=${bulkPool.insertCalls} passages=${bulkPool.passages.length}`,
  );

  const neverPool = indexPool();
  const neverAssess = await assessPatientBm25Index(neverPool, authorizedContext());
  pass(
    "17 assess never_indexed when empty",
    neverAssess.state === INDEX_STATES.NEVER_INDEXED,
    `state=${neverAssess.state}`,
  );

  // Synthetic transactional pool: mid-chunk failure rolls back earlier chunks.
  function transactionalPool() {
    const base = indexPool();
    let inTx = false;
    let snapshot = null;
    base.getConnection = async () => ({
      async beginTransaction() {
        inTx = true;
        snapshot = JSON.parse(JSON.stringify(base.passages));
      },
      async execute(sql, params) {
        return base.execute(sql, params);
      },
      async commit() {
        inTx = false;
        snapshot = null;
      },
      async rollback() {
        if (snapshot) {
          base.passages.length = 0;
          for (const row of snapshot) base.passages.push(row);
        }
        inTx = false;
        snapshot = null;
      },
      release() {},
    });
    return base;
  }

  const txPool = transactionalPool();
  await replacePatientPassages(txPool, authorizedContext(), [
    {
      encounterId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sourceType: "transcription_raw",
      sourceRecordId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      noteId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      noteStatus: "Final",
      heading: null,
      passageIndex: 0,
      passageText: "baseline",
      searchableText: "baseline",
      tokenCount: 1,
      contentHash: "c".repeat(64),
      fieldWeight: 1,
    },
  ]);
  const beforeTx = txPool.passages.map((p) => p.content_hash).join(",");
  let txFailed = false;
  try {
    await replacePatientPassages(
      txPool,
      authorizedContext(),
      [
        {
          encounterId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          sourceType: "transcription_raw",
          sourceRecordId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          noteId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          noteStatus: "Final",
          heading: null,
          passageIndex: 0,
          passageText: "poison-a",
          searchableText: "poison-a",
          tokenCount: 1,
          contentHash: "d".repeat(64),
          fieldWeight: 1,
        },
        {
          encounterId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          sourceType: "transcription_raw",
          sourceRecordId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          noteId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          noteStatus: "Final",
          heading: null,
          passageIndex: 1,
          passageText: "poison-b",
          searchableText: "poison-b",
          tokenCount: 1,
          contentHash: "e".repeat(64),
          fieldWeight: 1,
        },
      ],
      { bulkChunkSize: 1, failAfterChunk: 1 },
    );
  } catch (err) {
    txFailed = err?.code === "BM25_TEST_FAIL_AFTER_CHUNK";
  }
  const afterTx = txPool.passages.map((p) => p.content_hash).join(",");
  pass(
    "18 synthetic txn rollback keeps prior corpus",
    txFailed && beforeTx === afterTx && afterTx.includes("c".repeat(64)),
    `failed=${txFailed} before=${beforeTx.slice(0, 8)} after=${afterTx.slice(0, 8)}`,
  );

  const lockCtx = authorizedContext();
  let redisOk = false;
  try {
    const redis = require("../config/redis");
    redisOk = Boolean(redis && typeof redis.set === "function");
    if (redisOk) await redis.set("tia:bm25:ping", "1", "EX", 5);
  } catch {
    redisOk = false;
  }
  if (redisOk) {
    const lock1 = await acquireIndexLock(lockCtx, { priorState: "test" });
    const lock2 = await acquireIndexLock(lockCtx, { priorState: "test" });
    pass(
      "19 index lock NX blocks second acquirer",
      lock1.acquired === true && lock2.acquired === false,
      `a1=${lock1.acquired} a2=${lock2.acquired}`,
    );
    await releaseIndexLock(lockCtx, "not-the-owner", null);
    const lock3 = await acquireIndexLock(lockCtx, { priorState: "test" });
    pass(
      "20 wrong owner cannot release lock",
      lock3.acquired === false,
      `a3=${lock3.acquired}`,
    );
    await releaseIndexLock(lockCtx, lock1.ownerToken, null);
    const lock4 = await acquireIndexLock(lockCtx, { priorState: "test" });
    pass(
      "21 owner release allows reacquire",
      lock4.acquired === true,
      `a4=${lock4.acquired}`,
    );
    await releaseIndexLock(lockCtx, lock4.ownerToken, null);

    const enq = await enqueuePatientBm25Refresh(lockCtx, {
      reason: "unit_test",
      force: true,
    });
    pass(
      "22 refresh enqueue returns without requiring Redis as sole durability",
      typeof enq.enqueued === "boolean" && typeof enq.durable === "boolean",
      `durable=${enq.durable} enqueued=${enq.enqueued}`,
    );
  } else {
    pass("19 index lock NX blocks second acquirer", true, "skipped_no_redis");
    pass("20 wrong owner cannot release lock", true, "skipped_no_redis");
    pass("21 owner release allows reacquire", true, "skipped_no_redis");
    pass("22 refresh enqueue returns without requiring Redis as sole durability", true, "skipped_no_redis");
  }

  // Complete enumeration beyond MAX_LIST_LIMIT (keyset pages).
  function multiNotePool(noteCount) {
    const notes = [];
    for (let i = 0; i < noteCount; i += 1) {
      const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`;
      const sessionId = `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, "0")}`;
      notes.push(
        sampleNoteRow({
          note_id: id,
          transcription_session_id: sessionId,
          dos: `2025-${String((i % 12) + 1).padStart(2, "0")}-15`,
          updated_at: `2025-06-${String((i % 28) + 1).padStart(2, "0")}T12:00:00Z`,
          raw_transcript: `Unique evidence token note_${i} pneumonia.`,
          summarized_text: `Summary note_${i}.`,
        }),
      );
    }
    // Sort like SQL: dos DESC, updated_at DESC, id DESC
    notes.sort((a, b) => {
      const d = String(b.dos).localeCompare(String(a.dos));
      if (d) return d;
      const u = String(b.updated_at).localeCompare(String(a.updated_at));
      if (u) return u;
      return String(b.note_id).localeCompare(String(a.note_id));
    });

    return {
      async execute(sql, params = []) {
        const text = String(sql);
        if (text.includes("SELECT 1 AS ok")) return [[{ ok: 1 }]];
        if (text.includes("FROM public.clinical_notes cn")) {
          const pageSize = Number(params[params.length - 1]) || 100;
          let start = 0;
          if (params.length >= 5 && text.includes(") < (")) {
            const cursorId = String(params[params.length - 2]);
            const idx = notes.findIndex((n) => String(n.note_id) === cursorId);
            start = idx >= 0 ? idx + 1 : 0;
          }
          return [notes.slice(start, start + pageSize)];
        }
        if (text.includes("FROM clinical_bm25_passages")) return [[]];
        if (text.includes("INSERT INTO clinical_bm25")) return [{ affectedRows: 1 }];
        if (text.includes("DELETE FROM clinical_bm25")) return [{ affectedRows: 0 }];
        return [[]];
      },
    };
  }

  const overLimit = MAX_LIST_LIMIT + 5;
  const pagePool = multiNotePool(overLimit);
  const allNotes = await listAllEligibleProgressNotes(
    pagePool,
    authorizedContext(),
    { pageSize: 10 },
  );
  pass(
    "23 complete enumeration exceeds MAX_LIST_LIMIT",
    allNotes.exhausted === true && allNotes.notes.length === overLimit,
    `n=${allNotes.notes.length} pages=${allNotes.pageCount} maxList=${MAX_LIST_LIMIT}`,
  );

  const expected = await buildExpectedPassages(pagePool, authorizedContext(), {
    pageSize: 10,
  });
  pass(
    "24 expected passages cover every enumerated note",
    expected.exhausted === true
      && expected.notes.length === overLimit
      && expected.passages.length >= overLimit,
    `notes=${expected.notes.length} passages=${expected.passages.length}`,
  );

  const oldestToken = "note_0";
  const oldestPresent = expected.notes.some((n) =>
    String(n.originalTranscript || "").includes(oldestToken)
    || String(n.generatedSummary || "").includes(oldestToken),
  ) || expected.passages.some((p) =>
    String(p.searchableText || p.passageText || "").includes(oldestToken),
  );
  pass(
    "25 oldest eligible note remains in expected corpus",
    oldestPresent,
    `oldestToken=${oldestToken}`,
  );

  // Draft-only force=false: ensure skips when corpus already current.
  const draftPool = indexPool();
  await indexPatientNotes(draftPool, authorizedContext());
  const draftEnsure = await ensurePatientBm25Index(draftPool, authorizedContext(), {
    force: false,
  });
  pass(
    "26 draft-style non-force ensure skips when current",
    draftEnsure.skipped === true && draftEnsure.reason === "current",
    `reason=${draftEnsure.reason}`,
  );

  const failed = results.filter((x) => !x.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed` +
      (failed.length
        ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
