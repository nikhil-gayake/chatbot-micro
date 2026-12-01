const db = require("../config/db");
const { logError } = require("../utils/safeLog");
const {
  INITIAL_CONTEXT_EPOCH,
  normalizeEpoch,
} = require("./clinicalContextService");
const {
  SESSION_CONTEXTS,
  normalizeSessionContext,
  deriveSessionContext,
} = require("./sessionContextService");

let contextEpochColumnReady = null;
let universalSessionColumnsReady = null;

/**
 * Smallest durable-epoch extension: add context_epoch to existing
 * chatbot_sessions (no new table). Safe to call repeatedly.
 */
async function ensureContextEpochColumn() {
  if (contextEpochColumnReady) return contextEpochColumnReady;

  contextEpochColumnReady = (async () => {
    const pool = await db.getPool();
    await pool.execute(`
      ALTER TABLE public.chatbot_sessions
      ADD COLUMN IF NOT EXISTS context_epoch integer NOT NULL DEFAULT 1
    `);
  })().catch((err) => {
    contextEpochColumnReady = null;
    throw err;
  });

  return contextEpochColumnReady;
}

/**
 * Phase 0: nullable patient_id + session_context for universal assistant.
 * Safe to call repeatedly.
 */
async function ensureUniversalSessionColumns() {
  if (universalSessionColumnsReady) return universalSessionColumnsReady;

  universalSessionColumnsReady = (async () => {
    const pool = await db.getPool();
    await pool.execute(`
      ALTER TABLE public.chatbot_sessions
      ALTER COLUMN patient_id DROP NOT NULL
    `);
    await pool.execute(`
      ALTER TABLE public.chatbot_sessions
      ADD COLUMN IF NOT EXISTS session_context text NOT NULL DEFAULT 'NONE'
    `);
    // Exact Rounding List / UI encounter bind (no new table)
    await pool.execute(`
      ALTER TABLE public.chatbot_sessions
      ADD COLUMN IF NOT EXISTS encounter_id uuid NULL
    `);
  })().catch((err) => {
    universalSessionColumnsReady = null;
    throw err;
  });

  return universalSessionColumnsReady;
}

// =====================================================
// CREATE CHAT SESSION
// =====================================================

async function createChatSession({
  patientId = null,
  title = "New Chat",
  createdBy = null,
  redisSessionId = null,
  contextEpoch = INITIAL_CONTEXT_EPOCH,
  sessionContext = null,
  encounterId = null,
}) {
  try {
    if (!createdBy) {
      throw new Error("createdBy is required to create a chat session");
    }

    await ensureContextEpochColumn();
    await ensureUniversalSessionColumns();
    const pool = await db.getPool();
    const epoch = normalizeEpoch(contextEpoch) || INITIAL_CONTEXT_EPOCH;
    const contextKind = normalizeSessionContext(
      sessionContext ||
        deriveSessionContext({
          patientId,
          encounterId,
        }),
    );

    const [result] = await pool.execute(
      `

        INSERT INTO chatbot_sessions (

          patient_id,
          title,
          created_by,
          redis_session_id,
          context_epoch,
          session_context,
          encounter_id

        )

        VALUES (?, ?, ?, ?, ?, ?, ?)

        RETURNING *

        `,
      [
        patientId || null,
        title,
        createdBy,
        redisSessionId,
        epoch,
        contextKind,
        encounterId || null,
      ],
    );

    return result?.rows?.[0] || null;
  } catch (err) {
    logError("CREATE CHAT SESSION", err);

    throw err;
  }
}

// =====================================================
// SAVE CHAT MESSAGE
// =====================================================
// Requires migrations/20261119_add_chatbot_messages_context_epoch.sql
// (context_epoch column). Do not infer epoch from the session row.

async function saveChatMessage({
  sessionId,
  role,
  content,
  contextEpoch = null,
}) {
  try {
    const pool = await db.getPool();
    const epoch = normalizeEpoch(contextEpoch);

    const [result] = await pool.execute(
      `

        INSERT INTO chatbot_messages (

          session_id,
          role,
          content,
          context_epoch

        )

        VALUES (?, ?, ?, ?)

        RETURNING *

        `,
      [sessionId, role, content, epoch],
    );

    return result?.rows?.[0] || null;
  } catch (err) {
    logError("SAVE CHAT MESSAGE", err);

    throw err;
  }
}

/**
 * Persist a message only if the DB session is owned by userId.
 * contextEpoch must be the active ClinicalContext epoch for patient-bound turns.
 */
async function saveOwnedChatMessage({
  sessionId,
  userId,
  role,
  content,
  contextEpoch = null,
}) {
  const owned = await getChatSession(sessionId, userId);
  if (!owned) return null;
  return saveChatMessage({ sessionId, role, content, contextEpoch });
}

// =====================================================
// GET ALL CHAT SESSIONS
// =====================================================

async function getChatSessions(userId) {
  try {
    const pool = await db.getPool();

    const [rows] = await pool.execute(
      `

        SELECT *

        FROM chatbot_sessions

        WHERE created_by = ?

        ORDER BY updated_at DESC

        `,
      [userId],
    );

    return rows;
  } catch (err) {
    logError("GET CHAT SESSIONS", err);

    throw err;
  }
}

// =====================================================
// GET SINGLE CHAT SESSION
// =====================================================

async function getChatSession(sessionId, userId) {
  try {
    await ensureContextEpochColumn();
    await ensureUniversalSessionColumns();
    const pool = await db.getPool();

    const [rows] = await pool.execute(
      `

        SELECT *

        FROM chatbot_sessions

        WHERE id = ?
        AND created_by = ?

        LIMIT 1

        `,
      [sessionId, userId],
    );

    return rows[0] || null;
  } catch (err) {
    logError("GET CHAT SESSION", err);

    throw err;
  }
}

// =====================================================
// GET CHAT SESSION BY REDIS ID (owner-scoped)
// =====================================================

async function getChatSessionByRedisId(redisSessionId, userId) {
  try {
    if (!userId) return null;

    await ensureContextEpochColumn();
    const pool = await db.getPool();

    const [rows] = await pool.execute(
      `

        SELECT *

        FROM chatbot_sessions

        WHERE redis_session_id = ?
        AND created_by = ?

        LIMIT 1

        `,
      [redisSessionId, userId],
    );

    return rows[0] || null;
  } catch (err) {
    logError("GET CHAT SESSION BY REDIS ID", err);

    throw err;
  }
}

// =====================================================
// GET CHAT MESSAGES
// =====================================================

/**
 * Load durable messages for a session.
 * @param {string} sessionId
 * @param {{ contextEpoch?: number|null }} [options]
 *   When contextEpoch is a positive integer, return only that epoch's rows.
 *   When omitted, return all rows (UI archive / restore). Never remaps NULL
 *   legacy epochs to the current session epoch.
 */
async function getChatMessages(sessionId, options = {}) {
  try {
    const pool = await db.getPool();
    const epoch = normalizeEpoch(options.contextEpoch);

    if (epoch != null) {
      const [rows] = await pool.execute(
        `
          SELECT *
          FROM chatbot_messages
          WHERE session_id = ?
            AND context_epoch = ?
          ORDER BY created_at ASC
        `,
        [sessionId, epoch],
      );
      return rows;
    }

    const [rows] = await pool.execute(
      `

        SELECT *

        FROM chatbot_messages

        WHERE session_id = ?

        ORDER BY created_at ASC

        `,
      [sessionId],
    );

    return rows;
  } catch (err) {
    logError("GET CHAT MESSAGES", err);

    throw err;
  }
}

async function getOwnedChatMessages(sessionId, userId, options = {}) {
  const owned = await getChatSession(sessionId, userId);
  if (!owned) return null;
  return getChatMessages(sessionId, options);
}

// =====================================================
// UPDATE CHAT SESSION (owner-scoped)
// =====================================================

async function updateChatSession(sessionId, data = {}, userId = null) {
  try {
    await ensureContextEpochColumn();
    await ensureUniversalSessionColumns();
    const pool = await db.getPool();

    const title = data.title || null;
    const updatePatient = Object.prototype.hasOwnProperty.call(data, "patientId");
    const patientId = updatePatient ? data.patientId || null : null;
    const updateEpoch = Object.prototype.hasOwnProperty.call(data, "contextEpoch");
    const contextEpoch = updateEpoch
      ? normalizeEpoch(data.contextEpoch) || INITIAL_CONTEXT_EPOCH
      : null;
    const updateContext = Object.prototype.hasOwnProperty.call(
      data,
      "sessionContext",
    );
    const sessionContext = updateContext
      ? normalizeSessionContext(data.sessionContext)
      : SESSION_CONTEXTS.NONE;
    const updateEncounter = Object.prototype.hasOwnProperty.call(
      data,
      "encounterId",
    );
    const encounterId = updateEncounter ? data.encounterId || null : null;

    if (userId) {
      const [result] = await pool.execute(
        `

          UPDATE chatbot_sessions

          SET

            title =
              COALESCE(
                ?,
                title
              ),

            patient_id =
              CASE
                WHEN ?::boolean THEN ?
                ELSE patient_id
              END,

            context_epoch =
              CASE
                WHEN ?::boolean THEN ?
                ELSE context_epoch
              END,

            session_context =
              CASE
                WHEN ?::boolean THEN ?
                ELSE session_context
              END,

            encounter_id =
              CASE
                WHEN ?::boolean THEN ?
                ELSE encounter_id
              END,

            updated_at = NOW()

          WHERE id = ?
          AND created_by = ?

          RETURNING *

          `,
        [
          title,
          updatePatient,
          patientId,
          updateEpoch,
          contextEpoch,
          updateContext,
          sessionContext,
          updateEncounter,
          encounterId,
          sessionId,
          userId,
        ],
      );

      return result?.rows?.[0] || null;
    }

    // Legacy path without userId — fail closed for callers that omit it
    throw new Error("userId is required to update a chat session");
  } catch (err) {
    logError("UPDATE CHAT SESSION", err);

    throw err;
  }
}

/**
 * Atomic patient switch / epoch advance.
 * Succeeds only when durable context_epoch still equals expectedEpoch.
 * Returns updated row or null on CAS conflict / ownership miss.
 */
async function compareAndAdvanceContextEpoch({
  sessionId,
  userId,
  expectedEpoch,
  nextEpoch,
  patientId,
  sessionContext = null,
  encounterId = null,
}) {
  try {
    if (!sessionId || !userId) return null;

    await ensureContextEpochColumn();
    await ensureUniversalSessionColumns();
    const pool = await db.getPool();

    const expected = normalizeEpoch(expectedEpoch);
    const next = normalizeEpoch(nextEpoch);
    if (expected == null || next == null || next <= expected) return null;

    const contextKind = normalizeSessionContext(
      sessionContext ||
        deriveSessionContext({
          patientId,
          encounterId,
        }),
    );

    const [result] = await pool.execute(
      `
        UPDATE chatbot_sessions
        SET
          patient_id = ?,
          context_epoch = ?,
          session_context = ?,
          encounter_id = ?,
          updated_at = NOW()
        WHERE id = ?
          AND created_by = ?
          AND COALESCE(context_epoch, 1) = ?
        RETURNING *
      `,
      [
        patientId || null,
        next,
        contextKind,
        encounterId || null,
        sessionId,
        userId,
        expected,
      ],
    );

    return result?.rows?.[0] || null;
  } catch (err) {
    logError("COMPARE AND ADVANCE CONTEXT EPOCH", err);
    throw err;
  }
}

/**
 * Re-point redis_session_id for an owned DB session (resume after Redis expiry).
 * Returns the updated row or null if not found / not owned.
 */
async function reclaimChatSession(dbSessionId, userId, newRedisSessionId) {
  try {
    if (!dbSessionId || !userId || !newRedisSessionId) return null;

    const pool = await db.getPool();

    const [result] = await pool.execute(
      `
        UPDATE chatbot_sessions
        SET redis_session_id = ?, updated_at = NOW()
        WHERE id = ?
          AND created_by = ?
        RETURNING *
      `,
      [newRedisSessionId, dbSessionId, userId],
    );

    return result?.rows?.[0] || null;
  } catch (err) {
    logError("RECLAIM CHAT SESSION", err);
    throw err;
  }
}

// =====================================================
// DELETE CHAT SESSION
// =====================================================

async function deleteChatSession(sessionId, userId) {
  try {
    const pool = await db.getPool();

    const [result] = await pool.execute(
      `

      DELETE FROM chatbot_sessions

      WHERE id = ?
      AND created_by = ?

      RETURNING id

      `,
      [sessionId, userId],
    );

    // normalizeResult for DELETE → { affectedRows, rows }
    return (result?.affectedRows || 0) > 0 || (result?.rows?.length || 0) > 0;
  } catch (err) {
    logError("DELETE CHAT SESSION", err);

    throw err;
  }
}

// =====================================================
// EXPORTS
// =====================================================

module.exports = {
  createChatSession,

  saveChatMessage,
  saveOwnedChatMessage,

  getChatSessions,

  getChatSession,

  getChatSessionByRedisId,

  getChatMessages,
  getOwnedChatMessages,

  updateChatSession,
  compareAndAdvanceContextEpoch,
  ensureContextEpochColumn,
  ensureUniversalSessionColumns,

  reclaimChatSession,

  deleteChatSession,
};
