// =====================================================
// ADD / REMOVE ENCOUNTER SIDELIST
// =====================================================
// Practice/patient-scoped update via main-backend
// PATCH /patients/encounters/:encounterId/sidelist.
// Chatbot always re-authorizes; never trusts LLM-only IDs.

const { AuthorizationError } = require("../authorizationService");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");

const DEFAULT_SIDELIST_REASON = "Sidelisted";
const UPDATE_METHOD_NAME = "update_encounter_sidelist_status";
const STATUS_METHOD_NAME = "get_encounter_sidelist_status";

function unwrapExecutingRows(execResult) {
  if (!execResult) return [];
  if (Array.isArray(execResult[0])) return execResult[0];
  if (execResult[0] && Array.isArray(execResult[0].rows)) {
    return execResult[0].rows;
  }
  if (Array.isArray(execResult.rows)) return execResult.rows;
  return [];
}

function isCurrentlySidelisted(row) {
  return Boolean(row?.is_sidelist);
}

function normalizeSidelistReason(isSidelist, reason) {
  if (!isSidelist) return null;
  const trimmed = String(reason == null ? "" : reason).trim();
  return trimmed || DEFAULT_SIDELIST_REASON;
}

/**
 * Extract optional clinician reason ("… because follow-up is required").
 */
function extractSidelistReason(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return null;
  const because = text.match(/\bbecause\s+(.+?)[.!?]*$/i);
  if (because?.[1]) return because[1].trim().slice(0, 240);
  const labeled = text.match(/\breason\s*[:\-]\s*(.+?)[.!?]*$/i);
  if (labeled?.[1]) return labeled[1].trim().slice(0, 240);
  return null;
}

function mentionsSidelist(lower) {
  return /\b(side\s*list|sidelist|sidelisted)\b/.test(lower);
}

/**
 * Read-only status intent ("is this in my Sidelist?").
 */
function detectSidelistStatusIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || !mentionsSidelist(lower)) return null;

  const isStatus =
    /^(is|was|has|have|are|were|check|show|what|tell)\b/.test(lower) ||
    /\b(status|already|currently)\b/.test(lower) ||
    /\b(is|was|check|show)\b.{0,48}\b(side\s*list|sidelist|sidelisted)\b/.test(
      lower,
    ) ||
    /\b(side\s*list|sidelist)\s+status\b/.test(lower);

  if (!isStatus) return null;
  // Exclude clear write verbs that are not status checks
  if (
    /\b(add|remove|move|put|take|discard|drop)\b/.test(lower) &&
    !/\b(status|already|currently|is|was|check|show)\b/.test(lower)
  ) {
    return null;
  }
  return { action: "status" };
}

/**
 * Write intent: add → is_sidelist true; remove → false.
 * Status questions return null (handled by status method).
 */
function detectSidelistWriteIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || !mentionsSidelist(lower)) return null;
  if (detectSidelistStatusIntent(prompt)) return null;

  // Remove / take off
  if (
    /\b(remove|discard|drop)\b.{0,48}\b(side\s*list|sidelist)\b/.test(lower) ||
    /\btake\b.{0,40}\b(off|from)\b.{0,24}\b(side\s*list|sidelist)\b/.test(
      lower,
    ) ||
    /\b(off|from)\s+(my\s+)?(side\s*list|sidelist)\b/.test(lower)
  ) {
    return { is_sidelist: false, action: "remove" };
  }

  // Add / move / sidelist this
  if (
    /\b(add|move|put)\b.{0,48}\b(side\s*list|sidelist)\b/.test(lower) ||
    /\bsidelist\s+(this|it|that|the\s+encounter|the\s+patient|him|her)\b/.test(
      lower,
    ) ||
    /\b(add|move|put)\b.{0,24}\b(to\s+)?(my\s+)?(side\s*list|sidelist)\b/.test(
      lower,
    )
  ) {
    return {
      is_sidelist: true,
      action: "add",
      sidelist_reason: extractSidelistReason(prompt),
    };
  }

  return null;
}

/**
 * Read current Sidelist status (no write).
 */
async function getEncounterSidelistStatus(pool, clinicalContext, encounterId) {
  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const onList = isCurrentlySidelisted(row);
  const reason = row.sidelist_reason || null;
  const previewText = [
    onList
      ? `Yes — encounter ${row.date_of_service || row.id} is currently on the Sidelist.`
      : `No — encounter ${row.date_of_service || row.id} is not on the Sidelist.`,
    `Date of service: ${row.date_of_service || "—"}`,
    `Encounter ID: ${row.id}`,
    `Sidelist: ${onList ? "yes" : "no"}`,
    onList && reason ? `Reason: ${reason}` : null,
    "No chart update was performed.",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    ok: true,
    via: "local_read",
    encounterId: String(row.id),
    dateOfService: row.date_of_service,
    is_sidelist: onList,
    sidelist_reason: reason,
    message: previewText,
  };
}

/**
 * Preview add/remove (no write). Idempotent no-ops when already in target state.
 */
async function previewEncounterSidelistChange(
  pool,
  clinicalContext,
  { encounterId, is_sidelist, sidelist_reason } = {},
) {
  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const currently = isCurrentlySidelisted(row);
  const target = Boolean(is_sidelist);
  const reason = normalizeSidelistReason(target, sidelist_reason);

  if (currently === target) {
    return {
      ok: true,
      noop: true,
      encounterId: String(row.id),
      dateOfService: row.date_of_service,
      currentIsSidelist: currently,
      targetIsSidelist: target,
      sidelist_reason: row.sidelist_reason || null,
      previewText: target
        ? `Encounter ${row.date_of_service || row.id} is already on the Sidelist` +
          (row.sidelist_reason ? ` (reason: ${row.sidelist_reason})` : "") +
          ". No change needed."
        : `Encounter ${row.date_of_service || row.id} is already not on the Sidelist. No change needed.`,
    };
  }

  const previewText = [
    target
      ? "I can ADD this encounter to the Sidelist."
      : "I can REMOVE this encounter from the Sidelist.",
    `Date of service: ${row.date_of_service || "—"}`,
    `Encounter ID: ${row.id}`,
    `Location: ${row.location_name || "—"}`,
    `Current Sidelist: ${currently ? "yes" : "no"}`,
    `Requested: ${target ? "on Sidelist" : "off Sidelist"}`,
    target ? `Reason: ${reason}` : "Reason will be cleared.",
    "",
    'Reply "confirm" to apply this change, or "cancel" to abort.',
    "No chart update has been performed yet.",
  ].join("\n");

  return {
    ok: true,
    noop: false,
    encounterId: String(row.id),
    dateOfService: row.date_of_service,
    currentIsSidelist: currently,
    targetIsSidelist: target,
    sidelist_reason: reason,
    previewText,
    payload: {
      encounterId: String(row.id),
      is_sidelist: target,
      sidelist_reason: reason,
      previousIsSidelist: currently,
      previousReason: row.sidelist_reason || null,
    },
  };
}

async function commitEncounterSidelistChangeLocal(
  pool,
  clinicalContext,
  { encounterId, is_sidelist, sidelist_reason } = {},
) {
  await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const target = Boolean(is_sidelist);
  const reason = normalizeSidelistReason(target, sidelist_reason);

  const execResult = await pool.execute(
    `
      UPDATE public.encounters
      SET
        is_sidelist = ?,
        sidelist_reason = ?
      WHERE id = ?
        AND patient_id = ?
      RETURNING
        id,
        is_sidelist,
        sidelist_reason,
        date_of_service
    `,
    [target, reason, encounterId, clinicalContext.patientId],
  );

  const result = unwrapExecutingRows(execResult)[0];
  if (!result) {
    throw new AuthorizationError(404, "Encounter not found");
  }

  // Practice re-check after write
  await loadAuthorizedEncounter(pool, clinicalContext, encounterId);

  return {
    ok: true,
    via: "local_sql",
    encounterId: String(result.id),
    dateOfService: result.date_of_service,
    is_sidelist: Boolean(result.is_sidelist),
    sidelist_reason: result.sidelist_reason || null,
    message: target
      ? `Encounter ${result.date_of_service || result.id} added to the Sidelist` +
        (reason ? ` (reason: ${reason})` : "") +
        "."
      : `Encounter ${result.date_of_service || result.id} removed from the Sidelist.`,
  };
}

/**
 * Commit after confirmation. Default: PATCH main-backend sidelist endpoint.
 */
async function commitEncounterSidelistChange(
  pool,
  clinicalContext,
  {
    encounterId,
    is_sidelist,
    sidelist_reason,
    authToken = null,
  } = {},
) {
  const before = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );
  const target = Boolean(is_sidelist);
  const reason = normalizeSidelistReason(target, sidelist_reason);

  const {
    writesViaBackend,
    invokeRegisteredBackendMethod,
  } = require("../backendApiClient");

  if (writesViaBackend()) {
    const api = await invokeRegisteredBackendMethod(
      {
        method: "PATCH",
        path: "/patients/encounters/:encounterId/sidelist",
        body: { is_sidelist: "boolean", sidelist_reason: "string?" },
      },
      {
        encounterId,
        is_sidelist: target,
        sidelist_reason: reason,
      },
      authToken,
    );

    const after = await loadAuthorizedEncounter(
      pool,
      clinicalContext,
      encounterId,
    );
    const detailed = target
      ? `Encounter ${after.date_of_service || after.id} added to the Sidelist` +
        (after.sidelist_reason ? ` (reason: ${after.sidelist_reason})` : "") +
        "."
      : `Encounter ${after.date_of_service || after.id} removed from the Sidelist.`;
    const backendMsg = String(api.message || "").trim();
    const message =
      !backendMsg || /sidelist updated successfully/i.test(backendMsg)
        ? detailed
        : backendMsg;

    return {
      ok: true,
      via: "backend_api",
      encounterId: String(after.id),
      dateOfService: after.date_of_service || before.date_of_service,
      is_sidelist: Boolean(after.is_sidelist),
      sidelist_reason: after.sidelist_reason || null,
      backend: api.data || null,
      message,
    };
  }

  return commitEncounterSidelistChangeLocal(pool, clinicalContext, {
    encounterId,
    is_sidelist: target,
    sidelist_reason: reason,
  });
}

module.exports = {
  DEFAULT_SIDELIST_REASON,
  UPDATE_METHOD_NAME,
  STATUS_METHOD_NAME,
  isCurrentlySidelisted,
  normalizeSidelistReason,
  extractSidelistReason,
  detectSidelistStatusIntent,
  detectSidelistWriteIntent,
  getEncounterSidelistStatus,
  previewEncounterSidelistChange,
  commitEncounterSidelistChange,
  commitEncounterSidelistChangeLocal,
};
