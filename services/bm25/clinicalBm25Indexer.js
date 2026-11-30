// =====================================================
// Durable BM25 indexer (patient-scoped)
// =====================================================
// Completeness-aware indexing with transactional bulk upsert.
// Idempotent by (source_type, source_record_id, passage_index).
// Does not change BM25 scoring. Live search remains the fallback.
//
// Durable refresh uses a PostgreSQL outbox (clinical_bm25_refresh_jobs)
// mirroring the clinical vector worker pattern. Redis remains an optional
// accelerator only — never the sole durability guarantee. setImmediate is
// only an accelerator. Chart-load assess/ensure remains a reconciliation path.

const { randomUUID } = require("crypto");
const {
  AuthorizationError,
  assertPatientInPractice,
} = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const {
  listAllEligibleProgressNotes,
} = require("../progressNoteService");
const { passagesFromEvidence } = require("./clinicalPassageExtractor");
const { tokenizeForSearch } = require("./clinicalSearchText");
const { logInfo, logError } = require("../../utils/safeLog");

const BULK_INSERT_CHUNK = 100;
const BM25_REFRESH_SOURCE = "bm25_patient_refresh";
const INDEX_LOCK_TTL_SECONDS = 600;
const FAILED_LOCK_TTL_SECONDS = 120;
const REFRESH_QUEUE_KEY = "tia:bm25:refresh:ready";
const REFRESH_META_PREFIX = "tia:bm25:refresh:meta:";
const REFRESH_WORKER_POLL_MS = 5000;
const REFRESH_BACKOFF_BASE_MS = 5000;
const REFRESH_BACKOFF_MAX_MS = 5 * 60 * 1000;
const REFRESH_MAX_ATTEMPTS = 8;

const INDEX_STATES = Object.freeze({
  NEVER_INDEXED: "never_indexed",
  CURRENT: "current",
  PARTIAL: "partial",
  STALE: "stale",
  IN_PROGRESS: "in_progress",
  FAILED: "failed",
});

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function isBm25IndexOnLoadEnabled() {
  const raw = process.env.CLINICAL_BM25_INDEX_ON_LOAD;
  if (raw == null || raw === "") {
    return String(process.env.CLINICAL_BM25_ENABLED || "true").toLowerCase() !== "false";
  }
  return String(raw).toLowerCase() !== "false";
}

function isBm25RefreshWorkerEnabled() {
  const raw = process.env.CLINICAL_BM25_REFRESH_WORKER_ENABLED;
  if (raw == null || raw === "") {
    return isBm25IndexOnLoadEnabled();
  }
  return String(raw).toLowerCase() !== "false";
}

function indexLockKey(clinicalContext) {
  return `tia:bm25:index:${clinicalContext.practiceId}:${clinicalContext.patientId}`;
}

function refreshMemberKey(clinicalContext) {
  return `${clinicalContext.practiceId}:${clinicalContext.patientId}`;
}

function refreshMetaKey(member) {
  return `${REFRESH_META_PREFIX}${member}`;
}

function passageIdentity(p) {
  return `${p.sourceType}|${p.sourceRecordId}|${p.passageIndex}`;
}

function getRedis() {
  try {
    const redis = require("../../config/redis");
    if (!redis || typeof redis.get !== "function") return null;
    return redis;
  } catch {
    return null;
  }
}

async function withExecutor(pool, fn) {
  if (typeof pool.getConnection === "function") {
    const connection = await pool.getConnection();
    try {
      return await fn(connection, true);
    } finally {
      connection.release();
    }
  }
  return fn(pool, false);
}

async function buildExpectedPassages(pool, clinicalContext, options = {}) {
  // Complete eligible-note enumeration (keyset pages). Never capped at 50.
  const enumerated = await listAllEligibleProgressNotes(pool, clinicalContext, {
    pageSize: options.pageSize,
    signedOnly: Boolean(options.signedOnly),
  });
  const notes = enumerated.notes;
  const passages = [];
  for (const evidence of notes) {
    passages.push(
      ...passagesFromEvidence(evidence, {
        patientId: clinicalContext.patientId,
        practiceId: clinicalContext.practiceId,
      }),
    );
  }
  return {
    notes,
    passages,
    pageCount: enumerated.pageCount,
    exhausted: enumerated.exhausted === true,
  };
}

async function loadIndexedPassageMeta(pool, clinicalContext) {
  try {
    const [rows] = await pool.execute(
      `
        SELECT
          source_type,
          source_record_id::text AS source_record_id,
          passage_index,
          content_hash,
          note_id::text AS note_id
        FROM clinical_bm25_passages
        WHERE patient_id = ?
          AND practice_id = ?
      `,
      [clinicalContext.patientId, clinicalContext.practiceId],
    );
    return rows || [];
  } catch {
    return [];
  }
}

async function countPatientBm25Passages(pool, clinicalContext) {
  try {
    const [rows] = await pool.execute(
      `
        SELECT COUNT(*)::int AS n
          FROM clinical_bm25_passages
         WHERE patient_id = ?
           AND practice_id = ?
      `,
      [clinicalContext.patientId, clinicalContext.practiceId],
    );
    return Number(rows?.[0]?.n) || 0;
  } catch {
    return 0;
  }
}

async function readIndexLock(clinicalContext) {
  try {
    const redis = getRedis();
    if (!redis) return null;
    const raw = await redis.get(indexLockKey(clinicalContext));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Acquire NX lock with owner token. Stale locks expire via TTL.
 * Returns { acquired, ownerToken } — ownerToken is null when not acquired
 * (unless Redis unavailable, in which case acquired=true for local progress).
 */
async function acquireIndexLock(clinicalContext, meta = {}) {
  const ownerToken = randomUUID();
  try {
    const redis = getRedis();
    if (!redis || typeof redis.set !== "function") {
      return { acquired: true, ownerToken };
    }
    const payload = JSON.stringify({
      state: INDEX_STATES.IN_PROGRESS,
      startedAt: new Date().toISOString(),
      ownerToken,
      ...meta,
    });
    const result = await redis.set(
      indexLockKey(clinicalContext),
      payload,
      "EX",
      INDEX_LOCK_TTL_SECONDS,
      "NX",
    );
    return { acquired: result === "OK", ownerToken: result === "OK" ? ownerToken : null };
  } catch {
    return { acquired: true, ownerToken };
  }
}

/**
 * Release or mark failed only when this worker owns the lock.
 * Avoids deleting another worker's lock after TTL expiry + reacquire.
 */
async function releaseIndexLock(clinicalContext, ownerToken, finalState = null) {
  try {
    const redis = getRedis();
    if (!redis) return;
    const key = indexLockKey(clinicalContext);
    const raw = typeof redis.get === "function" ? await redis.get(key) : null;
    if (!raw) return;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (ownerToken && parsed?.ownerToken && parsed.ownerToken !== ownerToken) {
      return;
    }
    if (!finalState) {
      if (typeof redis.del === "function") await redis.del(key);
      return;
    }
    if (typeof redis.set !== "function") return;
    await redis.set(
      key,
      JSON.stringify({
        state: finalState,
        finishedAt: new Date().toISOString(),
        ownerToken: ownerToken || null,
      }),
      "EX",
      FAILED_LOCK_TTL_SECONDS,
    );
  } catch {
    // ignore
  }
}

/**
 * Compare eligible live notes/passages with durable rows.
 * Nonzero passage count alone is not treated as complete.
 */
async function assessPatientBm25Index(pool, clinicalContext, options = {}) {
  requireWritablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const lock = await readIndexLock(clinicalContext);
  if (lock?.state === INDEX_STATES.IN_PROGRESS) {
    return {
      state: INDEX_STATES.IN_PROGRESS,
      indexedPassageCount: await countPatientBm25Passages(pool, clinicalContext),
      expectedPassageCount: null,
      missingNoteIds: [],
      staleHashCount: 0,
      orphanIndexedCount: 0,
      lock,
    };
  }
  if (lock?.state === INDEX_STATES.FAILED && options.ignoreFailedLock !== true) {
    // Failed marker does not block assessment; callers may reindex.
  }

  const {
    notes,
    passages: expected,
    exhausted: enumerationExhausted,
    pageCount: enumerationPageCount,
  } = await buildExpectedPassages(pool, clinicalContext, options);

  // Never report current when eligible notes were not fully enumerated.
  if (enumerationExhausted === false) {
    return {
      state: INDEX_STATES.PARTIAL,
      expectedNoteCount: notes.length,
      expectedPassageCount: expected.length,
      indexedPassageCount: await countPatientBm25Passages(pool, clinicalContext),
      matchedHashCount: 0,
      staleHashCount: 0,
      missingPassageCount: null,
      missingNoteIds: [],
      orphanIndexedCount: 0,
      needsReindex: true,
      enumerationExhausted: false,
      enumerationPageCount,
      expected,
      notes,
    };
  }

  const indexed = await loadIndexedPassageMeta(pool, clinicalContext);
  const expectedByKey = new Map(expected.map((p) => [passageIdentity(p), p]));
  const indexedByKey = new Map(
    indexed.map((row) => [
      `${row.source_type}|${row.source_record_id}|${row.passage_index}`,
      row,
    ]),
  );

  const expectedNoteIds = new Set(
    notes.map((n) => String(n.noteId || "")).filter(Boolean),
  );
  const indexedNoteIds = new Set(
    indexed.map((row) => String(row.note_id || "")).filter(Boolean),
  );
  const missingNoteIds = [...expectedNoteIds].filter((id) => !indexedNoteIds.has(id));

  let staleHashCount = 0;
  let matchedHashCount = 0;
  for (const [key, expectedPassage] of expectedByKey) {
    const row = indexedByKey.get(key);
    if (!row) continue;
    if (String(row.content_hash) !== String(expectedPassage.contentHash)) {
      staleHashCount += 1;
    } else {
      matchedHashCount += 1;
    }
  }

  const missingPassageCount = [...expectedByKey.keys()].filter(
    (key) => !indexedByKey.has(key),
  ).length;
  const orphanIndexedCount = [...indexedByKey.keys()].filter(
    (key) => !expectedByKey.has(key),
  ).length;

  let state = INDEX_STATES.CURRENT;
  if (indexed.length === 0 && expected.length === 0) {
    state = INDEX_STATES.CURRENT;
  } else if (indexed.length === 0) {
    state = INDEX_STATES.NEVER_INDEXED;
  } else if (staleHashCount > 0) {
    state = INDEX_STATES.STALE;
  } else if (missingPassageCount > 0 || missingNoteIds.length > 0) {
    state = INDEX_STATES.PARTIAL;
  } else if (orphanIndexedCount > 0) {
    state = INDEX_STATES.STALE;
  }

  return {
    state,
    expectedNoteCount: notes.length,
    expectedPassageCount: expected.length,
    indexedPassageCount: indexed.length,
    matchedHashCount,
    staleHashCount,
    missingPassageCount,
    missingNoteIds,
    orphanIndexedCount,
    needsReindex:
      state === INDEX_STATES.NEVER_INDEXED
      || state === INDEX_STATES.PARTIAL
      || state === INDEX_STATES.STALE,
    enumerationExhausted: true,
    enumerationPageCount,
    expected,
    notes,
  };
}

function chunkArray(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

async function bulkUpsertPassages(executor, clinicalContext, passages, options = {}) {
  const chunkSize = Math.max(1, Number(options.bulkChunkSize) || BULK_INSERT_CHUNK);
  const failAfterChunk = Number(options.failAfterChunk);
  const chunks = chunkArray(passages, chunkSize);
  let chunkIndex = 0;
  for (const chunk of chunks) {
    chunkIndex += 1;
    const values = [];
    const params = [];
    for (const p of chunk) {
      values.push("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      params.push(
        clinicalContext.patientId,
        p.encounterId,
        clinicalContext.practiceId,
        p.sourceType,
        p.sourceRecordId,
        p.noteId,
        p.noteStatus,
        null,
        p.heading,
        p.passageIndex,
        p.passageText,
        p.searchableText,
        p.tokenCount || 0,
        p.contentHash,
        p.fieldWeight || 1,
      );
    }
    await executor.execute(
      `
        INSERT INTO clinical_bm25_passages (
          patient_id, encounter_id, practice_id, source_type, source_record_id,
          note_id, note_status, note_type, heading, passage_index,
          passage_text, searchable_text, token_count, content_hash, field_weight
        ) VALUES ${values.join(", ")}
        ON CONFLICT (source_type, source_record_id, passage_index)
        DO UPDATE SET
          patient_id = EXCLUDED.patient_id,
          encounter_id = EXCLUDED.encounter_id,
          practice_id = EXCLUDED.practice_id,
          passage_text = EXCLUDED.passage_text,
          searchable_text = EXCLUDED.searchable_text,
          token_count = EXCLUDED.token_count,
          content_hash = EXCLUDED.content_hash,
          field_weight = EXCLUDED.field_weight,
          note_id = EXCLUDED.note_id,
          note_status = EXCLUDED.note_status,
          heading = EXCLUDED.heading,
          updated_at = NOW()
      `,
      params,
    );
    if (Number.isFinite(failAfterChunk) && failAfterChunk > 0 && chunkIndex >= failAfterChunk) {
      const err = new Error("BM25_TEST_FAIL_AFTER_CHUNK");
      err.code = "BM25_TEST_FAIL_AFTER_CHUNK";
      err.chunkIndex = chunkIndex;
      throw err;
    }
  }
}

/**
 * Upsert current passages, then delete orphans for this patient/practice.
 * Uses a real pg transaction when pool.getConnection is available so a
 * mid-chunk failure rolls back earlier chunks (no partial replacement).
 */
async function replacePatientPassages(pool, clinicalContext, passages, options = {}) {
  await withExecutor(pool, async (executor, transactional) => {
    if (transactional && typeof executor.beginTransaction === "function") {
      await executor.beginTransaction();
    }
    try {
      if (passages.length) {
        await bulkUpsertPassages(executor, clinicalContext, passages, options);
      }

      if (!passages.length) {
        await executor.execute(
          `
            DELETE FROM clinical_bm25_passages
            WHERE patient_id = ?
              AND practice_id = ?
          `,
          [clinicalContext.patientId, clinicalContext.practiceId],
        );
      } else {
        const keys = passages.map((p) => [
          p.sourceType,
          String(p.sourceRecordId),
          Number(p.passageIndex),
        ]);
        const tuples = keys.map(() => "(?, ?::uuid, ?::int)").join(", ");
        const params = [
          clinicalContext.patientId,
          clinicalContext.practiceId,
        ];
        for (const [sourceType, sourceRecordId, passageIndex] of keys) {
          params.push(sourceType, sourceRecordId, passageIndex);
        }
        await executor.execute(
          `
            DELETE FROM clinical_bm25_passages p
            WHERE p.patient_id = ?
              AND p.practice_id = ?
              AND NOT EXISTS (
                SELECT 1
                  FROM (VALUES ${tuples}) AS keep(source_type, source_record_id, passage_index)
                 WHERE keep.source_type = p.source_type
                   AND keep.source_record_id = p.source_record_id
                   AND keep.passage_index = p.passage_index
              )
          `,
          params,
        );
      }

      if (transactional && typeof executor.commit === "function") {
        await executor.commit();
      }
    } catch (err) {
      if (transactional && typeof executor.rollback === "function") {
        await executor.rollback();
      }
      throw err;
    }
  });
}

async function refreshPracticeCorpusStats(pool, practiceId) {
  const scopeKey = `practice:${practiceId}`;
  const [rows] = await pool.execute(
    `
      SELECT searchable_text
      FROM clinical_bm25_passages
      WHERE practice_id = ?
    `,
    [practiceId],
  );

  const termDocFreq = {};
  let totalTokens = 0;
  for (const row of rows || []) {
    const tokens = tokenizeForSearch(row.searchable_text);
    totalTokens += tokens.length;
    const seen = new Set(tokens);
    for (const t of seen) {
      termDocFreq[t] = (termDocFreq[t] || 0) + 1;
    }
  }
  const docCount = (rows || []).length;
  const avgDocLength = docCount ? totalTokens / docCount : 0;

  await pool.execute(
    `
      INSERT INTO clinical_bm25_corpus_stats (
        scope_key, scope_type, practice_id, doc_count, total_token_count,
        avg_doc_length, term_doc_freq, index_version, updated_at
      ) VALUES (
        ?, 'practice', ?, ?, ?,
        ?, ?::jsonb, 1, NOW()
      )
      ON CONFLICT (scope_key) DO UPDATE SET
        doc_count = EXCLUDED.doc_count,
        total_token_count = EXCLUDED.total_token_count,
        avg_doc_length = EXCLUDED.avg_doc_length,
        term_doc_freq = EXCLUDED.term_doc_freq,
        index_version = clinical_bm25_corpus_stats.index_version + 1,
        updated_at = NOW()
    `,
    [
      scopeKey,
      practiceId,
      docCount,
      totalTokens,
      avgDocLength,
      JSON.stringify(termDocFreq),
    ],
  );

  return { docCount, totalTokens, avgDocLength };
}

async function readRefreshMeta(member) {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(refreshMetaKey(member));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeRefreshMeta(member, meta) {
  const redis = getRedis();
  if (!redis || typeof redis.set !== "function") return false;
  await redis.set(
    refreshMetaKey(member),
    JSON.stringify(meta),
    "EX",
    7 * 24 * 60 * 60,
  );
  return true;
}

async function outboxTableAvailable(pool) {
  try {
    await pool.execute(
      `SELECT 1 FROM clinical_bm25_refresh_jobs LIMIT 0`,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Database-durable, coalesced enqueue by practice/patient.
 * Redis meta/ZSET is an optional accelerator only.
 */
async function enqueuePatientBm25Refresh(clinicalContext, options = {}) {
  const member = refreshMemberKey(clinicalContext);
  const reason = options.reason || "refresh";
  const force = options.force === true;
  const now = Date.now();
  let revision = null;
  let dbDurable = false;

  const pool = options.pool || null;
  if (pool) {
    try {
      const [result] = await pool.execute(
        `
          INSERT INTO clinical_bm25_refresh_jobs (
            practice_id, patient_id, reason, force, actor_id,
            available_at, attempts, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?,
            NOW(), 0, NOW()
          )
          ON CONFLICT (practice_id, patient_id) DO UPDATE
            SET revision = clinical_bm25_refresh_jobs.revision + 1,
                available_at = NOW(),
                attempts = 0,
                dead_letter_at = NULL,
                last_error_code = NULL,
                reason = EXCLUDED.reason,
                force = clinical_bm25_refresh_jobs.force OR EXCLUDED.force,
                actor_id = COALESCE(EXCLUDED.actor_id, clinical_bm25_refresh_jobs.actor_id),
                claimed_until = NULL,
                updated_at = NOW()
          RETURNING revision
        `,
        [
          clinicalContext.practiceId,
          clinicalContext.patientId,
          reason,
          force,
          clinicalContext.actorId || null,
        ],
      );
      revision = Number(result?.rows?.[0]?.revision || result?.[0]?.revision) || 1;
      dbDurable = true;
    } catch (err) {
      // Table may not be migrated yet — fall through to Redis accelerator + reconcile.
      logInfo("bm25.refresh.outbox_unavailable", {
        reason,
        error: err?.code || err?.name || "Error",
      });
    }
  }

  // Redis accelerator (not claimed as DB durability).
  const redis = getRedis();
  if (redis && typeof redis.zadd === "function") {
    try {
      const prior = (await readRefreshMeta(member)) || {};
      const redisRevision = revision || Number(prior.revision || 0) + 1;
      revision = redisRevision;
      await writeRefreshMeta(member, {
        practiceId: String(clinicalContext.practiceId),
        patientId: String(clinicalContext.patientId),
        actorId: clinicalContext.actorId ? String(clinicalContext.actorId) : null,
        revision: redisRevision,
        reason,
        force,
        attempts: 0,
        lastError: null,
        enqueuedAt: new Date().toISOString(),
        availableAtMs: now,
        lastFailureAt: prior.lastFailureAt || null,
        lastSuccessAt: prior.lastSuccessAt || null,
        lockContention: Number(prior.lockContention || 0),
        dbDurable,
      });
      await redis.zadd(REFRESH_QUEUE_KEY, now, member);
    } catch (err) {
      logError("bm25.refresh.redis_accelerator", err);
    }
  }

  logInfo("bm25.refresh.enqueued", {
    reason,
    revision,
    durable: dbDurable,
    redisAccelerator: Boolean(redis),
    force,
  });

  return {
    enqueued: dbDurable || Boolean(redis),
    durable: dbDurable,
    member,
    revision,
  };
}

async function getRefreshQueueDepth(pool = null) {
  if (pool) {
    try {
      const [rows] = await pool.execute(
        `
          SELECT COUNT(*)::int AS n
            FROM clinical_bm25_refresh_jobs
           WHERE dead_letter_at IS NULL
             AND available_at <= NOW()
             AND (claimed_until IS NULL OR claimed_until < NOW())
        `,
      );
      return Number(rows?.[0]?.n) || 0;
    } catch {
      // fall through
    }
  }
  const redis = getRedis();
  if (!redis || typeof redis.zcard !== "function") return 0;
  try {
    return Number(await redis.zcard(REFRESH_QUEUE_KEY)) || 0;
  } catch {
    return 0;
  }
}

async function claimOutboxJobs(pool, limit) {
  const [result] = await pool.execute(
    `
      WITH ready AS (
        SELECT practice_id, patient_id
          FROM clinical_bm25_refresh_jobs
         WHERE available_at <= NOW()
           AND dead_letter_at IS NULL
           AND (claimed_until IS NULL OR claimed_until < NOW())
         ORDER BY available_at, patient_id
         LIMIT ?
         FOR UPDATE SKIP LOCKED
      )
      UPDATE clinical_bm25_refresh_jobs q
         SET claimed_until = NOW() + INTERVAL '20 minutes',
             attempts = attempts + 1,
             updated_at = NOW()
        FROM ready r
       WHERE q.practice_id = r.practice_id
         AND q.patient_id = r.patient_id
      RETURNING q.practice_id, q.patient_id, q.revision, q.attempts,
                q.force, q.reason, q.actor_id, q.available_at
    `,
    [limit],
  );
  return result?.rows || result || [];
}

async function completeOutboxJob(pool, job, { ok, errorCode = null, backoffMs = null }) {
  if (ok) {
    await pool.execute(
      `
        UPDATE clinical_bm25_refresh_jobs
           SET claimed_until = NULL,
               last_error_code = NULL,
               last_success_at = NOW(),
               force = FALSE,
               updated_at = NOW()
         WHERE practice_id = ?
           AND patient_id = ?
           AND revision = ?
      `,
      [job.practice_id, job.patient_id, job.revision],
    );
    // Delete completed job when no newer revision superseded it.
    await pool.execute(
      `
        DELETE FROM clinical_bm25_refresh_jobs
         WHERE practice_id = ?
           AND patient_id = ?
           AND revision = ?
           AND dead_letter_at IS NULL
           AND force = FALSE
      `,
      [job.practice_id, job.patient_id, job.revision],
    );
    return;
  }

  const attempts = Number(job.attempts) || 1;
  if (attempts >= REFRESH_MAX_ATTEMPTS) {
    await pool.execute(
      `
        UPDATE clinical_bm25_refresh_jobs
           SET claimed_until = NULL,
               last_error_code = ?,
               dead_letter_at = NOW(),
               updated_at = NOW()
         WHERE practice_id = ?
           AND patient_id = ?
           AND revision = ?
      `,
      [errorCode || "Error", job.practice_id, job.patient_id, job.revision],
    );
    return;
  }

  await pool.execute(
    `
      UPDATE clinical_bm25_refresh_jobs
         SET claimed_until = NULL,
             last_error_code = ?,
             available_at = NOW() + (? || ' milliseconds')::interval,
             updated_at = NOW()
       WHERE practice_id = ?
         AND patient_id = ?
         AND revision = ?
    `,
    [
      errorCode || "Error",
      String(backoffMs || REFRESH_BACKOFF_BASE_MS),
      job.practice_id,
      job.patient_id,
      job.revision,
    ],
  );
}

/**
 * Process ready refresh jobs from the Postgres outbox (primary),
 * then drain any Redis accelerator entries.
 */
async function processBm25RefreshQueueOnce(pool, options = {}) {
  const limit = Math.max(1, Number(options.limit) || 3);
  let processed = 0;
  let skipped = 0;
  let reason = "ok";

  const hasOutbox = await outboxTableAvailable(pool);
  if (hasOutbox) {
    let jobs = [];
    try {
      jobs = await claimOutboxJobs(pool, limit);
    } catch (err) {
      logError("bm25.refresh.claim_outbox", err);
      reason = "claim_failed";
    }

    for (const job of jobs) {
      const clinicalContext = {
        actorId: job.actor_id || options.actorId || "bm25-refresh-worker",
        practiceId: String(job.practice_id),
        patientId: String(job.patient_id),
        epoch: 1,
      };
      const started = Date.now();
      const availableAtMs = job.available_at
        ? new Date(job.available_at).getTime()
        : null;
      const queueDelayMs = availableAtMs
        ? Math.max(0, started - availableAtMs)
        : null;
      try {
        const result = await ensurePatientBm25Index(pool, clinicalContext, {
          force: job.force === true,
          refreshRevision: job.revision,
        });
        await completeOutboxJob(pool, job, { ok: true });
        const member = refreshMemberKey(clinicalContext);
        const prior = (await readRefreshMeta(member)) || {};
        await writeRefreshMeta(member, {
          ...prior,
          revision: job.revision,
          lastSuccessAt: new Date().toISOString(),
          lastDurationMs: Date.now() - started,
          lastQueueDelayMs: queueDelayMs,
          lastResultReason: result?.reason || null,
          attempts: 0,
          lastError: null,
          dbDurable: true,
        });
        // Clear Redis accelerator entry if present.
        const redis = getRedis();
        if (redis && typeof redis.zrem === "function") {
          await redis.zrem(REFRESH_QUEUE_KEY, member);
        }
        logInfo("bm25.refresh.processed", {
          revision: job.revision,
          durationMs: Date.now() - started,
          queueDelayMs,
          reason: result?.reason || null,
          skipped: Boolean(result?.skipped),
          passageCount: result?.passageCount ?? null,
          via: "postgres_outbox",
        });
        processed += 1;
      } catch (err) {
        const status = Number(err?.status) || 0;
        const authDead = status === 401 || status === 403 || status === 404;
        const attempts = authDead
          ? REFRESH_MAX_ATTEMPTS
          : Number(job.attempts) || 1;
        const backoff = Math.min(
          REFRESH_BACKOFF_MAX_MS,
          REFRESH_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 6),
        );
        await completeOutboxJob(pool, {
          ...job,
          attempts,
        }, {
          ok: false,
          errorCode: err?.code || err?.name || "Error",
          backoffMs: backoff,
        });
        logError("bm25.refresh.failed", err);
        logInfo("bm25.refresh.retry_scheduled", {
          attempts,
          backoffMs: backoff,
          dead: attempts >= REFRESH_MAX_ATTEMPTS,
          via: "postgres_outbox",
        });
        skipped += 1;
      }
    }
    if (!jobs.length && reason === "ok") reason = "empty";
  } else {
    reason = "outbox_unavailable";
  }

  // Redis accelerator drain (best-effort; not DB-durable alone).
  const redis = getRedis();
  if (redis && typeof redis.zrangebyscore === "function") {
    const now = Date.now();
    let members = [];
    try {
      members = await redis.zrangebyscore(
        REFRESH_QUEUE_KEY,
        0,
        now,
        "LIMIT",
        0,
        limit,
      );
    } catch {
      members = [];
    }
    for (const member of members || []) {
      const removed = await redis.zrem(REFRESH_QUEUE_KEY, member);
      if (!removed) continue;
      const meta = (await readRefreshMeta(member)) || {};
      const [practiceId, patientId] = String(member).split(":");
      if (!practiceId || !patientId) continue;
      // Prefer re-enqueue into Postgres when available so Redis loss cannot drop work.
      if (hasOutbox) {
        try {
          await assertPatientInPractice(pool, patientId, practiceId);
          await enqueuePatientBm25Refresh(
            {
              actorId: meta.actorId || "bm25-refresh-worker",
              practiceId,
              patientId,
              epoch: 1,
            },
            {
              pool,
              reason: meta.reason || "redis_accelerator_promote",
              force: meta.force === true,
            },
          );
        } catch {
          // Drop invalid accelerator entries (e.g. synthetic unit-test keys).
        }
        skipped += 1;
        continue;
      }
      const clinicalContext = {
        actorId: meta.actorId || options.actorId || "bm25-refresh-worker",
        practiceId,
        patientId,
        epoch: 1,
      };
      try {
        await ensurePatientBm25Index(pool, clinicalContext, {
          force: meta.force === true,
          refreshRevision: meta.revision,
        });
        processed += 1;
        reason = "ok";
      } catch (err) {
        logError("bm25.refresh.redis_process", err);
        skipped += 1;
      }
    }
  }

  return { processed, skipped, reason, outbox: hasOutbox };
}

let refreshWorkerStarted = false;

function startClinicalBm25RefreshWorker() {
  if (refreshWorkerStarted) return;
  if (!isBm25RefreshWorkerEnabled()) return;
  refreshWorkerStarted = true;
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const db = require("../../config/db");
      const pool = await db.getPool();
      await processBm25RefreshQueueOnce(pool);
    } catch (error) {
      console.error(
        "Clinical BM25 refresh worker unavailable",
        error?.code || error?.name || "Error",
      );
    } finally {
      polling = false;
    }
  };
  setTimeout(poll, 2000).unref?.();
  setInterval(poll, REFRESH_WORKER_POLL_MS).unref?.();
  logInfo("bm25.refresh.worker_started", { pollMs: REFRESH_WORKER_POLL_MS });
}

async function indexPatientNotes(pool, clinicalContext, options = {}) {
  requireWritablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const started = Date.now();
  const { notes, passages } = options.expectedPassages
    ? {
      notes: options.expectedNotes || [],
      passages: options.expectedPassages,
    }
    : await buildExpectedPassages(pool, clinicalContext, options);

  // If a newer refresh was enqueued while we built passages, abort before
  // writing so an older corpus cannot overwrite newer source state.
  if (options.refreshRevision != null) {
    let currentRevision = null;
    try {
      const [rows] = await pool.execute(
        `
          SELECT revision
            FROM clinical_bm25_refresh_jobs
           WHERE practice_id = ? AND patient_id = ?
        `,
        [clinicalContext.practiceId, clinicalContext.patientId],
      );
      if (rows?.[0]?.revision != null) {
        currentRevision = Number(rows[0].revision);
      }
    } catch {
      const member = refreshMemberKey(clinicalContext);
      const meta = await readRefreshMeta(member);
      if (meta?.revision != null) currentRevision = Number(meta.revision);
    }
    if (currentRevision != null && currentRevision > Number(options.refreshRevision)) {
      logInfo("bm25.index.aborted_stale_job", {
        jobRevision: options.refreshRevision,
        currentRevision,
      });
      return {
        ok: true,
        aborted: true,
        reason: "stale_job_revision",
        noteCount: notes.length,
        passageCount: passages.length,
        durationMs: Date.now() - started,
      };
    }
  }

  await replacePatientPassages(pool, clinicalContext, passages, options);
  const stats = await refreshPracticeCorpusStats(
    pool,
    clinicalContext.practiceId,
  );

  logInfo("bm25.index.patient", {
    patientScoped: true,
    noteCount: notes.length,
    passageCount: passages.length,
    docCount: stats.docCount,
    durationMs: Date.now() - started,
  });

  return {
    ok: true,
    noteCount: notes.length,
    passageCount: passages.length,
    corpus: stats,
    durationMs: Date.now() - started,
  };
}

/**
 * Ensure durable BM25 index is complete and current for the patient.
 * Detects never/partial/stale via content hashes; recovers with upsert+orphan delete.
 */
async function ensurePatientBm25Index(pool, clinicalContext, options = {}) {
  if (!isBm25IndexOnLoadEnabled() && options.force !== true) {
    return { ok: true, skipped: true, reason: "disabled" };
  }
  requireWritablePatientContext(clinicalContext);
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  const assessment = await assessPatientBm25Index(pool, clinicalContext, options);
  if (assessment.state === INDEX_STATES.IN_PROGRESS && options.force !== true) {
    return {
      ok: true,
      skipped: true,
      reason: "in_progress",
      assessment,
    };
  }
  if (!assessment.needsReindex && options.force !== true) {
    return {
      ok: true,
      skipped: true,
      reason: "current",
      passageCount: assessment.indexedPassageCount,
      assessment,
    };
  }

  const lock = await acquireIndexLock(clinicalContext, {
    priorState: assessment.state,
    refreshRevision: options.refreshRevision ?? null,
  });
  if (!lock.acquired && options.force !== true) {
    const meta = await readRefreshMeta(refreshMemberKey(clinicalContext));
    if (meta) {
      await writeRefreshMeta(refreshMemberKey(clinicalContext), {
        ...meta,
        lockContention: Number(meta.lockContention || 0) + 1,
      });
    }
    logInfo("bm25.index.lock_contention", { priorState: assessment.state });
    return {
      ok: true,
      skipped: true,
      reason: "in_progress",
      assessment,
    };
  }
  if (!lock.acquired && options.force === true) {
    // Forced path still respects an active lock to avoid concurrent writers.
    const meta = await readRefreshMeta(refreshMemberKey(clinicalContext));
    if (meta) {
      await writeRefreshMeta(refreshMemberKey(clinicalContext), {
        ...meta,
        lockContention: Number(meta.lockContention || 0) + 1,
      });
    }
    return {
      ok: true,
      skipped: true,
      reason: "in_progress",
      assessment,
    };
  }

  try {
    const indexed = await indexPatientNotes(pool, clinicalContext, {
      ...options,
      expectedPassages: assessment.expected,
      expectedNotes: assessment.notes,
    });
    if (indexed.aborted) {
      await releaseIndexLock(clinicalContext, lock.ownerToken, null);
      await enqueuePatientBm25Refresh(clinicalContext, {
        pool,
        reason: "stale_job_requeue",
        force: true,
      });
      return {
        ok: true,
        skipped: true,
        reason: "stale_job_revision",
        assessment,
      };
    }
    await releaseIndexLock(clinicalContext, lock.ownerToken, null);
    return {
      ...indexed,
      skipped: false,
      reason: assessment.state === INDEX_STATES.NEVER_INDEXED
        ? "indexed"
        : "reindexed",
      priorState: assessment.state,
      assessment,
    };
  } catch (err) {
    await releaseIndexLock(clinicalContext, lock.ownerToken, INDEX_STATES.FAILED);
    throw err;
  }
}

/**
 * Non-blocking schedule for chart-load paths. Enqueues durable work when
 * Redis is available; setImmediate only accelerates delivery.
 */
function schedulePatientBm25Index(pool, clinicalContext, options = {}) {
  if (!isBm25IndexOnLoadEnabled() && options.force !== true) {
    return { scheduled: false, reason: "disabled" };
  }
  const enqueuePromise = enqueuePatientBm25Refresh(clinicalContext, {
    pool,
    reason: options.reason || "chart_load",
    force: options.force === true,
  });
  // Accelerator only — not treated as durable delivery.
  setImmediate(() => {
    Promise.resolve(enqueuePromise)
      .then(() => ensurePatientBm25Index(pool, clinicalContext, options))
      .catch((err) => {
        logError("bm25.ensure_index.async", err);
      });
  });
  return { scheduled: true, reason: "scheduled" };
}

/**
 * After note create/update/delete/sign: durable coalesced refresh.
 * Call only after the source DB transaction/API write has succeeded.
 * Default force=false so draft-only edits do not rebuild an unchanged corpus.
 */
function schedulePatientBm25Refresh(pool, clinicalContext, options = {}) {
  return schedulePatientBm25Index(pool, clinicalContext, {
    force: options.force === true,
    reason: options.reason || "note_lifecycle",
  });
}

/**
 * Non-PHI operational snapshot for a patient index.
 */
async function getPatientBm25IndexMetrics(pool, clinicalContext) {
  const assessment = await assessPatientBm25Index(pool, clinicalContext, {
    ignoreFailedLock: true,
  });
  const lock = await readIndexLock(clinicalContext);
  const member = refreshMemberKey(clinicalContext);
  const meta = await readRefreshMeta(member);
  const queueDepth = await getRefreshQueueDepth(pool);
  return {
    state: assessment.state,
    expectedPassageCount: assessment.expectedPassageCount,
    indexedPassageCount: assessment.indexedPassageCount,
    staleHashCount: assessment.staleHashCount,
    missingPassageCount: assessment.missingPassageCount,
    orphanIndexedCount: assessment.orphanIndexedCount,
    needsReindex: assessment.needsReindex,
    lockState: lock?.state || null,
    lastSuccessAt: meta?.lastSuccessAt || null,
    lastFailureAt: meta?.lastFailureAt || null,
    lastDurationMs: meta?.lastDurationMs || null,
    retryCount: meta?.attempts || 0,
    queueDelayMs: meta?.lastQueueDelayMs || null,
    lockContention: meta?.lockContention || 0,
    queueDepth,
    refreshRevision: meta?.revision || null,
  };
}

module.exports = {
  INDEX_STATES,
  BULK_INSERT_CHUNK,
  REFRESH_QUEUE_KEY,
  BM25_REFRESH_SOURCE,
  indexPatientNotes,
  ensurePatientBm25Index,
  schedulePatientBm25Index,
  schedulePatientBm25Refresh,
  enqueuePatientBm25Refresh,
  processBm25RefreshQueueOnce,
  startClinicalBm25RefreshWorker,
  assessPatientBm25Index,
  countPatientBm25Passages,
  isBm25IndexOnLoadEnabled,
  replacePatientPassages,
  refreshPracticeCorpusStats,
  buildExpectedPassages,
  bulkUpsertPassages,
  acquireIndexLock,
  releaseIndexLock,
  readIndexLock,
  getPatientBm25IndexMetrics,
  getRefreshQueueDepth,
  outboxTableAvailable,
};
