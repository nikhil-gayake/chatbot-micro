const { randomUUID } = require("crypto");

const redis = require("../config/redis");
const { logError } = require("../utils/safeLog");

const memoryStore = new Map();

const SESSION_TTL = 60 * 60 * 2; // 2 hours

// ---------------- REDIS CHECK ----------------

function isRedisReady() {
  return redis && redis.status === "ready";
}

// ---------------- SESSION KEY ----------------

function getSessionKey(sessionId) {
  return `session:${sessionId}`;
}

// ---------------- PATIENT KEY ----------------
// Practice-scoped so one practice's chart never serves another.

function getPatientKey(practiceId, patientId) {
  if (!practiceId || !patientId) {
    throw new Error("practiceId and patientId are required for patient cache keys");
  }
  return `patient:${practiceId}:${patientId}`;
}

function normalizeOwnerId(userId) {
  return userId == null ? null : String(userId);
}

/**
 * Fail closed: session must have userId matching the authenticated user.
 * Legacy sessions without userId are treated as unauthorized.
 */
function isSessionOwnedBy(session, userId) {
  if (!session || !userId) return false;
  if (session.userId == null || session.userId === "") return false;
  return normalizeOwnerId(session.userId) === normalizeOwnerId(userId);
}

// ---------------- CREATE SESSION ----------------

async function createSession(data = {}) {
  const sessionId = data.sessionId || randomUUID();

  if (!data.userId) {
    throw new Error("userId is required to create a chat session");
  }

  const sessionData = {
    userId: normalizeOwnerId(data.userId),

    patientId: data.patientId || null,

    history: data.history || [],

    metadata: data.metadata || {},

    createdAt: new Date().toISOString(),

    updatedAt: new Date().toISOString(),
  };

  if (isRedisReady()) {
    await redis.set(
      getSessionKey(sessionId),
      JSON.stringify(sessionData),
      "EX",
      SESSION_TTL,
    );
  } else {
    memoryStore.set(getSessionKey(sessionId), sessionData);
  }

  return sessionId;
}

// ---------------- GET SESSION ----------------

async function getSession(sessionId) {
  if (!sessionId) return null;

  try {
    if (isRedisReady()) {
      const data = await redis.get(getSessionKey(sessionId));

      return data ? JSON.parse(data) : null;
    }

    return memoryStore.get(getSessionKey(sessionId)) || null;
  } catch (err) {
    logError("session.get", err);

    return null;
  }
}

/**
 * Load Redis session only if owned by userId. Returns null if missing or unauthorized.
 */
async function getOwnedSession(sessionId, userId) {
  const session = await getSession(sessionId);
  if (!session) return null;
  if (!isSessionOwnedBy(session, userId)) return null;
  return session;
}

// ---------------- UPDATE SESSION ----------------

async function updateSession(sessionId, data = {}) {
  if (!sessionId) return null;

  try {
    const existing = await getSession(sessionId);
    if (!existing) return null;

    // Never allow ownership transfer via update payload
    const updated = {
      ...existing,
      ...data,
      userId: existing.userId,
      metadata: {
        ...(existing?.metadata || {}),
        ...(data?.metadata || {}),
      },
      updatedAt: new Date().toISOString(),
    };

    if (isRedisReady()) {
      await redis.set(
        getSessionKey(sessionId),
        JSON.stringify(updated),
        "EX",
        SESSION_TTL,
      );
    } else {
      memoryStore.set(getSessionKey(sessionId), updated);
    }

    return updated;
  } catch (err) {
    logError("session.update", err);

    return null;
  }
}

/**
 * Update only if the session is owned by userId.
 */
async function updateOwnedSession(sessionId, userId, data = {}) {
  const existing = await getOwnedSession(sessionId, userId);
  if (!existing) return null;
  return updateSession(sessionId, data);
}

// ---------------- SAVE PATIENT DATA ----------------

async function savePatientData(practiceId, patientId, data = {}) {
  if (!practiceId || !patientId) return;

  const patientData = {
    ...data,
    practiceId,
    updatedAt: new Date().toISOString(),
  };

  if (isRedisReady()) {
    await redis.set(
      getPatientKey(practiceId, patientId),
      JSON.stringify(patientData),
      "EX",
      SESSION_TTL,
    );
  } else {
    memoryStore.set(getPatientKey(practiceId, patientId), patientData);
  }
}

// ---------------- GET PATIENT DATA ----------------

async function getPatientData(practiceId, patientId) {
  if (!practiceId || !patientId) return null;

  try {
    if (isRedisReady()) {
      const data = await redis.get(getPatientKey(practiceId, patientId));

      return data ? JSON.parse(data) : null;
    }

    return memoryStore.get(getPatientKey(practiceId, patientId)) || null;
  } catch (err) {
    logError("patient.cache.get", err);

    return null;
  }
}

// ---------------- DELETE SESSION ----------------

async function deleteSession(sessionId) {
  if (!sessionId) return;

  if (isRedisReady()) {
    await redis.del(getSessionKey(sessionId));
  } else {
    memoryStore.delete(getSessionKey(sessionId));
  }
}

module.exports = {
  createSession,
  getSession,
  getOwnedSession,
  updateSession,
  updateOwnedSession,
  isSessionOwnedBy,

  savePatientData,
  getPatientData,

  deleteSession,

  redis,
};
