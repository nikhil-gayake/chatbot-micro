// =====================================================
// AUTHORIZATION SERVICE
// =====================================================
// Practice membership + patient-in-practice checks for the chatbot.
// Role rules mirror Tiamd-plus-backend/controllers/practiceController.js
// (fetchPracticeByUser). Patient↔practice via encounters → locations.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AuthorizationError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "AuthorizationError";
    this.status = status;
  }
}

function isUuid(value) {
  return UUID_RE.test(String(value || "").trim());
}

function normalizeRoles(user) {
  const primaryRole = String(user?.role || "").toUpperCase();
  const roles = Array.isArray(user?.roles)
    ? user.roles.map((r) => String(r).toUpperCase())
    : [];
  return [primaryRole, ...roles].filter(Boolean);
}

function isSuperAdmin(user) {
  return normalizeRoles(user).includes("SUPER_ADMIN");
}

function isTenant(user) {
  return normalizeRoles(user).includes("TENANT");
}

/**
 * Resolve practiceId from the request. Client-supplied value is NOT trusted
 * until assertPracticeAccess runs.
 */
function resolvePracticeId(req) {
  const fromBody = req.body?.practiceId || req.body?.practice_id;
  const fromQuery = req.query?.practiceId || req.query?.practice_id;
  const fromHeader = req.headers?.["x-practice-id"];
  const value = fromBody || fromQuery || fromHeader || null;
  if (value == null || value === "") return null;
  return String(value).trim();
}

/**
 * Verify the authenticated user may use practiceId.
 * Fail closed on any DB / validation error.
 */
async function assertPracticeAccess(pool, user, practiceId) {
  if (!practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }

  if (!isUuid(practiceId)) {
    throw new AuthorizationError(400, "Invalid practice ID");
  }

  if (!user?.id) {
    throw new AuthorizationError(401, "Unauthorized");
  }

  try {
    if (isSuperAdmin(user)) {
      const [rows] = await pool.execute(
        `
          SELECT id
          FROM public.practices
          WHERE id = ?
          LIMIT 1
        `,
        [practiceId],
      );

      if (!rows?.[0]) {
        throw new AuthorizationError(403, "Practice access denied");
      }
      return { id: rows[0].id };
    }

    if (isTenant(user)) {
      // fetchPracticeByUser: tenant_id = JWT user id
      const [rows] = await pool.execute(
        `
          SELECT id, tenant_id
          FROM public.practices
          WHERE id = ?
            AND tenant_id = ?
          LIMIT 1
        `,
        [practiceId, user.id],
      );

      if (!rows?.[0]) {
        throw new AuthorizationError(403, "Practice access denied");
      }
      return { id: rows[0].id, tenant_id: rows[0].tenant_id };
    }

    // Standard staff: membership via user_practice_access
    const [rows] = await pool.execute(
      `
        SELECT p.id, p.tenant_id
        FROM public.user_practice_access upa
        INNER JOIN public.practices p
          ON p.id = upa.practice_id
        WHERE upa.user_id = ?
          AND upa.practice_id = ?
        LIMIT 1
      `,
      [user.id, practiceId],
    );

    if (!rows?.[0]) {
      throw new AuthorizationError(403, "Practice access denied");
    }

    return { id: rows[0].id, tenant_id: rows[0].tenant_id };
  } catch (err) {
    if (err instanceof AuthorizationError) throw err;
    console.error("assertPracticeAccess failed");
    throw new AuthorizationError(403, "Practice access denied");
  }
}

/**
 * Verify patient has at least one non-deleted encounter at a location
 * in the authorized practice. Does not reveal cross-practice existence.
 */
async function assertPatientInPractice(pool, patientId, practiceId) {
  if (!practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }

  if (!isUuid(practiceId) || !isUuid(patientId)) {
    throw new AuthorizationError(404, "Patient not found");
  }

  try {
    const [rows] = await pool.execute(
      `
        SELECT 1 AS ok
        FROM public.encounters e
        INNER JOIN public.locations l
          ON l.id = e.location_id
        WHERE e.patient_id = ?
          AND l.practice_id = ?
          AND COALESCE(e.is_delete, false) = false
        LIMIT 1
      `,
      [patientId, practiceId],
    );

    if (!rows?.[0]) {
      throw new AuthorizationError(404, "Patient not found");
    }

    return true;
  } catch (err) {
    if (err instanceof AuthorizationError) throw err;
    console.error("assertPatientInPractice failed");
    throw new AuthorizationError(404, "Patient not found");
  }
}

// Tokens exist only for the request that just passed assertPatientInPractice.
// They are not a cache of patient authorization across requests.
const requestAuthorizationTokens = new WeakSet();

function issueRequestAuthorization(context) {
  const token = Object.freeze({
    actorId: String(context.actorId),
    patientId: String(context.patientId),
    practiceId: String(context.practiceId),
  });
  requestAuthorizationTokens.add(token);
  return token;
}

function hasRequestAuthorization(token, context) {
  return Boolean(
    token &&
      requestAuthorizationTokens.has(token) &&
      context &&
      String(token.actorId) === String(context.actorId) &&
      String(token.patientId) === String(context.patientId) &&
      String(token.practiceId) === String(context.practiceId),
  );
}

module.exports = {
  AuthorizationError,
  isUuid,
  isSuperAdmin,
  isTenant,
  resolvePracticeId,
  assertPracticeAccess,
  assertPatientInPractice,
  issueRequestAuthorization,
  hasRequestAuthorization,
};
