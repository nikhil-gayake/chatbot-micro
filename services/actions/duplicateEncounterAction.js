// =====================================================
// DUPLICATE ENCOUNTER (Phase 3.2 / Scenario 11B) — WRITE
// =====================================================
// Guarded single-encounter duplicate via existing
// POST /patients/encounters/dublicateEncounter.
// Chatbot re-authorizes; never trusts LLM IDs.
// Does NOT clone notes/coding — creates an unassigned shell.

const { createHash } = require("crypto");
const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");
const {
  resolveEncounterTargetForWrite,
} = require("./clinicalNoteDraftAction");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../../utils/patientUtils");
const { logInfo } = require("../../utils/safeLog");

const METHOD_NAME = "duplicate_encounter";

/** Roles that bypass FO-only Rounding List limits (mirrors frontend). */
const PERMISSION_BYPASS_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "PROVIDER",
  "RESIDENT",
  "NURSE_PRACTITIONER",
  "APP_PROVIDER",
]);

const FRONT_OFFICE_ROLE_HINTS = [
  "FRONT OFFICE",
  "FRONTOFFICE",
];

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function normalizeRole(role) {
  return String(role || "")
    .toUpperCase()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function collectRoles(user) {
  return [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])]
    .map(normalizeRole)
    .filter(Boolean);
}

function hasPermissionBypass(user) {
  const roles = collectRoles(user);
  return roles.some((r) =>
    PERMISSION_BYPASS_ROLES.has(r.replace(/\s+/g, "_")),
  );
}

function isFrontOfficeUser(user) {
  const roles = collectRoles(user);
  return roles.some(
    (r) =>
      FRONT_OFFICE_ROLE_HINTS.some((h) => r.includes(h)) &&
      r !== "BILLER" &&
      r !== "BACKEND",
  );
}

/**
 * Rounding List: FO-only users cannot Duplicate Encounter (UI gate).
 */
function isFrontOfficeOnlyUser(user) {
  return isFrontOfficeUser(user) && !hasPermissionBypass(user);
}

function verifyActorFromToken(authToken) {
  if (!authToken) {
    throw new AuthorizationError(401, "Auth token required");
  }
  try {
    const jwt = require("jsonwebtoken");
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("missing secret");
    return jwt.verify(authToken, secret);
  } catch {
    throw new AuthorizationError(401, "Unauthorized");
  }
}

/**
 * Enforce Rounding List duplicate eligibility for FO-only users.
 */
async function assertCanDuplicateEncounter({ authToken } = {}) {
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_DUPLICATE_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You don't have permission to duplicate encounters on the Rounding List (Front Office–limited role).",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_DUPLICATE_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You don't have permission to duplicate encounters on the Rounding List (Front Office–limited role).",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (isFrontOfficeOnlyUser(user)) {
    throw new AuthorizationError(
      403,
      "You don't have permission to duplicate encounters on the Rounding List (Front Office–limited role).",
    );
  }
  return { ok: true, via: "role_check", userId: String(user.id) };
}

function detectDuplicateEncounterIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  if (/\b(bulk|all\s+today|every\s+encounter)\b/.test(lower)) return null;
  if (/\b(delete|remove|sidelist|mark\s+(as\s+)?seen|assign)\b/.test(lower)) {
    return null;
  }

  const duplicateVerb =
    /\b(duplicate|duplicating|copy|clone)\b/.test(lower) ||
    /\bcreate\s+a\s+copy\b/.test(lower);
  if (!duplicateVerb) return null;

  const encounterTarget =
    /\bencounter\b/.test(lower) ||
    /\bthis\s+(one|visit|patient)\b/.test(lower) ||
    /\bfor\s+(this\s+)?(the\s+)?patient\b/.test(lower) ||
    /\bwhat\s+will\s+be\s+copied\b/.test(lower);

  if (!encounterTarget && !/\bduplicate\s+this\b/.test(lower)) return null;

  const previewOnly =
    /\b(show|what|preview|before)\b/.test(lower) &&
    /\b(cop(y|ied)|duplicate|duplicat)/.test(lower);

  return {
    matched: true,
    previewOnly: Boolean(previewOnly),
  };
}

function sourceFingerprint(row) {
  const parts = [
    String(row.id || ""),
    String(row.patient_id || ""),
    String(row.location_id || ""),
    String(normalizeDateToYMD(row.date_of_service) || ""),
    String(row.provider_id || "null"),
    String(row.is_delete ? "1" : "0"),
  ];
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

async function loadPatientDisplay(pool, patientId, practiceId) {
  try {
    const [rows] = await pool.execute(
      `
        SELECT
          p.id,
          TRIM(
            COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')
          ) AS patient_name,
          p.mrn
        FROM public.patients p
        WHERE p.id = ?
          AND p.practice_id = ?
        LIMIT 1
      `,
      [patientId, practiceId],
    );
    return rows?.[0] || null;
  } catch {
    return null;
  }
}

/**
 * Same eligibility the backend uses (minus broken source exclusion).
 * Returns existing unassigned sibling if any (excluding source).
 */
async function findExistingUnassignedDuplicate(
  pool,
  { patientId, locationId, dateOfService, excludeEncounterId },
) {
  if (typeof pool?.__findUnassignedDuplicate === "function") {
    return pool.__findUnassignedDuplicate({
      patientId,
      locationId,
      dateOfService: normalizeDateToYMD(dateOfService),
      excludeEncounterId,
    });
  }

  const dos = normalizeDateToYMD(dateOfService);
  const [rows] = await pool.execute(
    `
      SELECT id, assigned_specialty, provider_id
      FROM public.encounters
      WHERE patient_id = ?
        AND location_id = ?
        AND CAST(date_of_service AS text) LIKE ?
        AND provider_id IS NULL
        AND COALESCE(is_delete, false) = false
        AND id <> ?
      LIMIT 1
    `,
    [patientId, locationId, `${dos}%`, excludeEncounterId],
  );
  return rows?.[0] || null;
}

/**
 * Chatbot-side guards matching product + known backend self-match bug.
 */
async function assertDuplicateEligibility(pool, clinicalContext, encounter) {
  if (!encounter?.id) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }
  if (encounter.is_delete) {
    throw new AuthorizationError(404, "Encounter not found.");
  }

  // Backend query lacks "id != source"; unassigned source self-matches → 400.
  if (!encounter.provider_id) {
    throw new AuthorizationError(
      400,
      "This encounter has no physician assigned. The current duplicate API treats it as an existing unassigned encounter for the same patient, location, and date of service, so duplication is blocked. Assign a provider first, or use an assigned source encounter. No chart update was performed.",
    );
  }

  const sibling = await findExistingUnassignedDuplicate(pool, {
    patientId: encounter.patient_id,
    locationId: encounter.location_id,
    dateOfService: encounter.date_of_service,
    excludeEncounterId: encounter.id,
  });
  if (sibling) {
    throw new AuthorizationError(
      400,
      `Patient already has an encounter with no provider assigned under "${sibling.assigned_specialty || "Not Assigned"}" specialty.`,
    );
  }

  return { ok: true };
}

async function assertEncounterEligibleForDuplicate(
  pool,
  clinicalContext,
  encounterId,
  { authToken = null } = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertCanDuplicateEncounter({ authToken });

  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  // Location belongs to authorized practice via loadAuthorizedEncounter join
  if (
    String(encounter.practice_id) !== String(clinicalContext.practiceId)
  ) {
    throw new AuthorizationError(403, "Access denied");
  }
  if (String(encounter.patient_id) !== String(clinicalContext.patientId)) {
    throw new AuthorizationError(404, "Encounter not found");
  }

  await assertDuplicateEligibility(pool, clinicalContext, encounter);

  const patient = await loadPatientDisplay(
    pool,
    encounter.patient_id,
    clinicalContext.practiceId,
  );

  return { encounter, patient };
}

function buildPreviewText({
  encounter,
  patient,
  clinicalContext,
  warnings = [],
}) {
  const dos = normalizeDateToYMD(encounter.date_of_service);
  const dosDisplay = dos ? formatDateForDisplay(dos) : "—";
  const provider =
    encounter.provider_name
      ? `${encounter.provider_name}${encounter.provider_credential ? `, ${encounter.provider_credential}` : ""}`
      : encounter.provider_id
        ? String(encounter.provider_id)
        : "(unassigned)";

  return [
    "I can DUPLICATE this encounter (creates a new unassigned encounter shell).",
    `Patient: ${patient?.patient_name || "—"} | MRN: ${patient?.mrn || encounter.mrn || "—"}`,
    `Patient ID: ${clinicalContext.patientId}`,
    `Source encounter ID: ${encounter.id}`,
    `Date of service: ${dosDisplay}`,
    `Location: ${encounter.location_name || "—"}`,
    `Current assigned physician: ${provider}`,
    `Current visit status: ${encounter.visit_status || "—"}`,
    encounter.is_signed_notes
      ? "Note: source has signed-notes flag set — the current API does not block duplication of signed sources."
      : null,
    "",
    "What WILL be copied:",
    "- Patient, location, date of service",
    "- Visit type, admit date, bed assignment",
    "- MRN / FIN / facesheet / member id / assigned specialty metadata",
    "",
    "What WILL be reset on the new encounter:",
    "- Physician and resident → unassigned",
    "- Visit status → Not Seen; seen metadata cleared",
    "- Sidelist cleared; shared-visit flag false",
    "- Soft-delete false; file_path cleared",
    "",
    "What will NOT be copied:",
    "- Clinical notes, transcriptions, sticky notes",
    "- Coding sessions, ICD/CPT entries, service mappings, billing sessions",
    "",
    "This is NOT a full clinical chart clone.",
    warnings.length ? `Warnings: ${warnings.join(" ")}` : null,
    "",
    'Reply "confirm" to create the duplicate, or "cancel" to abort.',
    "No chart write has been performed yet.",
  ]
    .filter((x) => x != null)
    .join("\n");
}

async function previewDuplicateEncounter(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const { encounter, patient } = await assertEncounterEligibleForDuplicate(
    pool,
    clinicalContext,
    encounterId,
    { authToken: args.authToken || null },
  );

  const warnings = [];
  if (encounter.is_signed_notes) {
    warnings.push(
      "Source encounter is marked signed; product API still allows duplicate (new shell is unsigned).",
    );
  }

  const fingerprint = sourceFingerprint(encounter);
  const previewText = buildPreviewText({
    encounter,
    patient,
    clinicalContext,
    warnings,
  });

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    // Backend body
    ids: [String(encounter.id)],
    sourceFingerprint: fingerprint,
    patientId: String(encounter.patient_id),
    practiceId: String(clinicalContext.practiceId),
    locationId: String(encounter.location_id),
    dateOfService: normalizeDateToYMD(encounter.date_of_service),
  };

  logInfo("duplicateEncounter.preview", {
    encounterId: String(encounter.id),
    sourceFingerprint: fingerprint,
  });

  return {
    ok: true,
    noop: false,
    encounterId: String(encounter.id),
    previewText,
    payload,
  };
}

async function assertDuplicateStillValid(
  pool,
  clinicalContext,
  args = {},
) {
  const { encounter } = await assertEncounterEligibleForDuplicate(
    pool,
    clinicalContext,
    args.encounterId,
    { authToken: args.authToken || null },
  );

  const fingerprint = sourceFingerprint(encounter);
  if (
    args.sourceFingerprint &&
    fingerprint !== String(args.sourceFingerprint)
  ) {
    throw new AuthorizationError(
      409,
      "Source encounter changed since preview (stale). Confirm was rejected — refresh and try again. No chart update was performed.",
    );
  }

  // Ensure body for backend
  args.ids = [String(encounter.id)];
  args.encounterId = String(encounter.id);
  return { encounter };
}

function applyDuplicateBackendArgs(args) {
  const id = args.encounterId || (Array.isArray(args.ids) && args.ids[0]);
  if (!id) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }
  if (Array.isArray(args.ids) && args.ids.length !== 1) {
    throw new AuthorizationError(
      400,
      "Please select one Encounter to duplicate.",
    );
  }
  args.ids = [String(id)];
  args.encounterId = String(id);
  return args;
}

/**
 * Local/offline commit (CHATBOT_WRITE_VIA_BACKEND=0).
 */
async function commitDuplicateEncounterLocal(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertDuplicateStillValid(pool, clinicalContext, args);
  applyDuplicateBackendArgs(args);

  if (typeof pool?.__onDuplicateEncounter === "function") {
    const result = await pool.__onDuplicateEncounter({
      ids: args.ids,
    });
    if (result?.error) {
      const err = new AuthorizationError(
        result.status || 400,
        result.message || "Duplicate failed",
      );
      throw err;
    }
    return formatSuccessResult(clinicalContext, args, result?.newEncounterIds);
  }

  const newId = `dup-${args.encounterId.slice(0, 8)}-${Date.now()}`;
  if (pool?.encounters instanceof Map) {
    const source = pool.encounters.get(args.encounterId);
    if (!source || source.is_delete) {
      throw new AuthorizationError(404, "Encounter not found.");
    }
    pool.encounters.set(newId, {
      ...source,
      id: newId,
      provider_id: null,
      resident_id: null,
      visit_status: "Not Seen",
      seen_by_user_id: null,
      seen_by_role: null,
      seen_at: null,
      is_sidelist: false,
      sidelist_reason: null,
      is_shared_visit: false,
      is_not_seen: false,
      is_delete: false,
      file_path: null,
      is_signed_notes: false,
    });
  }

  return formatSuccessResult(clinicalContext, args, [newId]);
}

function formatSuccessResult(clinicalContext, args, newEncounterIds) {
  const ids = (newEncounterIds || []).map(String);
  const newId = ids[0] || null;
  return {
    ok: true,
    via: "local_execute",
    encounterId: String(args.encounterId),
    newEncounterId: newId,
    newEncounterIds: ids,
    message: [
      "Duplicate Encounter created successfully.",
      newId ? `New encounter ID: ${newId}` : null,
      "Created an unassigned encounter shell (Not Seen).",
      "Clinical notes, transcriptions, sticky notes, and coding were NOT copied.",
      "Refresh Rounding List to see the new encounter.",
    ]
      .filter(Boolean)
      .join("\n"),
    refresh: {
      type: "encounter_duplicated",
      sourceEncounterId: String(args.encounterId),
      newEncounterId: newId,
      patientId: String(clinicalContext.patientId),
      practiceId: String(clinicalContext.practiceId),
    },
  };
}

async function commitDuplicateEncounter(
  pool,
  clinicalContext,
  args = {},
  authToken = null,
) {
  requireWritablePatientContext(clinicalContext);
  const withToken = { ...args, authToken };
  await assertDuplicateStillValid(pool, clinicalContext, withToken);
  applyDuplicateBackendArgs(withToken);

  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    return commitDuplicateEncounterLocal(pool, clinicalContext, withToken);
  }

  const { invokeRegisteredBackendMethod } = require("../backendApiClient");
  const api = await invokeRegisteredBackendMethod(
    {
      method: "POST",
      path: "/patients/encounters/dublicateEncounter",
      body: { ids: "array" },
    },
    { ids: withToken.ids },
    authToken,
  );

  const newEncounterIds =
    api?.data?.newEncounterIds ||
    api?.data?.data?.newEncounterIds ||
    [];

  return {
    ok: true,
    via: "backend_api",
    encounterId: String(withToken.encounterId),
    newEncounterId: newEncounterIds[0] ? String(newEncounterIds[0]) : null,
    newEncounterIds: (newEncounterIds || []).map(String),
    message: [
      api?.data?.message || "Duplicate Encounter created successfully.",
      newEncounterIds[0]
        ? `New encounter ID: ${newEncounterIds[0]}`
        : null,
      "Created an unassigned encounter shell (Not Seen).",
      "Clinical notes, transcriptions, sticky notes, and coding were NOT copied.",
      "Refresh Rounding List to see the new encounter.",
    ]
      .filter(Boolean)
      .join("\n"),
    refresh: {
      type: "encounter_duplicated",
      sourceEncounterId: String(withToken.encounterId),
      newEncounterId: newEncounterIds[0]
        ? String(newEncounterIds[0])
        : null,
      patientId: String(clinicalContext.patientId),
      practiceId: String(clinicalContext.practiceId),
    },
    backend: api?.data || null,
  };
}

module.exports = {
  METHOD_NAME,
  detectDuplicateEncounterIntent,
  assertCanDuplicateEncounter,
  assertDuplicateEligibility,
  assertEncounterEligibleForDuplicate,
  assertDuplicateStillValid,
  findExistingUnassignedDuplicate,
  sourceFingerprint,
  previewDuplicateEncounter,
  applyDuplicateBackendArgs,
  commitDuplicateEncounterLocal,
  commitDuplicateEncounter,
  isFrontOfficeOnlyUser,
  resolveEncounterTargetForWrite,
};
