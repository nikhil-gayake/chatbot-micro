// =====================================================
// BULK MARK ENCOUNTER SEEN (Phase 2.1 — PRACTICE worklist)
// =====================================================
// Reuses single-encounter mark-seen (loadAuthorizedEncounter +
// commitEncounterSeenChange) per record. Never uses bulkSeen HTTP.
// Never trusts Gemini-supplied encounter IDs.

const { createHash } = require("crypto");
const { AuthorizationError } = require("../authorizationService");
const {
  createClinicalContext,
  hasAuthorizedPracticeScope,
} = require("../clinicalContextService");
const {
  loadAuthorizedEncounter,
  commitEncounterSeenChange,
  isCurrentlySeen,
  predictSeenPatchSideEffects,
  formatSideEffectLines,
  resolveRoundingSeenRoleFromAuth,
} = require("./encounterSeenAction");
const { ACTION_TYPES } = require("./actionTypes");
const {
  getPracticeEncounterWorklist,
  detectPracticeWorklistIntent,
  SEEN_FILTER,
  SIDELIST_FILTER,
  validateWorklistCollection,
  MAX_LIMIT,
  clampLimit,
} = require("../practiceWorklistService");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../../utils/patientUtils");

const METHOD_NAME = "bulk_mark_encounters_seen";
const BULK_SEEN_MAX =
  Number(process.env.CHATBOT_BULK_SEEN_MAX) || Math.min(25, MAX_LIMIT);

const SEEN_PERM_MODULE = "rounding_list";
const SEEN_PERM_KEY = "seen";
const SEEN_PERM_BYPASS_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "PROVIDER",
  "DOCTOR",
  "PHYSICIAN",
]);

/**
 * Ambiguous bulk seen/unseen wording that needs clarification.
 * Read-only "show unseen" is handled elsewhere (returns null here).
 */
function detectAmbiguousBulkSeenIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (/\b(show|list|display|how\s+many|which|what|are\s+there|count)\b/.test(lower)) {
    return null;
  }
  // "mark all encounters" without seen/unseen direction
  if (
    /\b(mark|set|make)\b.{0,40}\b(all|every|these|those|selected|today)\b.{0,40}\bencounters?\b/.test(
      lower,
    ) &&
    !/\b(as|to)\s+(un)?seen\b/.test(lower) &&
    !/\bunseen\b/.test(lower) &&
    !/\bas\s+seen\b/.test(lower) &&
    !/\bnot\s+seen\b/.test(lower)
  ) {
    return {
      ambiguous: true,
      clarification:
        'Should I mark them as seen or as unseen? For example: "Mark all today\'s seen encounters as unseen" or "Mark all unseen encounters as seen".',
    };
  }
  return null;
}

function detectBulkMarkSeenIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Read-only worklist requests never become writes
  if (
    /\b(show|list|display|how\s+many|which|what|are\s+there|count)\b/.test(
      lower,
    ) &&
    !/\b(mark|set|make|do|put|change)\b/.test(lower)
  ) {
    return null;
  }

  // Explicit write → unseen (takes priority over "seen encounters" nouns)
  // "mark all seen … as unseen" / "mark … completed … as unseen"
  const targetsUnseen =
    /\b(as|to)\s+unseen\b/.test(lower) ||
    /\bback\s+to\s+(not\s+seen|unseen)\b/.test(lower) ||
    /\b(as|to)\s+not\s+seen\b/.test(lower) ||
    (/\b(mark|set|make|do|put|change)\b.{0,80}\bunseen\b/.test(lower) &&
      !/\b(as|to)\s+seen\b/.test(lower));

  // Write → seen. "unseen encounters as seen" is OK.
  const targetsSeen =
    /\b(as|to)\s+seen\b/.test(lower) ||
    (/\bmark\b.{0,40}\bseen\b/.test(lower) && !targetsUnseen) ||
    (/\b(make|set)\b.{0,30}\bseen\b/.test(lower) && !targetsUnseen) ||
    /\b(add|put|move)\b.{0,50}\bto\s+seen\b/.test(lower) ||
    // "seen all / seen today's encounters" (word "seen", not "unseen")
    (/\bseen\b.{0,40}\b(all|every|today|encounters?)\b/.test(lower) &&
      !/\bunseen\b/.test(lower) &&
      !targetsUnseen) ||
    (/\b(all|every|today).{0,40}\bseen\b/.test(lower) &&
      !/\bunseen\b/.test(lower) &&
      !targetsUnseen) ||
    // Shorthand: "unseen all today encounters" → mark those unseen as seen
    // (not when the ask is explicitly mark/do unseen)
    (!targetsUnseen &&
      /\bunseen\b/.test(lower) &&
      /\b(all|every)\b/.test(lower) &&
      (/\btoday\b/.test(lower) || /\bencounters?\b/.test(lower)) &&
      !/\b(show|list|display|how\s+many|which|what|are\s+there)\b/.test(
        lower,
      ));

  if (!targetsSeen && !targetsUnseen) return null;

  // Status questions ("already marked as seen?") are not writes
  if (
    /^(is|are|was|were)\b/.test(lower) ||
    (/\b(already|status|how\s+many)\b/.test(lower) &&
      !/\b(mark|add|put|set|make|do)\b/.test(lower) &&
      !/\bto\s+seen\b/.test(lower) &&
      !/\bto\s+unseen\b/.test(lower) &&
      !/\bseen\b.{0,20}\b(all|today|encounters?)\b/.test(lower))
  ) {
    return null;
  }

  // Require multi-record signal. Singular "this encounter" stays individual.
  const bulkSignal =
    /\b(all|every|these|those|selected|matching|worklist)\b/.test(lower) ||
    /\b(?:first|top)\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(
      lower,
    ) ||
    /\bencounters\b/.test(lower) ||
    /\btoday'?s?\b/.test(lower) ||
    (/\bencounter\b/.test(lower) &&
      /\b(all|every|selected|matching|eligible)\b/.test(lower));

  if (!bulkSignal) return null;

  const WORD_COUNTS = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
  };
  const firstN =
    lower.match(/\b(?:first|top)\s+(\d{1,3})\b/) ||
    lower.match(
      /\b(?:first|top)\s+(one|two|three|four|five|six|seven|eight|nine|ten)\b/,
    );
  let limit = null;
  if (firstN) {
    const raw = firstN[1];
    const n = WORD_COUNTS[raw] != null ? WORD_COUNTS[raw] : Number(raw);
    limit = clampLimit(n, BULK_SEEN_MAX);
  }
  const allMatching =
    /\b(all|every|entire|whole)\b/.test(lower) ||
    /\ball\s+eligible\b/.test(lower) ||
    /\bthis\s+worklist\b/.test(lower) ||
    /\btoday'?s?\b/.test(lower);

  const targetSeen = !targetsUnseen;
  const worklistHint = detectPracticeWorklistIntent(lower) || {};
  // Mark-seen selects unseen rows; mark-unseen selects currently seen rows
  worklistHint.seen = targetSeen ? SEEN_FILTER.UNSEEN : SEEN_FILTER.SEEN;
  worklistHint.sidelist =
    worklistHint.sidelist && worklistHint.sidelist !== "any"
      ? worklistHint.sidelist
      : SIDELIST_FILTER.EXCLUDE;
  if (/\bpending\b/.test(lower)) {
    const { NOTE_FILTER } = require("../practiceWorklistService");
    worklistHint.noteFilter = NOTE_FILTER.PENDING;
  }
  if (/\btoday\b/.test(lower) && !worklistHint.dos) {
    worklistHint.dos = require("../practiceWorklistService").clinicTodayYmd();
  }
  if (/\bmy\b/.test(lower)) worklistHint.mineOnly = true;

  return {
    action: targetSeen ? "bulk_mark_seen" : "bulk_mark_unseen",
    seen: targetSeen,
    allMatching,
    limit,
    worklistHint,
  };
}

function snapshotFingerprint(encounterIds) {
  const sorted = [...(encounterIds || [])].map(String).sort();
  return createHash("sha256").update(sorted.join("|")).digest("hex").slice(0, 24);
}

function permissionsAllowSeen(permissions) {
  const mod = permissions?.[SEEN_PERM_MODULE];
  const value = mod?.[SEEN_PERM_KEY];
  return value === true || value === "t" || value === 1 || value === "1";
}

function hasSeenRoleBypass(user) {
  const roles = new Set(
    [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])]
      .map((r) => String(r || "").toUpperCase().replace(/\s+/g, "_"))
      .filter(Boolean),
  );
  for (const r of roles) {
    if (SEEN_PERM_BYPASS_ROLES.has(r)) return true;
  }
  return false;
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
 * Enforce rounding_list.seen (or role bypass). Mirrors assign-permission pattern.
 */
async function assertCanMarkSeen({ authToken } = {}) {
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_SEEN_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You don't have permission to mark patient as seen/unseen",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_SEEN_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You don't have permission to mark patient as seen/unseen",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (hasSeenRoleBypass(user)) {
    return { ok: true, via: "role_bypass", userId: String(user.id) };
  }

  const { invokeBackendRequest } = require("../backendApiClient");
  const api = await invokeBackendRequest({
    authToken,
    method: "GET",
    path: "/api/user/my-permissions",
  });
  const permissions = api?.data?.data || api?.data || {};
  if (!permissionsAllowSeen(permissions)) {
    throw new AuthorizationError(
      403,
      "You don't have permission to mark patient as seen/unseen",
    );
  }
  return { ok: true, via: "my_permissions", userId: String(user.id) };
}

/**
 * Practice-scoped encounter load (no prior patient binding required).
 * Returns row only when encounter belongs to authorized practice.
 */
async function loadAuthorizedEncounterInPractice(
  pool,
  clinicalContext,
  encounterId,
) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }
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
        e.date_of_service,
        e.is_delete,
        e.is_not_seen,
        e.seen_by_user_id,
        e.seen_by_role,
        COALESCE(e.is_sidelist, false) AS is_sidelist,
        l.practice_id,
        l.location_name,
        TRIM(COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')) AS patient_name,
        e.mrn AS mrn
      FROM public.encounters e
      INNER JOIN public.locations l ON l.id = e.location_id
      LEFT JOIN public.patients p ON p.id = e.patient_id
      WHERE e.id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false
      LIMIT 1
    `,
    [encounterId, clinicalContext.practiceId],
  );

  if (!rows?.[0]) {
    throw new AuthorizationError(404, "Encounter not found");
  }
  return rows[0];
}

function patientContextForEncounter(practiceContext, encounterRow) {
  return createClinicalContext({
    actorId: practiceContext.actorId,
    practiceId: practiceContext.practiceId,
    patientId: encounterRow.patient_id,
    encounterId: encounterRow.id,
    epoch: practiceContext.epoch,
  });
}

/**
 * Resolve trusted encounter IDs for bulk mark-seen.
 * Prefer session collection; otherwise re-fetch worklist from filters.
 */
async function resolveBulkSeenTargets({
  pool,
  clinicalContext,
  prompt,
  collectionRef = null,
  sessionEpoch = null,
  intent = null,
} = {}) {
  const detected = intent || detectBulkMarkSeenIntent(prompt);
  if (!detected) {
    return { ok: false, reason: "not_bulk", message: null };
  }

  let collection = null;
  const validated = validateWorklistCollection({
    collectionRef,
    clinicalContext,
    sessionEpoch,
  });

  if (validated.ok) {
    collection = validated.collectionRef;
  }

  const targetSeen = detected.seen !== false;
  // "all matching" → re-query using stored/detected filters up to batch max
  const filters = {
    ...(collection?.filter || detected.worklistHint || {}),
    // Mark-seen → find unseen; mark-unseen → find currently seen
    seen: targetSeen ? SEEN_FILTER.UNSEEN : SEEN_FILTER.SEEN,
    sidelist:
      collection?.filter?.sidelist ||
      detected.worklistHint?.sidelist ||
      SIDELIST_FILTER.EXCLUDE,
    countOnly: false,
  };

  if (detected.limit) {
    filters.limit = detected.limit;
    filters.offset = 0;
  } else if (detected.allMatching) {
    filters.limit = BULK_SEEN_MAX;
    filters.offset = 0;
  } else if (collection?.encounterIds?.length) {
    // Use exact snapshot IDs from trusted collection (displayed / selected page)
    return {
      ok: true,
      source: "collection",
      collection,
      encounterIds: collection.encounterIds.slice(0, BULK_SEEN_MAX),
      totalMatching: collection.total,
      capped: collection.encounterIds.length > BULK_SEEN_MAX,
      needsRefresh: false,
    };
  }

  // Missing/expired collection or all-matching → fresh authorized worklist read
  const worklist = await getPracticeEncounterWorklist(
    pool,
    clinicalContext,
    filters,
  );

  if (!worklist.total) {
    return {
      ok: true,
      source: "worklist_refresh",
      collection: worklist.collectionRef,
      encounterIds: [],
      totalMatching: 0,
      capped: false,
      needsRefresh: !validated.ok,
      empty: true,
      message: worklist.message,
    };
  }

  if (worklist.total > BULK_SEEN_MAX && detected.allMatching && !detected.limit) {
    return {
      ok: false,
      reason: "batch_limit",
      totalMatching: worklist.total,
      limit: BULK_SEEN_MAX,
      collection: worklist.collectionRef,
      message: [
        `Found ${worklist.total} matching encounters, which exceeds the safe bulk limit of ${BULK_SEEN_MAX}.`,
        "Please narrow the filters (date, unseen only, my encounters) or ask for the first N encounters.",
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const ids = (worklist.rows || [])
    .map((r) => r.encounterId)
    .filter(Boolean)
    .slice(0, detected.limit || BULK_SEEN_MAX);

  return {
    ok: true,
    source: validated.ok && !detected.allMatching ? "collection" : "worklist_refresh",
    collection: worklist.collectionRef,
    encounterIds: ids,
    totalMatching: worklist.total,
    capped: worklist.total > ids.length,
    needsRefresh: !validated.ok,
    rows: worklist.rows,
  };
}

/**
 * Preview bulk mark-seen / mark-unseen for exact encounter IDs (no writes).
 */
async function previewBulkMarkSeen(pool, clinicalContext, {
  encounterIds = [],
  collectionId = null,
  collectionFingerprint = null,
  authToken = null,
  seen = true,
} = {}) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  await assertCanMarkSeen({ authToken });

  const targetSeen = seen !== false;
  const verb = targetSeen ? "SEEN" : "UNSEEN";
  const title = targetSeen ? "BULK MARK SEEN — PREVIEW" : "BULK MARK UNSEEN — PREVIEW";
  const alreadyLabel = targetSeen ? "Already seen" : "Already unseen";
  const eligibleLabel = targetSeen
    ? "Eligible to mark seen"
    : "Eligible to mark unseen";
  const resolvedRole = resolveRoundingSeenRoleFromAuth(authToken);

  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  if (!ids.length) {
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      previewText: [
        `No encounters are available to mark as ${targetSeen ? "seen" : "unseen"}.`,
        "Retrieve a worklist first, then ask again.",
        "No chart update was performed.",
      ].join("\n"),
      eligible: [],
      alreadyInState: [],
      blocked: [],
    };
  }

  if (ids.length > BULK_SEEN_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk mark-${targetSeen ? "seen" : "unseen"} is limited to ${BULK_SEEN_MAX} encounters per confirmation.`,
    );
  }

  const eligible = [];
  const alreadyInState = [];
  const blocked = [];
  const assignmentClearCount = { provider_id: 0, resident_id: 0 };

  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      // Also prove patient-scoped auth path used by single mark-seen
      const patientCtx = patientContextForEncounter(clinicalContext, row);
      await loadAuthorizedEncounter(pool, patientCtx, encounterId);

      const effects = predictSeenPatchSideEffects(row, {
        targetSeen,
        actorId: clinicalContext.actorId,
        role: resolvedRole,
      });
      for (const key of effects.assignmentClears) {
        if (assignmentClearCount[key] != null) {
          assignmentClearCount[key] += 1;
        }
      }

      const dosYmd = normalizeDateToYMD(row.date_of_service) || null;
      const item = {
        encounterId: String(row.id),
        patientId: String(row.patient_id),
        patientName: String(row.patient_name || "").trim() || "Unknown patient",
        mrn: row.mrn == null ? null : String(row.mrn),
        dateOfService: dosYmd,
        dateOfServiceDisplay: dosYmd
          ? formatDateForDisplay(dosYmd)
          : null,
        currentStatus: row.visit_status,
        providerId: row.provider_id || null,
        residentId: row.resident_id || null,
        isNotSeen: row.is_not_seen === true,
        predictedAssignmentClears: effects.assignmentClears,
        isSidelist: Boolean(row.is_sidelist),
      };

      const currentlySeen = isCurrentlySeen(row);
      // Mark-seen: eligible when not seen. Mark-unseen: eligible when seen.
      if (currentlySeen === targetSeen) {
        alreadyInState.push({
          ...item,
          reason: targetSeen ? "already_seen" : "already_unseen",
        });
      } else {
        eligible.push(item);
      }
    } catch (err) {
      blocked.push({
        encounterId: String(encounterId),
        reason: err.message || "unauthorized_or_missing",
        status: err.status || 403,
      });
    }
  }

  const formatRow = (r, i) => {
    const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
    return [
      `${i + 1}. Patient: ${r.patientName} | MRN: ${r.mrn || "—"} | DOS: ${dos} | Status: ${r.currentStatus || "—"}`,
      `   Encounter ID: ${r.encounterId}`,
    ];
  };

  if (!eligible.length) {
    const lines = [
      title,
      `Selected: ${ids.length}`,
      `Eligible: 0`,
      `${alreadyLabel}: ${alreadyInState.length}`,
      `Blocked: ${blocked.length}`,
    ];
    if (alreadyInState.length) {
      lines.push("", `${alreadyLabel} (no change):`);
      alreadyInState.slice(0, 10).forEach((r, i) => {
        lines.push(...formatRow(r, i));
      });
    }
    if (blocked.length) {
      lines.push("", "Blocked:");
      blocked.forEach((r, i) => {
        lines.push(`${i + 1}. Encounter ID: ${r.encounterId} — ${r.reason}`);
      });
    }
    lines.push("", "No eligible encounters to update. No chart update was performed.");
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      previewText: lines.join("\n"),
      eligible,
      alreadyInState,
      alreadySeen: alreadyInState,
      blocked,
      payload: { seen: targetSeen },
    };
  }

  const lines = [
    title,
    `Selected encounters: ${ids.length}`,
    `${eligibleLabel}: ${eligible.length}`,
    `${alreadyLabel}: ${alreadyInState.length}`,
    `Blocked / ineligible: ${blocked.length}`,
    `Requested change: mark as ${verb}`,
    "",
    "Eligible encounters:",
  ];

  eligible.forEach((r, i) => {
    lines.push(...formatRow(r, i));
  });

  if (alreadyInState.length) {
    lines.push("", `Excluded — ${alreadyLabel.toLowerCase()}:`);
    alreadyInState.slice(0, 8).forEach((r, i) => {
      lines.push(...formatRow(r, i));
    });
  }

  if (blocked.length) {
    lines.push("", "Excluded — blocked:");
    blocked.forEach((r, i) => {
      lines.push(`${i + 1}. Encounter ID: ${r.encounterId} — ${r.reason}`);
    });
  }

  const sampleEffects = predictSeenPatchSideEffects(
    {
      visit_status: eligible[0]?.currentStatus,
      provider_id: eligible[0]?.providerId,
      resident_id: eligible[0]?.residentId,
      is_not_seen: eligible[0]?.isNotSeen,
    },
    {
      targetSeen,
      actorId: clinicalContext.actorId,
      role: resolvedRole,
    },
  );

  lines.push("", ...formatSideEffectLines(sampleEffects, { targetSeen }));
  if (assignmentClearCount.provider_id || assignmentClearCount.resident_id) {
    lines.push(
      `- Eligible rows with predicted provider_id clear: ${assignmentClearCount.provider_id}`,
      `- Eligible rows with predicted resident_id clear: ${assignmentClearCount.resident_id}`,
    );
  }
  lines.push(
    "- This action does NOT call POST /marknotseen and does NOT change is_not_seen.",
    "",
    'Reply "confirm" to apply this exact bulk change, or "cancel" to abort.',
    "Confirmation cannot change the target encounter list.",
    "No chart update has been performed yet.",
  );

  const fingerprint = snapshotFingerprint(eligible.map((e) => e.encounterId));

  return {
    ok: true,
    noop: false,
    actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
    encounterId: eligible[0]?.encounterId || null,
    previewText: lines.join("\n"),
    eligible,
    alreadyInState,
    alreadySeen: alreadyInState,
    blocked,
    sideEffects: sampleEffects,
    payload: {
      methodName: METHOD_NAME,
      seen: targetSeen,
      collectionId: collectionId || null,
      collectionFingerprint: collectionFingerprint || fingerprint,
      snapshotFingerprint: fingerprint,
      encounterIds: eligible.map((e) => e.encounterId),
      alreadySeenIds: alreadyInState.map((e) => e.encounterId),
      blockedIds: blocked.map((e) => e.encounterId),
      selectedCount: ids.length,
      eligibleCount: eligible.length,
      predictedAssignmentClears: assignmentClearCount,
    },
  };
}

/**
 * Commit bulk mark-seen / mark-unseen for the exact approved snapshot.
 * Sequential; per-record re-authorization; no claimed atomicity.
 * Uses the same PATCH /patients/encounters/:id/seen API per record.
 */
async function commitBulkMarkSeen(pool, clinicalContext, {
  encounterIds = [],
  expectedFingerprint = null,
  authToken = null,
  seen = true,
} = {}) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  await assertCanMarkSeen({ authToken });

  const targetSeen = seen !== false;
  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  if (!ids.length) {
    throw new AuthorizationError(400, "No encounter IDs in approved bulk snapshot");
  }
  if (ids.length > BULK_SEEN_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk mark-${targetSeen ? "seen" : "unseen"} is limited to ${BULK_SEEN_MAX} encounters per confirmation.`,
    );
  }

  if (expectedFingerprint) {
    const recomputed = snapshotFingerprint(ids);
    if (recomputed !== String(expectedFingerprint)) {
      throw new AuthorizationError(
        409,
        "Bulk target snapshot changed. Please preview again.",
      );
    }
  }

  const results = {
    totalRequested: ids.length,
    updated: [],
    alreadySeen: [],
    alreadyInState: [],
    skipped: [],
    failed: [],
    targetSeen,
  };

  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      const patientCtx = patientContextForEncounter(clinicalContext, row);

      // Re-authorize via patient-scoped loader used by single mark-seen
      const before = await loadAuthorizedEncounter(
        pool,
        patientCtx,
        encounterId,
      );

      const dosYmd =
        normalizeDateToYMD(before.date_of_service) ||
        normalizeDateToYMD(row.date_of_service) ||
        null;
      const patientName =
        String(row.patient_name || "").trim() || "Unknown patient";
      const mrn = row.mrn == null ? null : String(row.mrn);

      const currentlySeen = isCurrentlySeen(before);
      if (currentlySeen === targetSeen) {
        const noop = {
          encounterId: String(before.id),
          patientId: String(before.patient_id),
          patientName,
          mrn,
          dateOfService: dosYmd,
          dateOfServiceDisplay: dosYmd
            ? formatDateForDisplay(dosYmd)
            : null,
          status: before.visit_status,
          reason: targetSeen ? "already_seen" : "already_unseen",
        };
        results.alreadyInState.push(noop);
        results.alreadySeen.push(noop);
        continue;
      }

      const outcome = await commitEncounterSeenChange(pool, patientCtx, {
        encounterId: String(before.id),
        seen: targetSeen,
        authToken,
      });

      results.updated.push({
        encounterId: String(outcome.encounterId || before.id),
        patientId: String(before.patient_id),
        patientName,
        mrn,
        dateOfService:
          normalizeDateToYMD(outcome.dateOfService) || dosYmd,
        dateOfServiceDisplay: formatDateForDisplay(
          normalizeDateToYMD(outcome.dateOfService) || dosYmd || "",
        ) || dosYmd,
        status: outcome.visitStatus,
        via: outcome.via,
      });
    } catch (err) {
      results.failed.push({
        encounterId: String(encounterId),
        reason: err.message || "commit_failed",
        status: err.status || 500,
      });
    }
  }

  const message = formatBulkMarkSeenResult(results);
  return {
    ok: results.failed.length === 0,
    via: "bulk_sequential",
    actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
    seen: targetSeen,
    ...results,
    message,
    refresh: results.updated.length
      ? {
          type: "rounding_list",
          reason: targetSeen ? "bulk_mark_seen" : "bulk_mark_unseen",
        }
      : null,
  };
}

function formatBulkResultRow(r, i, statusText) {
  const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
  const name = r.patientName || "Unknown patient";
  const mrn = r.mrn || "—";
  const status = statusText || r.status || "—";
  return [
    `${i + 1}. Patient: ${name} | MRN: ${mrn} | DOS: ${dos} | Status: ${status}`,
    `   Encounter ID: ${r.encounterId}`,
  ];
}

function formatBulkMarkSeenResult(results) {
  const targetSeen = results.targetSeen !== false;
  const already =
    results.alreadyInState || results.alreadySeen || [];
  const alreadyLabel = targetSeen ? "Already seen" : "Already unseen";
  const lines = [
    targetSeen ? "BULK MARK SEEN — RESULT" : "BULK MARK UNSEEN — RESULT",
    `Total requested: ${results.totalRequested}`,
    `Successfully updated: ${results.updated.length}`,
    `${alreadyLabel}: ${already.length}`,
    `Skipped / ineligible: ${results.skipped.length}`,
    `Failed: ${results.failed.length}`,
  ];

  if (results.updated.length) {
    lines.push("", "Updated:");
    results.updated.forEach((r, i) => {
      lines.push(
        ...formatBulkResultRow(r, i, r.status || "Completed"),
      );
    });
  }

  if (already.length) {
    lines.push("", `${alreadyLabel} (no-op):`);
    already.forEach((r, i) => {
      lines.push(
        ...formatBulkResultRow(
          r,
          i,
          r.status || (targetSeen ? "already seen" : "already unseen"),
        ),
      );
    });
  }

  if (results.failed.length) {
    lines.push("", "Failed (not silently skipped):");
    results.failed.forEach((r, i) => {
      lines.push(
        `${i + 1}. Encounter ID: ${r.encounterId} — ${r.reason}`,
      );
    });
  }

  return lines.join("\n");
}

module.exports = {
  METHOD_NAME,
  BULK_SEEN_MAX,
  detectBulkMarkSeenIntent,
  detectAmbiguousBulkSeenIntent,
  snapshotFingerprint,
  assertCanMarkSeen,
  permissionsAllowSeen,
  loadAuthorizedEncounterInPractice,
  patientContextForEncounter,
  resolveBulkSeenTargets,
  previewBulkMarkSeen,
  commitBulkMarkSeen,
  formatBulkMarkSeenResult,
};
