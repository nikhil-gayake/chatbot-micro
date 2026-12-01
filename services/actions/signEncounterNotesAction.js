// =====================================================
// SIGN ENCOUNTER NOTES (Phase 3.4 / Scenario 6B) — WRITE
// =====================================================
// Individual Rounding List encounter-level signing via
// POST /patients/encounters/signNotes { id, dos }.
// Sets encounters.is_signed_notes — NOT clinical Final,
// NOT NoteEditor signature insertion, NOT bulk, NOT unsign.

const { createHash } = require("crypto");
const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const {
  loadAuthorizedEncounter,
  formatAssigneeDisplayName,
  assigneePreviewLabel,
} = require("./encounterSeenAction");
const {
  resolveEncounterTargetForWrite,
  formatDosForNotesApi,
} = require("./clinicalNoteDraftAction");
const {
  getMainClinicalNoteForEncounter,
} = require("../clinicalNoteSourceService");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../../utils/patientUtils");
const { logInfo } = require("../../utils/safeLog");

const METHOD_NAME = "sign_encounter_notes";

const PROVIDER_FAMILY_ROLES = new Set([
  "PROVIDER",
  "PCP_PHYSICIAN",
  "ADMITTING_PHYSICIAN",
  "APP_PROVIDER",
]);

const FRONT_OFFICE_ROLE_HINTS = ["FRONT OFFICE", "FRONTOFFICE"];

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

function isFrontOfficeUser(user) {
  const roles = collectRoles(user);
  return roles.some(
    (r) =>
      FRONT_OFFICE_ROLE_HINTS.some((h) => r.includes(h)) &&
      r !== "BILLER" &&
      r !== "BACKEND",
  );
}

function isFrontOfficeOnlyUser(user) {
  if (!isFrontOfficeUser(user)) return false;
  return !hasProviderFamilyRole(user);
}

function hasProviderFamilyRole(user) {
  const roles = collectRoles(user);
  return roles.some((r) =>
    PROVIDER_FAMILY_ROLES.has(r.replace(/\s+/g, "_")),
  );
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
 * Mirror Rounding List handlesignedNotes: Provider-family only; FO-limited blocked.
 */
async function assertCanSignEncounterNotes({ authToken } = {}) {
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_SIGN_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You do not have permission to Sign Notes on the Rounding List.",
      );
    }
    if (process.env.CHATBOT_TEST_SIGN_PERM === "fo") {
      throw new AuthorizationError(
        403,
        "Front Office–limited users cannot Sign Notes on the Rounding List.",
      );
    }
    if (process.env.CHATBOT_TEST_SIGN_PERM === "non_provider") {
      throw new AuthorizationError(
        403,
        "You do not have permission to Sign Notes on the Rounding List (Provider-family role required).",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_SIGN_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You do not have permission to Sign Notes on the Rounding List.",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (isFrontOfficeOnlyUser(user)) {
    throw new AuthorizationError(
      403,
      "Front Office–limited users cannot Sign Notes on the Rounding List.",
    );
  }
  if (!hasProviderFamilyRole(user)) {
    throw new AuthorizationError(
      403,
      "You do not have permission to Sign Notes on the Rounding List (Provider-family role required).",
    );
  }
  return { ok: true, via: "role_check", userId: String(user.id) };
}

/**
 * Detect individual encounter-level Sign Notes intent.
 * Excludes bulk, unsign, mark-seen, finalize, NoteEditor signature insertion.
 */
function detectSignEncounterNotesIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Bulk — out of scope this phase
  if (
    /\b(all|every|bulk|these|those|selected\s+encounters|first\s+\d)\b/.test(
      lower,
    ) &&
    /\b(sign|signing)\b/.test(lower)
  ) {
    return null;
  }

  // Unsign — out of scope
  if (/\bunsign\b/.test(lower) || /\bun-?signing\b/.test(lower)) {
    return null;
  }

  // Mark seen/unseen must stay on visit-status method
  if (
    /\b(mark|set|make)\b.{0,40}\b(as\s+|to\s+)?(un)?seen\b/.test(lower) ||
    /\bunseen\b/.test(lower) ||
    /\bseen\s+(it|this|that)\b/.test(lower)
  ) {
    return null;
  }

  // Finalize / clinical note Final — clarify elsewhere
  if (
    /\bfinalize\b/.test(lower) ||
    /\bfinal\s+note\b/.test(lower) ||
    /\binsert\s+(a\s+)?signature\b/.test(lower) ||
    /\bsignature\s+(block|text|stamp)\b/.test(lower)
  ) {
    return null;
  }

  const signVerb = /\b(sign|signing)\b/.test(lower);
  if (!signVerb) return null;

  // "Sign the clinical note" / "sign the progress note" → ambiguous vs Rounding List
  if (
    /\b(clinical\s+note|progress\s+note|soap\s+note|summarized?\s+note|original\s+note)\b/.test(
      lower,
    ) &&
    !/\b(encounter|rounding\s+list|patient)\b/.test(lower)
  ) {
    return {
      matched: false,
      ambiguousClinicalNote: true,
      clarification:
        'Do you mean Rounding List "Sign Notes" for this encounter (sets the encounter signed flag), or finalizing / inserting a signature in the clinical note? I can only do encounter-level Sign Notes from chat in this phase.',
    };
  }

  const targetOk =
    /\b(encounter|patient|rounding\s+list|notes?|this|that|selected|it)\b/.test(
      lower,
    ) ||
    /\bsign\s+notes?\b/.test(lower) ||
    /^sign[.!?]*$/.test(lower);

  if (!targetOk) return null;

  return { matched: true };
}

function detectAmbiguousSignTarget(prompt) {
  const hit = detectSignEncounterNotesIntent(prompt);
  if (hit && hit.ambiguousClinicalNote) return hit;
  return null;
}

function signStateFingerprint(encounter) {
  const parts = [
    String(encounter.id || ""),
    String(encounter.is_signed_notes === true ? "1" : "0"),
    String(encounter.provider_id || "null"),
    String(normalizeDateToYMD(encounter.date_of_service) || ""),
    String(encounter.visit_status || ""),
    String(encounter.seen_by_user_id || "null"),
  ];
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

/**
 * Resolve patient name/MRN for the encounter's patient, authorized by
 * practice via encounter→location (patients have no practice_id column).
 * Display name is "Last, First" for Rounding List consistency.
 */
async function loadPatientDisplay(pool, patientId, practiceId) {
  try {
    const [rows] = await pool.execute(
      `
        SELECT
          p.id,
          NULLIF(TRIM(COALESCE(p.last_name, '')), '') AS last_name,
          NULLIF(TRIM(COALESCE(p.first_name, '')), '') AS first_name,
          p.mrn
        FROM public.patients p
        WHERE p.id = ?
          AND EXISTS (
            SELECT 1
            FROM public.encounters e
            INNER JOIN public.locations l ON l.id = e.location_id
            WHERE e.patient_id = p.id
              AND l.practice_id = ?
              AND COALESCE(e.is_delete, false) = false
          )
        LIMIT 1
      `,
      [patientId, practiceId],
    );
    const row = rows?.[0];
    if (!row) return null;
    const last = String(row.last_name || "").trim();
    const first = String(row.first_name || "").trim();
    const patientName =
      last && first ? `${last}, ${first}` : last || first || null;
    return {
      id: row.id,
      patient_name: patientName,
      mrn: row.mrn || null,
      first_name: first || null,
      last_name: last || null,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve a practice-scoped user display name (signer / provider / seen-by).
 * Returns null when the id is missing or not resolvable in-practice.
 */
async function loadPracticeUserDisplay(pool, userId, practiceId) {
  if (userId == null || String(userId).trim() === "") return null;
  if (!practiceId) return null;
  try {
    const [rows] = await pool.execute(
      `
        SELECT
          u.id,
          NULLIF(
            TRIM(
              COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')
              || CASE
                WHEN NULLIF(TRIM(COALESCE(u.credential, '')), '') IS NOT NULL
                THEN ' ' || TRIM(u.credential)
                ELSE ''
              END
            ),
            ''
          ) AS display_name,
          u.credential
        FROM public.users u
        WHERE u.id = ?
          AND EXISTS (
            SELECT 1
            FROM public.user_location_access ula
            INNER JOIN public.locations loc ON loc.id = ula.location_id
            WHERE ula.user_id = u.id
              AND loc.practice_id = ?
          )
        LIMIT 1
      `,
      [String(userId), String(practiceId)],
    );
    const row = rows?.[0];
    if (!row) return null;
    return formatAssigneeDisplayName({
      name: row.display_name,
      credential: row.credential,
    });
  } catch {
    return null;
  }
}

function personPreviewLabel(id, displayName) {
  return assigneePreviewLabel(id, displayName);
}

function resolveDosForSignApi(encounter) {
  const ymd = normalizeDateToYMD(encounter.date_of_service);
  if (!ymd) {
    throw new AuthorizationError(
      400,
      "Encounter date of service is required to Sign Notes. No chart update was performed.",
    );
  }
  // Backend only requires a truthy dos; prefer YYYY-MM-DD from authorized row.
  return ymd;
}

async function assertEncounterEligibleForSign(
  pool,
  clinicalContext,
  encounterId,
  { authToken = null } = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertCanSignEncounterNotes({ authToken });

  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  if (String(encounter.practice_id) !== String(clinicalContext.practiceId)) {
    throw new AuthorizationError(403, "Access denied");
  }
  if (String(encounter.patient_id) !== String(clinicalContext.patientId)) {
    throw new AuthorizationError(404, "Encounter not found");
  }

  const dos = resolveDosForSignApi(encounter);
  const patient = await loadPatientDisplay(
    pool,
    encounter.patient_id,
    clinicalContext.practiceId,
  );

  let note = null;
  try {
    note = await getMainClinicalNoteForEncounter(
      pool,
      clinicalContext,
      encounter.id,
    );
  } catch {
    note = null;
  }

  return { encounter, patient, dos, note };
}

function buildPreviewText({
  encounter,
  patient,
  dos,
  note,
  currentProviderLabel,
  currentResidentLabel,
  signingProviderLabel,
}) {
  const dosDisplay =
    formatDateForDisplay(normalizeDateToYMD(encounter.date_of_service)) ||
    dos ||
    "—";
  const noteStatus = note?.status || "(no clinical note on file)";
  const noteFinalize =
    note?.isFinalize === true || note?.is_finalize === true
      ? "true"
      : note
        ? "false"
        : "—";

  const patientName =
    String(patient?.patient_name || "").trim() || "Name unavailable";
  const patientMrn =
    String(patient?.mrn || encounter.mrn || "").trim() || "—";

  return [
    'I can SIGN NOTES for this encounter (Rounding List encounter-level signing).',
    "This sets encounters.is_signed_notes — it does NOT finalize the clinical note,",
    "does NOT change clinical_notes.status / is_finalize, and does NOT insert a NoteEditor signature.",
    "",
    `Patient: ${patientName}`,
    `MRN: ${patientMrn}`,
    `Date of service: ${dosDisplay}`,
    `Location: ${encounter.location_name || "—"}`,
    `Current is_signed_notes: false → true`,
    `Current visit_status: ${encounter.visit_status || "—"}`,
    `Current Provider: ${currentProviderLabel}`,
    `Current Resident: ${currentResidentLabel}`,
    `Signing Provider: ${signingProviderLabel}`,
    `Clinical note status (informational): ${noteStatus}`,
    `Clinical note is_finalize (informational): ${noteFinalize}`,
    "",
    "Side effects of POST /patients/encounters/signNotes (existing API):",
    "- is_signed_notes → true",
    `- note_signed_by → ${signingProviderLabel}`,
    "- visit_status → Completed",
    `- provider_id → ${signingProviderLabel}`,
    `- seen_by_user_id → ${signingProviderLabel}`,
    "- seen_by_role → DOCTOR",
    "- seen_at → NOW()",
    "- Existing Rounding List audit log is written",
    "- Existing AR role notification may be sent",
    "",
    "Clinical note Final status is NOT changed by this operation.",
    "Un-signing is NOT supported in this phase.",
    "",
    'Reply "confirm" to acknowledge these side effects and Sign Notes, or "cancel" to abort.',
    "No chart update has been performed yet.",
  ].join("\n");
}

async function previewSignEncounterNotes(pool, clinicalContext, args = {}) {
  requireWritablePatientContext(clinicalContext);
  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const { encounter, patient, dos, note } =
    await assertEncounterEligibleForSign(
      pool,
      clinicalContext,
      encounterId,
      { authToken: args.authToken || null },
    );

  if (encounter.is_signed_notes === true) {
    return {
      ok: true,
      noop: true,
      encounterId: String(encounter.id),
      previewText: [
        "This encounter is already signed (is_signed_notes = true).",
        "Un-signing is a separate operation and is not supported in this chatbot phase.",
        "I did not call the Sign Notes API (avoids the existing toggle flipping to unsigned).",
        "No chart update was performed.",
      ].join("\n"),
      payload: {
        methodName: METHOD_NAME,
        encounterId: String(encounter.id),
        alreadySigned: true,
      },
    };
  }

  const providerDisplay = formatAssigneeDisplayName({
    name: encounter.provider_name,
    credential: encounter.provider_credential,
  });
  const residentDisplay = formatAssigneeDisplayName({
    name: encounter.resident_name,
    credential: encounter.resident_credential,
  });
  const currentProviderLabel = personPreviewLabel(
    encounter.provider_id,
    providerDisplay,
  );
  const currentResidentLabel = personPreviewLabel(
    encounter.resident_id,
    residentDisplay,
  );

  const actorId = clinicalContext.actorId;
  const actorDisplay = await loadPracticeUserDisplay(
    pool,
    actorId,
    clinicalContext.practiceId,
  );
  const signingProviderLabel = personPreviewLabel(actorId, actorDisplay);

  const fingerprint = signStateFingerprint(encounter);
  const previewText = buildPreviewText({
    encounter,
    patient,
    dos,
    note,
    currentProviderLabel,
    currentResidentLabel,
    signingProviderLabel,
  });

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    // Backend body keys
    id: String(encounter.id),
    dos,
    sourceFingerprint: fingerprint,
    patientId: String(encounter.patient_id),
    practiceId: String(clinicalContext.practiceId),
    previousIsSignedNotes: false,
    previousVisitStatus: encounter.visit_status || null,
    previousProviderId: encounter.provider_id || null,
    previousResidentId: encounter.resident_id || null,
  };

  logInfo("signEncounterNotes.preview", {
    encounterId: String(encounter.id),
    sourceFingerprint: fingerprint,
  });

  return {
    ok: true,
    noop: false,
    encounterId: String(encounter.id),
    previewText,
    currentProviderName: currentProviderLabel,
    currentResidentName: currentResidentLabel,
    signingProviderName: signingProviderLabel,
    patientName: patient?.patient_name || null,
    patientMrn: patient?.mrn || null,
    payload,
  };
}

async function assertSignStillValid(pool, clinicalContext, args = {}) {
  const { encounter, dos } = await assertEncounterEligibleForSign(
    pool,
    clinicalContext,
    args.encounterId || args.id,
    { authToken: args.authToken || null },
  );

  if (encounter.is_signed_notes === true) {
    throw new AuthorizationError(
      409,
      "Encounter was signed since preview (or is already signed). Sign Notes was not called — avoids toggle unsign. Refresh and try again if needed.",
    );
  }

  const fingerprint = signStateFingerprint(encounter);
  if (
    args.sourceFingerprint &&
    fingerprint !== String(args.sourceFingerprint)
  ) {
    throw new AuthorizationError(
      409,
      "Encounter state changed since preview (stale). Confirm was rejected — refresh and try again. No chart update was performed.",
    );
  }

  args.encounterId = String(encounter.id);
  args.id = String(encounter.id);
  args.dos = dos;
  return { encounter, dos };
}

function applySignBackendArgs(args) {
  const id = args.encounterId || args.id;
  if (!id) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }
  if (!args.dos || String(args.dos).trim() === "") {
    throw new AuthorizationError(400, "Encounter date of service is required");
  }
  args.id = String(id);
  args.encounterId = String(id);
  args.dos = String(args.dos).trim();
  // Strip internal fields from body allow-list path
  return args;
}

/**
 * Local/offline commit (CHATBOT_WRITE_VIA_BACKEND=0).
 * Mirrors individual signNotes sign-branch field updates; never toggles unsign.
 */
async function commitSignEncounterNotesLocal(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertSignStillValid(pool, clinicalContext, args);
  applySignBackendArgs(args);

  if (typeof pool?.__onSignEncounterNotes === "function") {
    const result = await pool.__onSignEncounterNotes({
      id: args.id,
      dos: args.dos,
    });
    if (result?.error) {
      throw new AuthorizationError(
        result.status || 400,
        result.message || "Sign Notes failed",
      );
    }
    return formatSignSuccess(clinicalContext, args, {
      via: "local_stub",
      noteStatusBefore: result?.noteStatusBefore,
      noteFinalizeBefore: result?.noteFinalizeBefore,
    });
  }

  const actorId = clinicalContext.actorId;
  const execResult = await pool.execute(
    `
      UPDATE public.encounters
      SET
        is_signed_notes = true,
        note_signed_by = ?::uuid,
        visit_status = 'Completed',
        provider_id = ?::uuid,
        seen_by_user_id = ?::uuid,
        seen_by_role = 'DOCTOR',
        seen_at = NOW()
      WHERE id = ?
        AND patient_id = ?
        AND COALESCE(is_signed_notes, false) = false
      RETURNING
        id,
        is_signed_notes,
        note_signed_by,
        visit_status,
        provider_id,
        seen_by_user_id,
        seen_by_role,
        seen_at,
        date_of_service
    `,
    [actorId, actorId, actorId, args.id, clinicalContext.patientId],
  );

  const rows = Array.isArray(execResult?.[0])
    ? execResult[0]
    : execResult?.[0]?.rows || [];
  const row = rows[0];
  if (!row || row.is_signed_notes !== true) {
    throw new AuthorizationError(
      409,
      "Sign Notes did not leave is_signed_notes=true (possible concurrent toggle). No reliable success claimed.",
    );
  }

  return formatSignSuccess(clinicalContext, args, {
    via: "local_sql",
    after: row,
  });
}

async function commitSignEncounterNotes(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertSignStillValid(pool, clinicalContext, args);
  applySignBackendArgs(args);

  const {
    writesViaBackend,
    invokeRegisteredBackendMethod,
  } = require("../backendApiClient");

  if (!writesViaBackend()) {
    return commitSignEncounterNotesLocal(pool, clinicalContext, args);
  }

  const api = await invokeRegisteredBackendMethod(
    {
      method: "POST",
      path: "/patients/encounters/signNotes",
      body: { id: "uuid", dos: "string" },
    },
    { id: args.id, dos: args.dos },
    args.authToken,
  );

  // Re-read — existing API is a toggle; verify desired state
  const after = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    args.id,
  );
  if (after.is_signed_notes !== true) {
    throw new AuthorizationError(
      409,
      "After Sign Notes API call, is_signed_notes is not true. A concurrent toggle may have occurred. Please refresh Rounding List and verify. Chatbot will not retry automatically.",
    );
  }

  return formatSignSuccess(clinicalContext, args, {
    via: "backend_api",
    after,
    backend: api?.data || null,
    message: api?.message,
  });
}

function formatSignSuccess(clinicalContext, args, extra = {}) {
  const after = extra.after || null;
  return {
    ok: true,
    via: extra.via || "backend_api",
    encounterId: String(args.id || args.encounterId),
    isSignedNotes: true,
    visitStatus: after?.visit_status || "Completed",
    noteSignedBy: after?.note_signed_by || clinicalContext.actorId,
    message: [
      extra.message && !/successfully/i.test(String(extra.message))
        ? String(extra.message)
        : "Encounter signed successfully (Rounding List Sign Notes).",
      `Encounter ID: ${args.id || args.encounterId}`,
      "is_signed_notes is now true.",
      "Clinical note status / is_finalize were NOT changed by this API.",
      "This was encounter-level signing — not a NoteEditor signature insert.",
    ].join("\n"),
    refresh: {
      type: "encounter_notes_signed",
      encounterId: String(args.id || args.encounterId),
      patientId: String(clinicalContext.patientId),
      practiceId: String(clinicalContext.practiceId),
    },
    backend: extra.backend || null,
  };
}

module.exports = {
  METHOD_NAME,
  PROVIDER_FAMILY_ROLES,
  detectSignEncounterNotesIntent,
  detectAmbiguousSignTarget,
  assertCanSignEncounterNotes,
  assertEncounterEligibleForSign,
  assertSignStillValid,
  previewSignEncounterNotes,
  applySignBackendArgs,
  commitSignEncounterNotes,
  commitSignEncounterNotesLocal,
  signStateFingerprint,
  resolveEncounterTargetForWrite,
  formatDosForNotesApi,
  hasProviderFamilyRole,
  isFrontOfficeOnlyUser,
};
