// =====================================================
// BULK ADD / REMOVE ENCOUNTER SIDELIST (Phase 2.2)
// =====================================================
// Practice worklist bulk Sidelist via sequential
// PATCH /patients/encounters/:encounterId/sidelist.
// Reuses Phase 2.1 collection validation + single-record
// encounterSidelistAction. Never trusts Gemini IDs.

const { createHash } = require("crypto");
const { AuthorizationError } = require("../authorizationService");
const { hasAuthorizedPracticeScope } = require("../clinicalContextService");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");
const {
  loadAuthorizedEncounterInPractice,
  patientContextForEncounter,
} = require("./bulkMarkSeenAction");
const {
  isCurrentlySidelisted,
  normalizeSidelistReason,
  extractSidelistReason,
  commitEncounterSidelistChange,
  DEFAULT_SIDELIST_REASON,
} = require("./encounterSidelistAction");
const { ACTION_TYPES } = require("./actionTypes");
const {
  getPracticeEncounterWorklist,
  detectPracticeWorklistIntent,
  SEEN_FILTER,
  SIDELIST_FILTER,
  NOTE_FILTER,
  validateWorklistCollection,
  MAX_LIMIT,
  clampLimit,
  clinicTodayYmd,
} = require("../practiceWorklistService");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../../utils/patientUtils");

const METHOD_NAME = "bulk_update_encounter_sidelist";
const REVIEW_METHOD_NAME = "bulk_review_encounter_sidelist";
const BULK_SIDELIST_MAX =
  Number(process.env.CHATBOT_BULK_SIDELIST_MAX) ||
  Number(process.env.CHATBOT_BULK_SEEN_MAX) ||
  Math.min(25, MAX_LIMIT);

/** Rounding List UI: can("rounding_list.add_remove_patient") */
const SIDELIST_PERM_MODULE = "rounding_list";
const SIDELIST_PERM_KEY = "add_remove_patient";
const SIDELIST_PERM_BYPASS_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "PROVIDER",
  "DOCTOR",
  "PHYSICIAN",
]);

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

function mentionsSidelist(lower) {
  return /\b(side\s*list|sidelist|sidelisted)\b/.test(lower);
}

function parseFirstN(lower) {
  const firstN =
    lower.match(/\b(?:first|top)\s+(\d{1,3})\b/) ||
    lower.match(
      /\b(?:first|top)\s+(one|two|three|four|five|six|seven|eight|nine|ten)\b/,
    );
  if (!firstN) return null;
  const raw = firstN[1];
  const n = WORD_COUNTS[raw] != null ? WORD_COUNTS[raw] : Number(raw);
  return clampLimit(n, BULK_SIDELIST_MAX);
}

function hasBulkSignal(lower) {
  return (
    /\b(all|every|these|those|selected|matching|worklist)\b/.test(lower) ||
    /\b(?:first|top)\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(
      lower,
    ) ||
    /\bencounters\b/.test(lower) ||
    /\btoday'?s?\b/.test(lower) ||
    /\bhow\s+many\b/.test(lower)
  );
}

/**
 * Read-only bulk Sidelist review (list / count). No writes.
 */
function detectBulkSidelistReviewIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || !mentionsSidelist(lower)) return null;
  if (!hasBulkSignal(lower) && !/\bcurrently\b/.test(lower)) return null;

  const isReview =
    /\b(show|list|display|which|what)\b/.test(lower) ||
    /\bhow\s+many\b/.test(lower) ||
    /\bcurrently\s+(in|on)\b/.test(lower) ||
    /\b(status|review)\b/.test(lower);

  if (!isReview) return null;
  // Exclude clear write verbs unless clearly a status ask
  if (
    /\b(add|remove|discard|drop|put|move)\b/.test(lower) &&
    !/\b(show|list|how\s+many|currently|status)\b/.test(lower)
  ) {
    return null;
  }

  const countOnly = /\bhow\s+many\b/.test(lower);
  const worklistHint = detectPracticeWorklistIntent(lower) || {};
  return {
    action: "bulk_sidelist_review",
    countOnly,
    worklistHint: {
      ...worklistHint,
      sidelist: SIDELIST_FILTER.ONLY,
      dos:
        worklistHint.dos ||
        (/\btoday\b/.test(lower) ? clinicTodayYmd() : null),
      countOnly,
      limit: countOnly ? 1 : clampLimit(worklistHint.limit || 10),
    },
  };
}

/**
 * Bulk add/remove Sidelist write intent.
 * Individual Scenario 13 phrases without bulk signal return null.
 */
function detectBulkSidelistWriteIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || !mentionsSidelist(lower)) return null;
  if (detectBulkSidelistReviewIntent(prompt)) return null;
  if (!hasBulkSignal(lower)) return null;

  let is_sidelist = null;
  let action = null;

  if (
    /\b(remove|discard|drop)\b.{0,60}\b(side\s*list|sidelist)\b/.test(lower) ||
    /\btake\b.{0,40}\b(off|from)\b.{0,30}\b(side\s*list|sidelist)\b/.test(
      lower,
    ) ||
    /\b(off|from)\s+(my\s+)?(side\s*list|sidelist)\b/.test(lower)
  ) {
    is_sidelist = false;
    action = "bulk_remove_sidelist";
  } else if (
    /\b(add|move|put)\b.{0,60}\b(side\s*list|sidelist)\b/.test(lower) ||
    /\b(add|move|put)\b.{0,30}\b(to\s+)?(my\s+)?(side\s*list|sidelist)\b/.test(
      lower,
    )
  ) {
    is_sidelist = true;
    action = "bulk_add_sidelist";
  } else {
    return null;
  }

  const limit = parseFirstN(lower);
  const allMatching =
    /\b(all|every|entire|whole)\b/.test(lower) ||
    /\ball\s+eligible\b/.test(lower) ||
    /\bthis\s+worklist\b/.test(lower);

  const worklistHint = detectPracticeWorklistIntent(lower) || {};
  // Default filters for common phrases — add targets not-yet-sidelisted;
  // remove targets currently on Sidelist (override worklist noun defaults).
  if (is_sidelist === true) {
    if (/\bunseen\b/.test(lower)) worklistHint.seen = SEEN_FILTER.UNSEEN;
    if (/\bpending\b/.test(lower)) worklistHint.noteFilter = NOTE_FILTER.PENDING;
    worklistHint.sidelist = SIDELIST_FILTER.EXCLUDE;
  } else {
    worklistHint.sidelist = SIDELIST_FILTER.ONLY;
    if (/\bcompleted\b|\bseen\b/.test(lower) && !/\bunseen\b/.test(lower)) {
      worklistHint.seen = SEEN_FILTER.SEEN;
    }
  }
  if (/\btoday\b/.test(lower) && !worklistHint.dos) {
    worklistHint.dos = clinicTodayYmd();
  }

  return {
    action,
    is_sidelist,
    sidelist_reason: is_sidelist
      ? extractSidelistReason(prompt)
      : null,
    allMatching,
    limit,
    worklistHint,
  };
}

function detectBulkSidelistIntent(prompt) {
  return (
    detectBulkSidelistWriteIntent(prompt) ||
    detectBulkSidelistReviewIntent(prompt)
  );
}

function snapshotFingerprint(encounterIds, extra = "") {
  const sorted = [...(encounterIds || [])].map(String).sort();
  return createHash("sha256")
    .update(`${sorted.join("|")}|${extra}`)
    .digest("hex")
    .slice(0, 24);
}

function permissionsAllowSidelist(permissions) {
  const mod = permissions?.[SIDELIST_PERM_MODULE];
  const value = mod?.[SIDELIST_PERM_KEY];
  return value === true || value === "t" || value === 1 || value === "1";
}

function hasSidelistRoleBypass(user) {
  const roles = new Set(
    [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])]
      .map((r) => String(r || "").toUpperCase().replace(/\s+/g, "_"))
      .filter(Boolean),
  );
  for (const r of roles) {
    if (SIDELIST_PERM_BYPASS_ROLES.has(r)) return true;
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
 * Enforce rounding_list.add_remove_patient (Rounding List Add/Remove Patient).
 * Not provider_assignment. Tests: CHATBOT_TEST_SIDELIST_PERM=deny.
 */
async function assertCanBulkSidelist({ authToken } = {}) {
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_SIDELIST_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You don't have permission to add/remove patients on the Rounding List (Sidelist)",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_SIDELIST_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You don't have permission to add/remove patients on the Rounding List (Sidelist)",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (hasSidelistRoleBypass(user)) {
    return { ok: true, via: "role_bypass", userId: String(user.id) };
  }

  const { invokeBackendRequest } = require("../backendApiClient");
  const api = await invokeBackendRequest({
    authToken,
    method: "GET",
    path: "/api/user/my-permissions",
  });
  const permissions = api?.data?.data || api?.data || {};
  if (!permissionsAllowSidelist(permissions)) {
    throw new AuthorizationError(
      403,
      "You don't have permission to add/remove patients on the Rounding List (Sidelist). Requires rounding_list.add_remove_patient.",
    );
  }
  return { ok: true, via: "my_permissions", userId: String(user.id) };
}

async function resolveBulkSidelistTargets({
  pool,
  clinicalContext,
  prompt,
  collectionRef = null,
  sessionEpoch = null,
  intent = null,
} = {}) {
  const detected = intent || detectBulkSidelistWriteIntent(prompt);
  if (!detected || detected.action === "bulk_sidelist_review") {
    return { ok: false, reason: "not_bulk_write", message: null };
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

  const filters = {
    ...(collection?.filter || detected.worklistHint || {}),
    ...(detected.worklistHint || {}),
    countOnly: false,
  };

  if (detected.limit) {
    filters.limit = detected.limit;
    filters.offset = 0;
  } else if (detected.allMatching) {
    filters.limit = BULK_SIDELIST_MAX;
    filters.offset = 0;
  } else if (collection?.encounterIds?.length) {
    return {
      ok: true,
      source: "collection",
      collection,
      encounterIds: collection.encounterIds.slice(0, BULK_SIDELIST_MAX),
      totalMatching: collection.total,
      capped: collection.encounterIds.length > BULK_SIDELIST_MAX,
      needsRefresh: false,
      is_sidelist: detected.is_sidelist,
      sidelist_reason: detected.sidelist_reason,
    };
  }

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
      is_sidelist: detected.is_sidelist,
      sidelist_reason: detected.sidelist_reason,
    };
  }

  if (
    worklist.total > BULK_SIDELIST_MAX &&
    detected.allMatching &&
    !detected.limit
  ) {
    return {
      ok: false,
      reason: "batch_limit",
      totalMatching: worklist.total,
      limit: BULK_SIDELIST_MAX,
      collection: worklist.collectionRef,
      message: [
        `Found ${worklist.total} matching encounters, which exceeds the safe bulk limit of ${BULK_SIDELIST_MAX}.`,
        "Please narrow the filters (date, unseen, pending notes, my encounters) or ask for the first N encounters.",
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const ids = (worklist.rows || [])
    .map((r) => r.encounterId)
    .filter(Boolean)
    .slice(0, detected.limit || BULK_SIDELIST_MAX);

  return {
    ok: true,
    source:
      validated.ok && !detected.allMatching ? "collection" : "worklist_refresh",
    collection: worklist.collectionRef,
    encounterIds: ids,
    totalMatching: worklist.total,
    capped: worklist.total > ids.length,
    needsRefresh: !validated.ok,
    rows: worklist.rows,
    is_sidelist: detected.is_sidelist,
    sidelist_reason: detected.sidelist_reason,
  };
}

/**
 * Read-only review: list or count sidelisted encounters via practice worklist.
 */
async function reviewBulkSidelist(pool, clinicalContext, {
  prompt,
  intent = null,
} = {}) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }
  const detected = intent || detectBulkSidelistReviewIntent(prompt);
  if (!detected) {
    return { ok: false, message: null };
  }
  const worklist = await getPracticeEncounterWorklist(
    pool,
    clinicalContext,
    detected.worklistHint || {
      sidelist: SIDELIST_FILTER.ONLY,
      countOnly: detected.countOnly,
    },
  );
  return {
    ok: true,
    review: true,
    collectionRef: worklist.collectionRef || null,
    message: worklist.message,
    total: worklist.total,
  };
}

async function previewBulkSidelist(pool, clinicalContext, {
  encounterIds = [],
  is_sidelist = true,
  sidelist_reason = null,
  collectionId = null,
  collectionFingerprint = null,
  authToken = null,
} = {}) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  await assertCanBulkSidelist({ authToken });

  const target = Boolean(is_sidelist);
  const reason = normalizeSidelistReason(target, sidelist_reason);
  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  const verb = target ? "ADD TO SIDELIST" : "REMOVE FROM SIDELIST";

  if (!ids.length) {
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
      previewText: [
        `No encounters are available to ${target ? "add to" : "remove from"} the Sidelist.`,
        "Retrieve a worklist first, then ask again.",
        "No chart update was performed.",
      ].join("\n"),
      eligible: [],
      alreadyInState: [],
      blocked: [],
    };
  }

  if (ids.length > BULK_SIDELIST_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk Sidelist is limited to ${BULK_SIDELIST_MAX} encounters per confirmation.`,
    );
  }

  const eligible = [];
  const alreadyInState = [];
  const blocked = [];

  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      const patientCtx = patientContextForEncounter(clinicalContext, row);
      const authorized = await loadAuthorizedEncounter(
        pool,
        patientCtx,
        encounterId,
      );

      const dosYmd = normalizeDateToYMD(authorized.date_of_service) || null;
      const item = {
        encounterId: String(authorized.id),
        patientId: String(authorized.patient_id),
        patientName:
          String(row.patient_name || "").trim() || "Unknown patient",
        mrn: row.mrn == null ? null : String(row.mrn),
        dateOfService: dosYmd,
        dateOfServiceDisplay: dosYmd
          ? formatDateForDisplay(dosYmd)
          : null,
        currentIsSidelist: isCurrentlySidelisted(authorized),
        currentReason: authorized.sidelist_reason || null,
        locationName: authorized.location_name || row.location_name || null,
      };

      if (item.currentIsSidelist === target) {
        alreadyInState.push({
          ...item,
          reason: target ? "already_sidelisted" : "already_removed",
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

  if (!eligible.length) {
    const lines = [
      `BULK ${verb} — PREVIEW`,
      `Selected: ${ids.length}`,
      `Eligible: 0`,
      `Already in requested state: ${alreadyInState.length}`,
      `Blocked: ${blocked.length}`,
    ];
    const formatRow = (r, i) => {
      const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
      return [
        `${i + 1}. Patient: ${r.patientName} | MRN: ${r.mrn || "—"} | DOS: ${dos} | Status: ${r.currentIsSidelist ? "on Sidelist" : "off Sidelist"}`,
        `   Encounter ID: ${r.encounterId}`,
      ];
    };
    if (alreadyInState.length) {
      lines.push("", "Already in requested state (no change):");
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
    lines.push(
      "",
      "No eligible encounters to update. No chart update was performed.",
    );
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
      previewText: lines.join("\n"),
      eligible,
      alreadyInState,
      blocked,
    };
  }

  const formatEligibleRow = (r, i) => {
    const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
    return [
      `${i + 1}. Patient: ${r.patientName} | MRN: ${r.mrn || "—"} | DOS: ${dos} | Status: ${r.currentIsSidelist ? "on Sidelist" : "off Sidelist"}`,
      `   Encounter ID: ${r.encounterId}`,
    ];
  };

  const lines = [
    `BULK ${verb} — PREVIEW`,
    `Selected encounters: ${ids.length}`,
    `Eligible: ${eligible.length}`,
    `Already in requested state: ${alreadyInState.length}`,
    `Blocked / ineligible: ${blocked.length}`,
    `Requested change: ${target ? "on Sidelist" : "off Sidelist"}`,
    target ? `Sidelist reason: ${reason}` : "Reason will be cleared.",
    "",
    "Eligible encounters:",
  ];

  eligible.forEach((r, i) => {
    lines.push(...formatEligibleRow(r, i));
  });

  if (alreadyInState.length) {
    lines.push("", "Excluded — already in requested state:");
    alreadyInState.slice(0, 8).forEach((r, i) => {
      lines.push(...formatEligibleRow(r, i));
    });
  }

  if (blocked.length) {
    lines.push("", "Excluded — blocked:");
    blocked.forEach((r, i) => {
      lines.push(`${i + 1}. Encounter ID: ${r.encounterId} — ${r.reason}`);
    });
  }

  lines.push(
    "",
    'Reply "confirm" to apply this exact bulk change, or "cancel" to abort.',
    "Confirmation cannot change the target encounter list.",
    "No chart update has been performed yet.",
  );

  const fingerprint = snapshotFingerprint(
    eligible.map((e) => e.encounterId),
    target ? `add:${reason}` : "remove",
  );

  return {
    ok: true,
    noop: false,
    actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
    encounterId: eligible[0]?.encounterId || null,
    previewText: lines.join("\n"),
    eligible,
    alreadyInState,
    blocked,
    payload: {
      methodName: METHOD_NAME,
      is_sidelist: target,
      sidelist_reason: reason,
      collectionId: collectionId || null,
      collectionFingerprint: collectionFingerprint || fingerprint,
      snapshotFingerprint: fingerprint,
      encounterIds: eligible.map((e) => e.encounterId),
      alreadyInStateIds: alreadyInState.map((e) => e.encounterId),
      blockedIds: blocked.map((e) => e.encounterId),
      selectedCount: ids.length,
      eligibleCount: eligible.length,
    },
  };
}

async function commitBulkSidelist(pool, clinicalContext, {
  encounterIds = [],
  is_sidelist = true,
  sidelist_reason = null,
  expectedFingerprint = null,
  authToken = null,
} = {}) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  await assertCanBulkSidelist({ authToken });

  const target = Boolean(is_sidelist);
  const reason = normalizeSidelistReason(target, sidelist_reason);
  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];

  if (!ids.length) {
    throw new AuthorizationError(
      400,
      "No encounter IDs in approved bulk Sidelist snapshot",
    );
  }
  if (ids.length > BULK_SIDELIST_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk Sidelist is limited to ${BULK_SIDELIST_MAX} encounters per confirmation.`,
    );
  }

  if (expectedFingerprint) {
    const recomputed = snapshotFingerprint(
      ids,
      target ? `add:${reason}` : "remove",
    );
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
    alreadyInState: [],
    skipped: [],
    failed: [],
  };

  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      const patientCtx = patientContextForEncounter(clinicalContext, row);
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

      if (isCurrentlySidelisted(before) === target) {
        results.alreadyInState.push({
          encounterId: String(before.id),
          patientId: String(before.patient_id),
          patientName,
          mrn,
          dateOfService: dosYmd,
          dateOfServiceDisplay: dosYmd
            ? formatDateForDisplay(dosYmd)
            : null,
          is_sidelist: isCurrentlySidelisted(before),
          reason: target ? "already_sidelisted" : "already_removed",
        });
        continue;
      }

      const outcome = await commitEncounterSidelistChange(pool, patientCtx, {
        encounterId: String(before.id),
        is_sidelist: target,
        sidelist_reason: reason,
        authToken,
      });

      const outDos =
        normalizeDateToYMD(outcome.dateOfService) || dosYmd;
      results.updated.push({
        encounterId: String(outcome.encounterId || before.id),
        patientId: String(before.patient_id),
        patientName,
        mrn,
        dateOfService: outDos,
        dateOfServiceDisplay: outDos
          ? formatDateForDisplay(outDos)
          : null,
        is_sidelist: outcome.is_sidelist,
        sidelist_reason: outcome.sidelist_reason,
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

  const message = formatBulkSidelistResult(results, target);
  return {
    ok: results.failed.length === 0,
    via: "bulk_sequential",
    actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
    is_sidelist: target,
    sidelist_reason: reason,
    ...results,
    message,
    refresh: results.updated.length
      ? {
          type: "rounding_list",
          reason: target ? "bulk_sidelist_add" : "bulk_sidelist_remove",
        }
      : null,
  };
}

function formatBulkSidelistResultRow(r, i, statusText) {
  const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
  const name = r.patientName || "Unknown patient";
  const mrn = r.mrn || "—";
  const status = statusText || "—";
  return [
    `${i + 1}. Patient: ${name} | MRN: ${mrn} | DOS: ${dos} | Status: ${status}`,
    `   Encounter ID: ${r.encounterId}`,
  ];
}

function formatBulkSidelistResult(results, target) {
  const verb = target ? "ADD TO SIDELIST" : "REMOVE FROM SIDELIST";
  const lines = [
    `BULK ${verb} — RESULT`,
    `Total requested: ${results.totalRequested}`,
    `Successfully ${target ? "added" : "removed"}: ${results.updated.length}`,
    `Already in requested state: ${results.alreadyInState.length}`,
    `Skipped / ineligible: ${results.skipped.length}`,
    `Failed: ${results.failed.length}`,
  ];

  if (results.updated.length) {
    lines.push("", target ? "Added:" : "Removed:");
    results.updated.forEach((r, i) => {
      const arrow = target
        ? `on Sidelist${r.sidelist_reason ? ` (${r.sidelist_reason})` : ""}`
        : "off Sidelist";
      lines.push(...formatBulkSidelistResultRow(r, i, arrow));
    });
  }

  if (results.alreadyInState.length) {
    lines.push("", "Already in requested state (no-op):");
    results.alreadyInState.forEach((r, i) => {
      lines.push(...formatBulkSidelistResultRow(r, i, r.reason));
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
  REVIEW_METHOD_NAME,
  BULK_SIDELIST_MAX,
  DEFAULT_SIDELIST_REASON,
  SIDELIST_PERM_MODULE,
  SIDELIST_PERM_KEY,
  detectBulkSidelistIntent,
  detectBulkSidelistWriteIntent,
  detectBulkSidelistReviewIntent,
  snapshotFingerprint,
  assertCanBulkSidelist,
  permissionsAllowSidelist,
  resolveBulkSidelistTargets,
  reviewBulkSidelist,
  previewBulkSidelist,
  commitBulkSidelist,
  formatBulkSidelistResult,
};
