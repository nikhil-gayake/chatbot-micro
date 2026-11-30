// =====================================================
// FO OCR extract orchestration (Phase 3.5.1 — extract only)
// =====================================================
// No patient create / update / bulk-create / duplicate detection.

const jwt = require("jsonwebtoken");
const {
  AuthorizationError,
  isUuid,
  resolvePracticeId,
  assertPracticeAccess,
} = require("./authorizationService");
const {
  assertLocationsInPractice,
} = require("./practiceWorklistService");
const { extractBearerToken, invokeBackendRequest } = require("./backendApiClient");
const { validateOcrUploadFile } = require("./ocrFoMime");
const { extractFoPatientDocument } = require("./ocrFoClient");
const { logInfo } = require("../utils/safeLog");

/** Verified my-permissions key for FO Upload Document / OCR (see ADR 0027). */
const OCR_PERM_MODULE = "front_office";
const OCR_PERM_KEY = "document";

/** Legacy FE module key — accepted if present alongside verified shape. */
const OCR_LEGACY_MODULE = "AddPatient";
const OCR_LEGACY_KEY = "can_ocr";

const OCR_PERM_BYPASS_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "PROVIDER",
  "DOCTOR",
  "PHYSICIAN",
  "RESIDENT",
]);

function resolveLocationId(req) {
  const candidates = [
    req.headers?.["x-location-id"],
    req.headers?.["x-fo-location-id"],
    req.query?.locationId,
    req.query?.location_id,
    req.body?.locationId,
    req.body?.location_id,
  ];
  for (const raw of candidates) {
    if (raw == null || raw === "") continue;
    const value = String(raw).trim();
    if (isUuid(value)) return value;
  }
  return null;
}

function normalizeRoles(user) {
  return [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])]
    .map((r) =>
      String(r || "")
        .toUpperCase()
        .replace(/[\s-]+/g, "_"),
    )
    .filter(Boolean);
}

function hasOcrRoleBypass(user) {
  return normalizeRoles(user).some((r) => OCR_PERM_BYPASS_ROLES.has(r));
}

function permissionsAllowOcr(permissions) {
  const fo = permissions?.[OCR_PERM_MODULE];
  const foDoc = fo?.[OCR_PERM_KEY];
  if (foDoc === true || foDoc === "t" || foDoc === 1 || foDoc === "1") {
    return true;
  }
  const legacy = permissions?.[OCR_LEGACY_MODULE]?.[OCR_LEGACY_KEY];
  if (legacy === true || legacy === "t" || legacy === 1 || legacy === "1") {
    return true;
  }
  return false;
}

function verifyActorFromToken(authToken) {
  if (!authToken) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("missing secret");
    const token = String(authToken).replace(/^Bearer\s+/i, "").trim();
    return jwt.verify(token, secret);
  } catch {
    throw new AuthorizationError(401, "Unauthorized");
  }
}

/**
 * Require FO OCR permission via GET /api/user/my-permissions.
 * Verified shape: front_office.document (Upload Document).
 * Also accepts legacy AddPatient.can_ocr if present.
 */
async function assertCanOcr({ authToken } = {}) {
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_OCR_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You don't have permission to upload documents for OCR (front_office.document / AddPatient.can_ocr).",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_OCR_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You don't have permission to upload documents for OCR (front_office.document / AddPatient.can_ocr).",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (hasOcrRoleBypass(user)) {
    return { ok: true, via: "role_bypass", userId: String(user.id) };
  }

  const api = await invokeBackendRequest({
    authToken,
    method: "GET",
    path: "/api/user/my-permissions",
  });
  const permissions = api?.data?.data || api?.data || {};
  if (!permissionsAllowOcr(permissions)) {
    throw new AuthorizationError(
      403,
      "You don't have permission to upload documents for OCR (front_office.document / AddPatient.can_ocr).",
    );
  }
  return { ok: true, via: "my_permissions", userId: String(user.id) };
}

/**
 * Authorize practice + location from trusted request context.
 * Client-supplied IDs are only accepted after server-side membership checks.
 * LLM-supplied IDs are never trusted without these checks.
 */
async function authorizeOcrExtractContext(pool, req) {
  if (!req?.user?.id) {
    throw new AuthorizationError(401, "Unauthorized");
  }

  const practiceId = resolvePracticeId(req);
  await assertPracticeAccess(pool, req.user, practiceId);

  const locationId = resolveLocationId(req);
  if (!locationId) {
    throw new AuthorizationError(
      400,
      "Location selection is required (X-Location-Id).",
    );
  }
  await assertLocationsInPractice(pool, practiceId, [locationId]);

  return {
    actorId: String(req.user.id),
    practiceId: String(practiceId),
    locationId: String(locationId),
  };
}

/**
 * Full extract-only flow. Never creates or updates patients.
 */
async function runFoOcrExtract({ pool, req, file }) {
  const authToken = extractBearerToken(req.headers?.authorization);
  await assertCanOcr({ authToken });

  const scope = await authorizeOcrExtractContext(pool, req);

  const validated = validateOcrUploadFile(file);
  if (!validated.ok) {
    return {
      success: false,
      status: validated.status,
      message: validated.message,
    };
  }

  // Ignore any client-supplied patientId / alternate practice / location
  // after scope is resolved — response echoes only server-authorized IDs.
  const result = await extractFoPatientDocument({
    buffer: file.buffer,
    mimeType: validated.mimeType,
    originalname: file.originalname,
    size: file.size,
  });

  if (!result.ok) {
    return {
      success: false,
      status: result.status,
      message: result.message,
    };
  }

  const data = result.data || {};
  logInfo("ocrFo.extract.ok", {
    actorId: scope.actorId,
    practiceId: scope.practiceId,
    locationId: scope.locationId,
    documentType: data.documentType || null,
    needsReview: data.quality?.needsReview === true,
    // no patient names, IDs from OCR, or document bytes
  });

  return {
    success: true,
    status: 200,
    message: "Document processed. Review extracted fields before creating a patient.",
    data: {
      documentType: data.documentType || "UNKNOWN",
      documentSide: data.documentSide || "UNKNOWN",
      patient: data.patient || null,
      identification: data.identification || null,
      insurance: data.insurance || null,
      quality: data.quality || {
        needsReview: false,
        warnings: [],
        missingCriticalFields: [],
      },
    },
    scope: {
      practiceId: scope.practiceId,
      locationId: scope.locationId,
      actorId: scope.actorId,
    },
    // Explicit: extract-only — no chart write
    createdPatient: false,
    patientWrite: false,
  };
}

module.exports = {
  OCR_PERM_MODULE,
  OCR_PERM_KEY,
  OCR_LEGACY_MODULE,
  OCR_LEGACY_KEY,
  resolveLocationId,
  permissionsAllowOcr,
  assertCanOcr,
  authorizeOcrExtractContext,
  runFoOcrExtract,
};
