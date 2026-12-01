// =====================================================
// MARK ENCOUNTER SEEN / UNSEEN
// =====================================================
// Practice/patient-scoped update mirroring main-backend semantics
// (visit_status + seen metadata). Never trusts model-supplied IDs
// without ClinicalContext + encounter ownership checks.

const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const { ACTION_TYPES } = require("./actionTypes");

/**
 * Map JWT roles → Rounding List UI role string sent as PATCH body.role.
 * Backend setEncounterSeenStatus uses this to auto-assign provider_id
 * (Provider / APP Provider) vs resident_id (Resident).
 * Mirrors Tiamd-plus-frontend SignIn.jsx + RoundingListPage handleToggleSeen.
 */
function mapJwtToRoundingSeenRole(user) {
  const roles = (Array.isArray(user?.roles) ? user.roles : []).map((r) =>
    String(r || "")
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, "_"),
  );
  const uiRole = String(user?.role || "").trim();
  if (["Provider", "APP Provider", "Resident"].includes(uiRole)) {
    return uiRole;
  }
  if (roles.includes("APP_PROVIDER")) return "APP Provider";
  if (
    roles.some((r) => r.includes("RESIDENT")) ||
    roles.includes("NURSE_PRACTITIONER")
  ) {
    return "Resident";
  }
  if (roles.includes("PROVIDER")) return "Provider";
  // Physician-like staff should still auto-assign via the Provider branch
  if (
    roles.some((r) =>
      ["PHYSICIAN", "PCP_PHYSICIAN", "ATTENDING", "ATTENDING_PHYSICIAN", "DOCTOR", "DR", "ADMITTING_PHYSICIAN"].includes(
        r,
      ),
    )
  ) {
    return "Provider";
  }
  return null;
}

function resolveRoundingSeenRoleFromAuth(authToken) {
  if (!authToken) return null;
  try {
    const jwt = require("jsonwebtoken");
    const secret = process.env.JWT_SECRET;
    if (!secret) return null;
    const token = String(authToken).replace(/^Bearer\s+/i, "").trim();
    if (!token) return null;
    return mapJwtToRoundingSeenRole(jwt.verify(token, secret));
  } catch {
    return null;
  }
}

/**
 * Normalize pool.execute results for SELECT vs UPDATE/INSERT RETURNING.
 */
function unwrapExecutingRows(execResult) {
  if (!execResult) return [];
  // SELECT → [rows]
  if (Array.isArray(execResult[0])) return execResult[0];
  // UPDATE/INSERT RETURNING → [{ affectedRows, rows }]
  if (execResult[0] && Array.isArray(execResult[0].rows)) {
    return execResult[0].rows;
  }
  if (Array.isArray(execResult.rows)) return execResult.rows;
  return [];
}

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

/**
 * Display name for an assigned provider/resident user row.
 * Does not invent titles; never returns a UUID.
 */
function formatAssigneeDisplayName(row) {
  if (!row) return null;
  const base =
    String(row.name || "").trim() ||
    `${row.first_name || ""} ${row.last_name || ""}`.trim() ||
    String(row.email || "").trim() ||
    null;
  if (!base) return null;
  const cred = String(row.credential || "").trim();
  if (cred && !base.includes(cred)) return `${base} ${cred}`.trim();
  return base;
}

/**
 * Preview label for Current Provider / Current Resident.
 * null id → Not assigned; id without resolvable practice-scoped name → Name unavailable.
 */
function assigneePreviewLabel(id, displayName) {
  if (id == null || String(id).trim() === "") return "Not assigned";
  const name = String(displayName || "").trim();
  if (!name) return "Name unavailable";
  // Never surface raw UUIDs even if a caller mistakenly passed the id as name
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      name,
    )
  ) {
    return "Name unavailable";
  }
  return name;
}

/**
 * Load encounter only if it belongs to the authorized patient + practice.
 * Provider/resident names are resolved only when the user belongs to the
 * same practice (via user_location_access → locations).
 */
async function loadAuthorizedEncounter(pool, clinicalContext, encounterId) {
  requireWritablePatientContext(clinicalContext);
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const [rows] = await pool.execute(
    `
      SELECT
        e.id,
        e.patient_id,
        e.visit_status,
        e.visit_type,
        e.provider_id,
        e.resident_id,
        e.location_id,
        e.seen_by_user_id,
        e.seen_by_role,
        e.seen_at,
        e.is_not_seen,
        e.date_of_service,
        e.is_delete,
        COALESCE(e.is_signed_notes, false) AS is_signed_notes,
        COALESCE(e.is_sidelist, false) AS is_sidelist,
        e.sidelist_reason,
        l.practice_id,
        l.location_name,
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
        ) AS provider_name,
        u.credential AS provider_credential,
        NULLIF(
          TRIM(
            COALESCE(res.first_name, '') || ' ' || COALESCE(res.last_name, '')
            || CASE
              WHEN NULLIF(TRIM(COALESCE(res.credential, '')), '') IS NOT NULL
              THEN ' ' || TRIM(res.credential)
              ELSE ''
            END
          ),
          ''
        ) AS resident_name,
        res.credential AS resident_credential
      FROM public.encounters e
      INNER JOIN public.locations l
        ON l.id = e.location_id
      LEFT JOIN public.users u
        ON u.id = e.provider_id
       AND EXISTS (
         SELECT 1
         FROM public.user_location_access ula
         INNER JOIN public.locations loc
           ON loc.id = ula.location_id
         WHERE ula.user_id = u.id
           AND loc.practice_id = l.practice_id
       )
      LEFT JOIN public.users res
        ON res.id = e.resident_id
       AND EXISTS (
         SELECT 1
         FROM public.user_location_access ula
         INNER JOIN public.locations loc
           ON loc.id = ula.location_id
         WHERE ula.user_id = res.id
           AND loc.practice_id = l.practice_id
       )
      WHERE e.id = ?
        AND e.patient_id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false
      LIMIT 1
    `,
    [encounterId, clinicalContext.patientId, clinicalContext.practiceId],
  );

  if (!rows?.[0]) {
    throw new AuthorizationError(404, "Encounter not found");
  }
  return rows[0];
}

function resolveVisitStatuses(existingStatuses) {
  const set = new Set(
    (existingStatuses || []).map((s) => String(s || "").trim()).filter(Boolean),
  );
  const has = (v) => set.has(v);
  const seenVisitStatus =
    (has("Seen") && "Seen") ||
    (has("Completed") && "Completed") ||
    (has("In Progress") && "In Progress") ||
    (has("In-Progress") && "In-Progress") ||
    "Completed";
  const unseenVisitStatus =
    (has("Not Seen") && "Not Seen") ||
    (has("Not-Seen") && "Not-Seen") ||
    (has("Unseen") && "Unseen") ||
    "Not Seen";
  return { seenVisitStatus, unseenVisitStatus };
}

async function loadDistinctVisitStatuses(pool) {
  const [rows] = await pool.execute(
    `SELECT DISTINCT visit_status FROM public.encounters WHERE visit_status IS NOT NULL`,
  );
  return (rows || []).map((r) => r.visit_status);
}

/**
 * Visit-status seen detection (Rounding List eye toggle).
 * Does NOT use is_not_seen — that flag is a separate "Marked not seen" feature.
 */
function isCurrentlySeen(row) {
  const status = String(row.visit_status || "").toLowerCase();
  return (
    status === "seen" ||
    status === "completed" ||
    status === "in progress" ||
    status === "in-progress"
  );
}

/**
 * Predict PATCH /seen side effects from existing backend CASE logic.
 * APP Provider path clears provider_id/resident_id when they equal the actor.
 * Provider/Resident path binds the comparison value to (seen ? userId : null),
 * so assignment is typically NOT cleared on unseen under that branch.
 */
function predictSeenPatchSideEffects(row, {
  targetSeen,
  actorId,
  role = null,
} = {}) {
  const statuses = resolveVisitStatuses([
    row?.visit_status,
    "Seen",
    "Completed",
    "Not Seen",
  ]);
  const nextStatus = targetSeen
    ? statuses.seenVisitStatus
    : statuses.unseenVisitStatus;
  const uiRole = String(role || "").trim() || "Provider";
  const assignmentClears = [];
  let assignmentNote = null;

  if (!targetSeen) {
    if (uiRole === "APP Provider") {
      if (
        row?.provider_id != null &&
        String(row.provider_id) === String(actorId)
      ) {
        assignmentClears.push("provider_id");
      }
      if (
        row?.resident_id != null &&
        String(row.resident_id) === String(actorId)
      ) {
        assignmentClears.push("resident_id");
      }
      assignmentNote =
        "APP Provider unseen path may clear provider_id / resident_id when they match the actor.";
    } else {
      assignmentNote =
        "Provider/Resident unseen path updates visit_status and clears seen_* metadata; " +
        "current API CASE binding typically leaves provider_id / resident_id unchanged on unseen.";
    }
  } else if (uiRole === "Resident") {
    assignmentNote =
      "Marking seen as Resident may set resident_id to the actor (provider_id preserved when already set).";
  } else if (uiRole === "APP Provider") {
    assignmentNote =
      "Marking seen as APP Provider may set provider_id or resident_id depending on current assignment.";
  } else {
    assignmentNote =
      "Marking seen as Provider may set provider_id to the actor.";
  }

  return {
    nextStatus,
    assignmentClears,
    assignmentNote,
    isNotSeenUnchanged: true,
    previousIsNotSeen: row?.is_not_seen === true,
    clearsSeenMetadata: !targetSeen,
  };
}

function formatSideEffectLines(effects, { targetSeen } = {}) {
  const lines = [
    "Side effects of PATCH /patients/encounters/:id/seen:",
    `- visit_status: → ${effects.nextStatus}`,
    targetSeen
      ? "- seen_by_user_id / seen_by_role / seen_at: set for this actor"
      : "- seen_by_user_id / seen_by_role / seen_at: cleared",
    effects.assignmentClears.length
      ? `- Assignment cleared for this actor: ${effects.assignmentClears.join(", ")}`
      : "- Assignment: no actor-matched clear predicted for this role path",
    effects.assignmentNote ? `- Note: ${effects.assignmentNote}` : null,
    "- is_not_seen flag: NOT changed (separate Rounding List feature; out of scope)",
  ];
  return lines.filter(Boolean);
}

/**
 * Build preview payload for mark seen/unseen (no write).
 */
async function previewEncounterSeenChange(pool, clinicalContext, {
  encounterId,
  seen,
  authToken = null,
  role = undefined,
} = {}) {
  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const currentlySeen = isCurrentlySeen(row);
  const targetSeen = Boolean(seen);

  if (currentlySeen === targetSeen) {
    return {
      ok: true,
      noop: true,
      actionType: targetSeen
        ? ACTION_TYPES.MARK_ENCOUNTER_SEEN
        : ACTION_TYPES.MARK_ENCOUNTER_UNSEEN,
      encounterId: String(row.id),
      dateOfService: row.date_of_service,
      currentStatus: row.visit_status,
      targetSeen,
      previewText: targetSeen
        ? `Encounter ${row.date_of_service || row.id} is already marked seen (status: ${row.visit_status || "—"}). No change needed.`
        : `Encounter ${row.date_of_service || row.id} is already unmarked / not seen (status: ${row.visit_status || "—"}). No change needed.`,
    };
  }

  const actionType = targetSeen
    ? ACTION_TYPES.MARK_ENCOUNTER_SEEN
    : ACTION_TYPES.MARK_ENCOUNTER_UNSEEN;

  const resolvedRole =
    (role != null && String(role).trim() !== ""
      ? String(role).trim()
      : null) || resolveRoundingSeenRoleFromAuth(authToken);

  const effects = predictSeenPatchSideEffects(row, {
    targetSeen,
    actorId: clinicalContext.actorId,
    role: resolvedRole,
  });

  const providerDisplay = formatAssigneeDisplayName({
    name: row.provider_name,
    credential: row.provider_credential,
  });
  const residentDisplay = formatAssigneeDisplayName({
    name: row.resident_name,
    credential: row.resident_credential,
  });
  const currentProviderLabel = assigneePreviewLabel(
    row.provider_id,
    providerDisplay,
  );
  const currentResidentLabel = assigneePreviewLabel(
    row.resident_id,
    residentDisplay,
  );

  const previewText = [
    targetSeen
      ? "I can mark this encounter as SEEN."
      : "I can mark this encounter as UNSEEN (visit Not Seen).",
    `Date of service: ${row.date_of_service || "—"}`,
    `Current status: ${row.visit_status || "—"}`,
    `Encounter ID: ${row.id}`,
    `Location: ${row.location_name || "—"}`,
    "",
    `Current Provider: ${currentProviderLabel}`,
    `Current Resident: ${currentResidentLabel}`,
    "",
    ...formatSideEffectLines(effects, { targetSeen }),
    "",
    'Reply "confirm" to apply this change, or "cancel" to abort.',
    "No chart update has been performed yet.",
  ].join("\n");

  return {
    ok: true,
    noop: false,
    actionType,
    encounterId: String(row.id),
    dateOfService: row.date_of_service,
    currentStatus: row.visit_status,
    targetSeen,
    currentProviderName: currentProviderLabel,
    currentResidentName: currentResidentLabel,
    sideEffects: effects,
    previewText,
    payload: {
      encounterId: String(row.id),
      seen: targetSeen,
      role: resolvedRole || undefined,
      previousStatus: row.visit_status,
      previousSeenAt: row.seen_at,
      previousSeenByUserId: row.seen_by_user_id,
      previousProviderId: row.provider_id || null,
      previousResidentId: row.resident_id || null,
      previousIsNotSeen: row.is_not_seen === true,
      predictedAssignmentClears: effects.assignmentClears,
    },
  };
}

/**
 * Local SQL fallback mirroring main-backend setEncounterSeenStatus.
 * Does NOT modify is_not_seen (separate product feature).
 */
async function commitEncounterSeenChangeLocal(pool, clinicalContext, {
  encounterId,
  seen,
  role = undefined,
  authToken = null,
} = {}) {
  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const statuses = await loadDistinctVisitStatuses(pool);
  const { seenVisitStatus, unseenVisitStatus } = resolveVisitStatuses(statuses);
  const targetSeen = Boolean(seen);
  const visitStatus = targetSeen ? seenVisitStatus : unseenVisitStatus;
  const actorId = clinicalContext.actorId;
  const resolvedRole =
    (role != null && String(role).trim() !== ""
      ? String(role).trim()
      : null) ||
    resolveRoundingSeenRoleFromAuth(authToken) ||
    "Provider";
  const priorIsNotSeen = row.is_not_seen === true;

  let execResult;
  if (resolvedRole === "APP Provider") {
    // Mirrors backend APP Provider CASE (uses actor id for clear-on-unseen).
    execResult = await pool.execute(
      `
        UPDATE public.encounters
        SET
          visit_status = ?,
          seen_by_user_id = CASE WHEN ? THEN ?::uuid ELSE NULL END,
          seen_by_role = CASE
            WHEN NOT ? THEN NULL
            WHEN provider_id IS NOT NULL THEN 'RESIDENT'
            ELSE 'DOCTOR'
          END,
          provider_id = CASE
            WHEN NOT ? AND provider_id = ?::uuid THEN NULL
            WHEN ? AND provider_id IS NULL THEN ?::uuid
            ELSE provider_id
          END,
          resident_id = CASE
            WHEN NOT ? AND resident_id = ?::uuid THEN NULL
            WHEN ? AND provider_id IS NOT NULL THEN ?::uuid
            ELSE resident_id
          END,
          seen_at = CASE WHEN ? THEN NOW() ELSE NULL END
        WHERE id = ?
          AND patient_id = ?
        RETURNING
          id,
          visit_status,
          is_not_seen,
          seen_by_user_id,
          seen_by_role,
          seen_at,
          provider_id,
          resident_id,
          date_of_service
      `,
      [
        visitStatus,
        targetSeen,
        actorId,
        targetSeen,
        targetSeen,
        actorId,
        targetSeen,
        actorId,
        targetSeen,
        actorId,
        targetSeen,
        actorId,
        targetSeen,
        encounterId,
        clinicalContext.patientId,
      ],
    );
  } else {
    // Mirrors backend Provider/Resident CASE binding (comparison value is
    // seen ? userId : null — so unseen typically does not clear assignment).
    const assignValue = targetSeen ? actorId : null;
    const seenByRole = targetSeen
      ? resolvedRole === "Resident"
        ? "RESIDENT"
        : "DOCTOR"
      : null;
    execResult = await pool.execute(
      `
        UPDATE public.encounters
        SET
          visit_status = ?,
          seen_by_user_id = CASE WHEN ? THEN ?::uuid ELSE NULL END,
          seen_by_role = ?,
          provider_id = CASE
            WHEN NOT ? AND provider_id IS NOT DISTINCT FROM ?::uuid THEN NULL
            WHEN ? AND ? <> 'Resident' THEN ?::uuid
            ELSE provider_id
          END,
          resident_id = CASE
            WHEN NOT ? AND resident_id IS NOT DISTINCT FROM ?::uuid THEN NULL
            WHEN ? AND ? = 'Resident' THEN ?::uuid
            ELSE resident_id
          END,
          seen_at = CASE WHEN ? THEN NOW() ELSE NULL END
        WHERE id = ?
          AND patient_id = ?
        RETURNING
          id,
          visit_status,
          is_not_seen,
          seen_by_user_id,
          seen_by_role,
          seen_at,
          provider_id,
          resident_id,
          date_of_service
      `,
      [
        visitStatus,
        targetSeen,
        actorId,
        seenByRole,
        targetSeen,
        assignValue,
        targetSeen,
        resolvedRole,
        actorId,
        targetSeen,
        assignValue,
        targetSeen,
        resolvedRole,
        actorId,
        targetSeen,
        encounterId,
        clinicalContext.patientId,
      ],
    );
  }

  const result = unwrapExecutingRows(execResult)[0];
  if (!result) {
    throw new AuthorizationError(404, "Encounter not found");
  }

  // Guard: local fallback must never flip is_not_seen
  if (Boolean(result.is_not_seen) !== priorIsNotSeen) {
    throw new AuthorizationError(
      500,
      "Local seen update incorrectly changed is_not_seen — refusing write.",
    );
  }

  await loadAuthorizedEncounter(pool, clinicalContext, encounterId);

  return {
    ok: true,
    via: "local_sql",
    encounterId: String(result.id),
    visitStatus: result.visit_status,
    isNotSeen: Boolean(result.is_not_seen),
    providerId: result.provider_id || null,
    residentId: result.resident_id || null,
    seenAt: result.seen_at,
    dateOfService: result.date_of_service,
    targetSeen,
    message: targetSeen
      ? `Encounter ${result.date_of_service || result.id} marked as seen (${result.visit_status}).`
      : `Encounter ${result.date_of_service || result.id} marked as unseen (${result.visit_status}).`,
  };
}

/**
 * Commit seen/unseen after approval.
 * Default: PATCH main-backend /api/patients/encounters/:id/seen with user token.
 * Preview stays local read. Set CHATBOT_WRITE_VIA_BACKEND=0 for local-SQL tests.
 */
async function commitEncounterSeenChange(pool, clinicalContext, {
  encounterId,
  seen,
  authToken = null,
  role = undefined,
} = {}) {
  // Always re-check patient/practice ownership before any write path
  const before = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const targetSeen = Boolean(seen);

  // Rounding List always sends body.role so backend auto-assigns physician.
  // Chatbot must do the same or provider_id stays null.
  const resolvedRole =
    (role != null && String(role).trim() !== ""
      ? String(role).trim()
      : null) || resolveRoundingSeenRoleFromAuth(authToken);

  const {
    writesViaBackend,
    invokeRegisteredBackendMethod,
  } = require("../backendApiClient");

  if (writesViaBackend()) {
    const apiArgs = { encounterId, seen: targetSeen };
    if (resolvedRole) apiArgs.role = resolvedRole;
    const api = await invokeRegisteredBackendMethod(
      {
        method: "PATCH",
        path: "/patients/encounters/:encounterId/seen",
        body: { seen: "boolean", role: "string?" },
      },
      apiArgs,
      authToken,
    );

    // Re-read authoritative row after backend write
    const after = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
    return {
      ok: true,
      via: "backend_api",
      encounterId: String(after.id),
      visitStatus: after.visit_status,
      isNotSeen: Boolean(after.is_not_seen),
      seenAt: after.seen_at,
      dateOfService: after.date_of_service || before.date_of_service,
      targetSeen,
      backend: api.data || null,
      message: (() => {
        const detailed = targetSeen
          ? `Encounter ${after.date_of_service || after.id} marked as seen (${after.visit_status}).`
          : `Encounter ${after.date_of_service || after.id} marked as unseen (${after.visit_status}).`;
        const backendMsg = String(api.message || "").trim();
        if (
          !backendMsg ||
          /encounter status updated/i.test(backendMsg) ||
          /updated successfully/i.test(backendMsg)
        ) {
          return detailed;
        }
        return backendMsg;
      })(),
    };
  }

  return commitEncounterSeenChangeLocal(pool, clinicalContext, {
    encounterId,
    seen: targetSeen,
    role: resolvedRole,
    authToken,
  });
}

module.exports = {
  loadAuthorizedEncounter,
  previewEncounterSeenChange,
  commitEncounterSeenChange,
  commitEncounterSeenChangeLocal,
  isCurrentlySeen,
  resolveVisitStatuses,
  predictSeenPatchSideEffects,
  formatSideEffectLines,
  formatAssigneeDisplayName,
  assigneePreviewLabel,
  mapJwtToRoundingSeenRole,
  resolveRoundingSeenRoleFromAuth,
};
