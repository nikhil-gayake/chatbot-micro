// =====================================================
// BULK PHYSICIAN ASSIGNMENT (Phase 2.3)
// =====================================================
// Practice worklist bulk assign of ONE physician to many
// encounters via sequential
// PATCH /patients/encounters/:encounterId/assign-provider.
// Reuses Phase 2 collection validation + single-record
// encounterProviderAssignmentAction. Never trusts Gemini IDs.

const { createHash } = require("crypto");
const { AuthorizationError } = require("../authorizationService");
const { hasAuthorizedPracticeScope } = require("../clinicalContextService");
const { loadAuthorizedEncounter } = require("./encounterSeenAction");
const {
  loadAuthorizedEncounterInPractice,
  patientContextForEncounter,
} = require("./bulkMarkSeenAction");
const {
  assertCanAssignProvider,
  fetchEligiblePhysicians,
  matchPhysicianAgainstList,
  extractPhysicianNameHint,
  formatProviderDisplayName,
  detectAssignProviderIntent,
} = require("./encounterProviderAssignmentAction");
const { ACTION_TYPES } = require("./actionTypes");
const {
  getPracticeEncounterWorklist,
  detectPracticeWorklistIntent,
  validateWorklistCollection,
  MAX_LIMIT,
  clampLimit,
  clinicTodayYmd,
  parseWorklistDateExpression,
  ASSIGNMENT_FILTER,
  SIDELIST_FILTER,
  SEEN_FILTER,
  WORKLIST_KIND,
} = require("../practiceWorklistService");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../../utils/patientUtils");

const METHOD_NAME = "bulk_assign_encounter_provider";
const REVIEW_METHOD_NAME = "bulk_review_assignable_encounters";
const BULK_ASSIGN_MAX =
  Number(process.env.CHATBOT_BULK_ASSIGN_MAX) ||
  Number(process.env.CHATBOT_BULK_SEEN_MAX) ||
  Math.min(25, MAX_LIMIT);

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

function isSelfAssigneeToken(name) {
  return /^(me|myself|i)$/i.test(String(name || "").trim());
}

/**
 * "assign to me" / "assign all to me" / "assign these to me"
 * — self assignee from authenticated actor, never a physician named "me".
 * Does not match source phrasing "assigned to me … to Dr. X".
 */
function isSelfAssignPhrase(lower) {
  const text = String(lower || "").toLowerCase();
  // Named destination at the end wins over embedded "assigned to me".
  const endDest = text.match(
    /\bto\s+(?:dr\.?\s*)?([a-z][a-z.'\-]+(?:\s+[a-z][a-z.'\-]+)?)\s*[.!]?\s*$/i,
  );
  if (endDest && !isSelfAssigneeToken(endDest[1])) {
    return false;
  }
  return (
    /\bassign\b.{0,48}\bto\s+(me|myself)\b/.test(text) ||
    /^\s*assign\s+(all\s+|these\s+|those\s+|them\s+)?to\s+(me|myself)\b/.test(
      text,
    )
  );
}

/**
 * Source ownership: encounters currently assigned to the authenticated actor.
 * Distinct from destination "assign … to me".
 */
function isSourceMinePhrase(lower) {
  const text = String(lower || "").toLowerCase();
  if (!text) return false;
  // Destination self-assign is not a source-ownership filter.
  if (isSelfAssignPhrase(text)) return false;
  return (
    /\bof\s+mine\b/.test(text) ||
    /\bmy\s+(?:encounters?|patients?|visits?)\b/.test(text) ||
    /\b(?:encounters?|patients?|visits?)\s+(?:of\s+mine|assigned\s+to\s+me)\b/.test(
      text,
    ) ||
    /\bassigned\s+to\s+me\b/.test(text) ||
    /\bunder\s+my\s+name\b/.test(text) ||
    (/\b(?:all|every)\s+(?:patient|patients)\s+of\s+mine\b/.test(text) ||
      /\b(?:all|every)\s+patient\s+of\s+mine\b/.test(text))
  );
}

/**
 * Follow-ups that refer to the last retrieved worklist page/collection.
 */
function isPriorListReferent(lower) {
  const text = String(lower || "").toLowerCase();
  if (
    /\b(these|those|them)\b/.test(text) ||
    /\b(this|the|that|above|previous)\s+(list|worklist|page)\b/.test(text)
  ) {
    return true;
  }
  // Short self-assign after a list: "assign to me", "assign all to me"
  return /^\s*assign\s+(all\s+|these\s+|those\s+|them\s+)?to\s+(me|myself)\s*[.!]?\s*$/i.test(
    text,
  );
}

function hasBulkSignal(lower) {
  return (
    /\b(all|every|these|those|them|selected|matching|worklist)\b/.test(lower) ||
    /\b(?:first|top)\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(
      lower,
    ) ||
    /\bencounters\b/.test(lower) ||
    /\btoday'?s?\b/.test(lower) ||
    /\bunassigned\b/.test(lower) ||
    // Context-aware self-assign follow-up (targets come from lastWorklistCollection)
    isSelfAssignPhrase(lower)
  );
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
  return clampLimit(n, BULK_ASSIGN_MAX);
}

function mentionsResidentAssign(lower) {
  return (
    /\b(resident|app\s*provider)\b/.test(lower) &&
    /\b(assign|reassign)\b/.test(lower) &&
    !/\b(physician|doctor|dr\.?|provider)\b/.test(lower)
  );
}

function mentionsUnassign(lower) {
  return (
    /\b(unassign|remove\s+(the\s+)?(physician|provider|doctor)|discard\s+assign)\b/.test(
      lower,
    ) || /\bassign\b.{0,20}\b(none|nobody|no\s+one)\b/.test(lower)
  );
}

/**
 * Extract physician name from bulk assign phrasing.
 * "Assign Dr. Smith to all today's unassigned encounters"
 */
function extractBulkPhysicianName(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return null;

  // "assign … to me/myself" — assignee is the authenticated user, not a name.
  if (isSelfAssignPhrase(text.toLowerCase())) {
    return null;
  }

  const patterns = [
    // "assign all encounters of mine to Alex Perry"
    /\bassign\s+(?:all|every)\b[\s\S]{0,100}?\bto\s+(?:dr\.?\s*)?([a-z][a-z.'\-]+(?:\s+[a-z][a-z.'\-]+)?)\s*$/i,
    /\bassign\s+(?:dr\.?\s*)?(.+?)\s+to\s+(?:all|every|the\s+first|the\s+top|today|selected|these|those|them|my|unassigned|eligible|encounters)\b/i,
    /\bassign\s+(?:dr\.?\s*)?(.+?)\s+to\s+(?:all|every)\b/i,
    /\b(?:can be )?assigned to\s+(?:dr\.?\s*)?(.+?)(?:\?|\.|$)/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) {
      const cleaned = m[1]
        .replace(/\b(dr\.?|doctor)\b/gi, "")
        .replace(
          /\b(all|every|today'?s?|unassigned|eligible|selected|these|those|them|encounters?|patients?|visits?|of|mine|my)\b/gi,
          "",
        )
        .replace(/[.!?]+$/g, "")
        .trim();
      if (
        cleaned &&
        cleaned.length >= 2 &&
        !isSelfAssigneeToken(cleaned) &&
        !/^(of\s+)?mine$/i.test(cleaned)
      ) {
        return cleaned;
      }
    }
  }
  const hinted = extractPhysicianNameHint(prompt);
  if (hinted && isSelfAssigneeToken(hinted)) return null;
  return hinted;
}

/**
 * Read-only: show unassigned / assignable worklist.
 */
function detectBulkAssignReviewIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (mentionsUnassign(lower) || mentionsResidentAssign(lower)) return null;

  // Pasted clinical docs + "Generate IMC consult note" often include
  // "unassigned" / "show list" chrome — never steal note-generation turns.
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("./stickyNoteSaveAction");
    if (detectSaveStickyNoteIntent(prompt)?.matched) return null;
  } catch {
    // continue if sticky detector unavailable
  }
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
    } = require("./clinicalNoteDraftAction");
    if (detectSaveClinicalNoteDraftIntent(prompt)) return null;
  } catch {
    // continue if draft detector unavailable
  }

  const isReview =
    /\b(show|list|display|which|what)\b/.test(lower) ||
    /\bhow\s+many\b/.test(lower) ||
    /\bcan be assigned\b/.test(lower);

  if (!isReview) return null;

  const aboutUnassigned =
    /\bunassigned\b/.test(lower) ||
    /\bno assigned physician\b/.test(lower) ||
    /\bcan be assigned\b/.test(lower) ||
    (/\b(assign|eligible)\b/.test(lower) && /\bencounters?\b/.test(lower));

  if (!aboutUnassigned && !/\bphysician\b/.test(lower)) return null;
  // Exclude clear write "assign X to all..."
  if (
    /\bassign\b.{0,40}\bto\b.{0,20}\b(all|every|first|today)/.test(lower) &&
    !/\b(show|list|which|what|how\s+many|can be)\b/.test(lower)
  ) {
    return null;
  }

  const physicianName = extractBulkPhysicianName(prompt);
  const worklistHint = detectPracticeWorklistIntent(lower) || {};
  worklistHint.assignment = ASSIGNMENT_FILTER.UNASSIGNED;
  worklistHint.sidelist =
    worklistHint.sidelist && worklistHint.sidelist !== "any"
      ? worklistHint.sidelist
      : SIDELIST_FILTER.EXCLUDE;
  if (/\btoday\b/.test(lower) && !worklistHint.dos) {
    worklistHint.dos = clinicTodayYmd();
  }
  const countOnly = /\bhow\s+many\b/.test(lower);
  if (countOnly) {
    worklistHint.countOnly = true;
    worklistHint.limit = 1;
  } else {
    worklistHint.limit = clampLimit(worklistHint.limit || 10);
  }

  return {
    action: "bulk_assign_review",
    physicianName,
    countOnly,
    worklistHint,
  };
}

/**
 * Bulk assign write intent — one physician → many encounters.
 */
function detectBulkAssignProviderIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (detectBulkAssignReviewIntent(prompt)) return null;
  if (mentionsUnassign(lower) || mentionsResidentAssign(lower)) return null;

  // Explicit single-encounter assign stays patient-scoped (not bulk list reuse)
  const explicitSingleEncounter =
    /\b(this\s+encounter|this\s+patient|the\s+encounter)\b/.test(lower) &&
    !/\b(all|every|these|those|them|selected|worklist)\b/.test(lower);
  if (explicitSingleEncounter) {
    return null;
  }

  if (!hasBulkSignal(lower)) return null;

  const looksLikeAssign =
    /\bassign\b.{0,60}\b(to|dr\.?|physician|provider|doctor)\b/.test(lower) ||
    /\b(reassign|change)\b.{0,40}\b(physician|provider|doctor)\b/.test(lower) ||
    /\bassign\b.{0,24}\bdr\.?\b/.test(lower) ||
    isSelfAssignPhrase(lower);

  if (!looksLikeAssign) return null;

  // Prefer bulk phrasing over bare single-assign detector
  const single = detectAssignProviderIntent(prompt);
  if (single && !hasBulkSignal(lower)) return null;

  const physicianName = extractBulkPhysicianName(prompt);
  const assignToSelf =
    isSelfAssignPhrase(lower) || isSelfAssigneeToken(physicianName);
  const limit = parseFirstN(lower);
  const allMatching =
    /\b(all|every|entire|whole)\b/.test(lower) ||
    /\ball\s+eligible\b/.test(lower) ||
    /\bthis\s+worklist\b/.test(lower) ||
    /\bselected\b/.test(lower) ||
    (/\btoday'?s?\b/.test(lower) && !isPriorListReferent(lower));

  // Short follow-ups that only make sense against the last retrieved list
  const requiresPriorCollection =
    isPriorListReferent(lower) ||
    /^\s*assign\s+(all\s+|these\s+|those\s+|them\s+)?to\s+(me|myself)\s*[.!]?\s*$/i.test(
      lower,
    );

  // Prefer stored collection IDs when present (including "all today's … to me"
  // after a today list). Explicit filter phrases can still refresh if no list.
  const usePriorCollection =
    requiresPriorCollection ||
    (assignToSelf &&
      (/\b(these|those|them)\b/.test(lower) ||
        (/\btoday'?s?\b/.test(lower) && /\bencounters?\b/.test(lower)) ||
        (/\bunassigned\b/.test(lower) && /\bencounters?\b/.test(lower))));

  const detectedWorklist = detectPracticeWorklistIntent(lower);
  const worklistHint = {
    kind: WORKLIST_KIND.ENCOUNTERS,
    dos: null,
    dateFrom: null,
    dateTo: null,
    seen: SEEN_FILTER.ANY,
    sidelist: SIDELIST_FILTER.EXCLUDE,
    assignment: ASSIGNMENT_FILTER.ANY,
    noteFilter: detectedWorklist?.noteFilter || "any",
    mineOnly: false,
    otherPhysiciansOnly: false,
    physicianName: null,
    locationName: detectedWorklist?.locationName || null,
    search: null,
    patientId: null,
    patientScopeRequired: false,
    limit: detectedWorklist?.limit || undefined,
    offset: 0,
    countOnly: false,
  };

  // Source ownership ("of mine" / "my encounters" / "assigned to me") is never
  // the destination "to me" self-assignee path.
  const sourceMine = isSourceMinePhrase(lower) || Boolean(detectedWorklist?.mineOnly);
  if (sourceMine && !assignToSelf) {
    worklistHint.mineOnly = true;
  }

  const explicitUnassigned =
    /\bunassigned\b/.test(lower) || /\bno assigned physician\b/.test(lower);
  const explicitReassign =
    /\breassign\b/.test(lower) ||
    /\balready\s+assigned\b/.test(lower) ||
    /\bchange\b.{0,20}\b(physician|provider|doctor)\b/.test(lower);

  // Never treat "my encounters" as unassigned. Default unassigned only when
  // the user did not name an owned-source scope.
  if (worklistHint.mineOnly || explicitReassign) {
    worklistHint.assignment = ASSIGNMENT_FILTER.ANY;
  } else if (explicitUnassigned) {
    worklistHint.assignment = ASSIGNMENT_FILTER.UNASSIGNED;
  } else {
    worklistHint.assignment = ASSIGNMENT_FILTER.UNASSIGNED;
  }

  if (/\bsidelist(ed)?\b/.test(lower)) {
    worklistHint.sidelist =
      detectedWorklist?.sidelist || SIDELIST_FILTER.ONLY;
  } else {
    worklistHint.sidelist = SIDELIST_FILTER.EXCLUDE;
  }

  // Seen / date only when the user (or a resolved date expression) asks for them.
  if (/\bunseen\b/.test(lower) || /\bnot (been )?marked as seen\b/.test(lower)) {
    worklistHint.seen = SEEN_FILTER.UNSEEN;
  } else if (
    (/\balready marked as seen\b|\bseen encounters\b|\bmarked as seen\b/.test(
      lower,
    ) ||
      /\bonly\s+completed\b/.test(lower)) &&
    !/\bunseen\b/.test(lower)
  ) {
    worklistHint.seen = SEEN_FILTER.SEEN;
  } else {
    worklistHint.seen = SEEN_FILTER.ANY;
  }

  const parsedDos = parseWorklistDateExpression(lower);
  if (parsedDos.status === "resolved" && parsedDos.dos) {
    worklistHint.dos = parsedDos.dos;
  } else if (
    parsedDos.status === "ambiguous" ||
    parsedDos.status === "invalid"
  ) {
    worklistHint.dos = null;
    worklistHint.dateError = parsedDos.message || "Please clarify the date.";
  } else if (/\btoday'?s?\b/.test(lower)) {
    worklistHint.dos = clinicTodayYmd();
  } else {
    worklistHint.dos = null;
  }

  return {
    action: "bulk_assign_provider",
    physicianName: assignToSelf ? null : physicianName,
    assignToSelf,
    usePriorCollection,
    requiresPriorCollection,
    allMatching: allMatching || requiresPriorCollection,
    limit,
    worklistHint,
    sourceMine: Boolean(worklistHint.mineOnly),
  };
}

function detectBulkAssignIntent(prompt) {
  return (
    detectBulkAssignProviderIntent(prompt) ||
    detectBulkAssignReviewIntent(prompt)
  );
}

function snapshotFingerprint(encounterIds, providerId = "") {
  const sorted = [...(encounterIds || [])].map(String).sort();
  return createHash("sha256")
    .update(`${sorted.join("|")}|${providerId || ""}`)
    .digest("hex")
    .slice(0, 24);
}

async function isEncounterSentForBilling(pool, encounterId) {
  if (
    process.env.CHATBOT_WRITE_VIA_BACKEND === "0" &&
    typeof global.__CHATBOT_TEST_BILLED__ === "function"
  ) {
    return Boolean(global.__CHATBOT_TEST_BILLED__(encounterId));
  }
  try {
    const [rows] = await pool.execute(
      `
        SELECT 1 AS ok
        FROM public.encounter_sessions
        WHERE encounter_id = ?
          AND sent_for_billing = true
        LIMIT 1
      `,
      [encounterId],
    );
    return Boolean(rows?.[0]);
  } catch {
    return false;
  }
}

async function hasDuplicateProviderOnDos(pool, encounterRow, providerId) {
  if (
    process.env.CHATBOT_WRITE_VIA_BACKEND === "0" &&
    typeof global.__CHATBOT_TEST_DUP_ASSIGN__ === "function"
  ) {
    return Boolean(
      global.__CHATBOT_TEST_DUP_ASSIGN__(encounterRow, providerId),
    );
  }
  try {
    const dos =
      normalizeDateToYMD(encounterRow.date_of_service) ||
      encounterRow.date_of_service;
    const [rows] = await pool.execute(
      `
        SELECT 1 AS ok
        FROM public.encounters
        WHERE patient_id = ?
          AND date_of_service::date = ?::date
          AND provider_id = ?
          AND id <> ?
          AND COALESCE(is_delete, false) = false
          AND COALESCE(is_sidelist, false) = false
        LIMIT 1
      `,
      [encounterRow.patient_id, dos, providerId, encounterRow.id],
    );
    return Boolean(rows?.[0]);
  } catch {
    return false;
  }
}

/**
 * Resolve physician against location-scoped lists for the target set.
 * Never trusts Gemini provider UUIDs unless they match an authorized list.
 */
async function resolvePhysicianForEncounters({
  authToken,
  encounterRows,
  physicianName = null,
  userId = null,
} = {}) {
  const locations = new Map();
  for (const row of encounterRows || []) {
    const locId = row.location_id ? String(row.location_id) : null;
    if (!locId) continue;
    if (!locations.has(locId)) {
      locations.set(locId, {
        locationId: locId,
        locationName: row.location_name || null,
        dateOfService: row.date_of_service || null,
      });
    }
  }

  if (!locations.size) {
    return { status: "none", matches: [], byLocation: {} };
  }

  const byLocation = {};
  const unionById = new Map();

  for (const loc of locations.values()) {
    const list = await fetchEligiblePhysicians({
      authToken,
      locationId: loc.locationId,
      dateOfService: loc.dateOfService,
    });
    byLocation[loc.locationId] = list;
    for (const p of list) {
      if (!unionById.has(p.id)) unionById.set(p.id, p);
    }
  }

  const union = [...unionById.values()];
  const matched = matchPhysicianAgainstList(union, {
    physicianName,
    userId,
  });

  if (matched.status === "unique" && matched.provider) {
    return {
      status: "unique",
      provider: matched.provider,
      matches: [matched.provider],
      byLocation,
    };
  }

  return {
    status: matched.status,
    matches: matched.matches || [],
    provider: matched.provider || null,
    byLocation,
  };
}

function collectionDosCompatible(collection, detected) {
  const hintDos = detected?.worklistHint?.dos
    ? String(detected.worklistHint.dos).slice(0, 10)
    : null;
  if (!hintDos) return true;
  const colDos = collection?.filter?.dos
    ? String(collection.filter.dos).slice(0, 10)
    : null;
  // No stored DOS → allow reuse of the displayed page rather than inventing a wider query
  if (!colDos) return true;
  return colDos === hintDos;
}

async function resolveBulkAssignTargets({
  pool,
  clinicalContext,
  prompt,
  collectionRef = null,
  sessionEpoch = null,
  intent = null,
} = {}) {
  const detected = intent || detectBulkAssignProviderIntent(prompt);
  if (!detected || detected.action === "bulk_assign_review") {
    return { ok: false, reason: "not_bulk_assign", message: null };
  }

  let collection = null;
  const validated = validateWorklistCollection({
    collectionRef,
    clinicalContext,
    sessionEpoch,
  });
  if (validated.ok) collection = validated.collectionRef;

  // Prefer trusted IDs from the last retrieved worklist page when the user
  // refers to that list (these/them/assign to me). Never invent IDs or expand
  // past the stored page when claiming "all" from conversational context.
  if (
    collection?.encounterIds?.length &&
    detected.usePriorCollection &&
    collectionDosCompatible(collection, detected)
  ) {
    const ids = collection.encounterIds.slice(0, detected.limit || BULK_ASSIGN_MAX);
    return {
      ok: true,
      source: "collection",
      collection,
      encounterIds: ids,
      totalMatching: Number(collection.total) || ids.length,
      displayedCount: ids.length,
      capped:
        ids.length < (Number(collection.total) || 0) ||
        collection.encounterIds.length > BULK_ASSIGN_MAX,
      physicianName: detected.physicianName,
      assignToSelf: Boolean(detected.assignToSelf),
      needsRefresh: false,
      fromPriorList: true,
    };
  }

  // Short "assign to me / these / them" without a stored list cannot invent targets
  if (
    detected.requiresPriorCollection &&
    !collection?.encounterIds?.length
  ) {
    return {
      ok: false,
      reason: "missing_collection",
      physicianName: detected.physicianName,
      assignToSelf: Boolean(detected.assignToSelf),
      message: [
        "I don't have a trusted encounter list from earlier in this conversation.",
        'Please retrieve the encounters first (for example: "today encounter list"), then say "assign to me" or "assign these to me".',
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  // Independent "all my / all unassigned / dated" assign asks must not inherit
  // prior today/unseen/unassigned page filters from the last worklist or mark-seen.
  const independentFreshQuery =
    !detected.usePriorCollection &&
    !detected.requiresPriorCollection &&
    (Boolean(detected.allMatching) ||
      detected.limit != null ||
      Boolean(detected.worklistHint?.mineOnly) ||
      Boolean(detected.sourceMine));

  const filters = {
    ...(independentFreshQuery ? {} : collection?.filter || {}),
    ...(detected.worklistHint || {}),
    countOnly: false,
  };

  if (independentFreshQuery) {
    // Explicitly clear stale narrowing keys the hint did not set.
    if (detected.worklistHint?.dos == null) filters.dos = null;
    if (detected.worklistHint?.dateFrom == null) filters.dateFrom = null;
    if (detected.worklistHint?.dateTo == null) filters.dateTo = null;
    filters.seen = detected.worklistHint?.seen || SEEN_FILTER.ANY;
    filters.assignment =
      detected.worklistHint?.assignment || ASSIGNMENT_FILTER.ANY;
    filters.mineOnly = Boolean(detected.worklistHint?.mineOnly);
    filters.search = null;
    filters.patientId = null;
    filters.patientScopeRequired = false;
    filters.offset = 0;
  }

  if (detected.worklistHint?.dateError) {
    return {
      ok: false,
      reason: "date_error",
      physicianName: detected.physicianName,
      assignToSelf: Boolean(detected.assignToSelf),
      message: `${detected.worklistHint.dateError} No chart update was performed.`,
    };
  }

  if (detected.limit) {
    filters.limit = detected.limit;
    filters.offset = 0;
  } else if (detected.allMatching) {
    filters.limit = BULK_ASSIGN_MAX;
    filters.offset = 0;
  } else if (collection?.encounterIds?.length) {
    return {
      ok: true,
      source: "collection",
      collection,
      encounterIds: collection.encounterIds.slice(0, BULK_ASSIGN_MAX),
      totalMatching: collection.total,
      displayedCount: Math.min(
        collection.encounterIds.length,
        BULK_ASSIGN_MAX,
      ),
      capped: collection.encounterIds.length > BULK_ASSIGN_MAX,
      physicianName: detected.physicianName,
      assignToSelf: Boolean(detected.assignToSelf),
      needsRefresh: false,
      fromPriorList: true,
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
      empty: true,
      physicianName: detected.physicianName,
      assignToSelf: Boolean(detected.assignToSelf),
      needsRefresh: !validated.ok,
      message: worklist.message,
    };
  }

  if (
    worklist.total > BULK_ASSIGN_MAX &&
    detected.allMatching &&
    !detected.limit
  ) {
    return {
      ok: false,
      reason: "batch_limit",
      totalMatching: worklist.total,
      limit: BULK_ASSIGN_MAX,
      collection: worklist.collectionRef,
      physicianName: detected.physicianName,
      assignToSelf: Boolean(detected.assignToSelf),
      message: [
        `Found ${worklist.total} matching encounters, which exceeds the safe bulk limit of ${BULK_ASSIGN_MAX}.`,
        "Please narrow the filters (date, unassigned only, my encounters) or ask for the first N encounters.",
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const ids = (worklist.rows || [])
    .map((r) => r.encounterId)
    .filter(Boolean)
    .slice(0, detected.limit || BULK_ASSIGN_MAX);

  return {
    ok: true,
    source:
      validated.ok && !detected.allMatching
        ? "collection"
        : "worklist_refresh",
    collection: worklist.collectionRef,
    encounterIds: ids,
    totalMatching: worklist.total,
    displayedCount: ids.length,
    capped: worklist.total > ids.length,
    physicianName: detected.physicianName,
    assignToSelf: Boolean(detected.assignToSelf),
    needsRefresh: !validated.ok,
    rows: worklist.rows,
  };
}

async function reviewBulkAssignable(pool, clinicalContext, { prompt, intent } = {}) {
  const detected = intent || detectBulkAssignReviewIntent(prompt);
  if (!detected) return { ok: false, message: null };

  const worklist = await getPracticeEncounterWorklist(
    pool,
    clinicalContext,
    detected.worklistHint || {
      assignment: ASSIGNMENT_FILTER.UNASSIGNED,
      sidelist: SIDELIST_FILTER.EXCLUDE,
    },
  );

  let message = worklist.message;
  if (detected.physicianName && worklist.rows?.length) {
    message = [
      worklist.message,
      "",
      `Requested physician filter (eligibility checked at assign time): ${detected.physicianName}`,
    ].join("\n");
  }

  return {
    ok: true,
    review: true,
    collectionRef: worklist.collectionRef || null,
    message,
    total: worklist.total,
  };
}

function formatAssignRow(r, i) {
  const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
  return [
    `${i + 1}. Patient: ${r.patientName || "Unknown"} | MRN: ${r.mrn || "—"} | DOS: ${dos} | Location: ${r.locationName || "—"} | Current: ${r.currentProviderName || "(unassigned)"}`,
    `   Encounter ID: ${r.encounterId}`,
  ];
}

/**
 * Preview bulk assign (no writes).
 */
async function previewBulkAssignProvider(
  pool,
  clinicalContext,
  {
    encounterIds = [],
    physicianName = null,
    userId = null,
    collectionId = null,
    collectionFingerprint = null,
    authToken = null,
    scopeNote = null,
  } = {},
) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  await assertCanAssignProvider({ authToken });

  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  if (!ids.length) {
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
      previewText: [
        "No encounters are available to assign.",
        "Retrieve an unassigned worklist first, then ask again.",
        "No chart update was performed.",
      ].join("\n"),
      eligible: [],
      alreadyAssigned: [],
      blocked: [],
    };
  }

  if (ids.length > BULK_ASSIGN_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk physician assignment is limited to ${BULK_ASSIGN_MAX} encounters per confirmation.`,
    );
  }

  // Load practice-authorized rows first (for location grouping)
  const practiceRows = [];
  const blockedEarly = [];
  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      practiceRows.push(row);
    } catch (err) {
      blockedEarly.push({
        encounterId: String(encounterId),
        reason: err.message || "unauthorized_or_missing",
        status: err.status || 403,
      });
    }
  }

  if (!practiceRows.length) {
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
      previewText: [
        "BULK ASSIGN PHYSICIAN — PREVIEW",
        "Eligible: 0",
        `Blocked: ${blockedEarly.length}`,
        "",
        "No eligible encounters to update. No chart update was performed.",
      ].join("\n"),
      eligible: [],
      alreadyAssigned: [],
      blocked: blockedEarly,
    };
  }

  const resolved = await resolvePhysicianForEncounters({
    authToken,
    encounterRows: practiceRows,
    physicianName,
    userId,
  });

  if (resolved.status === "none" || resolved.status === "invalid_id") {
    const selfAssignFailed = Boolean(userId) && !physicianName;
    return {
      ok: true,
      noop: true,
      needsClarification: true,
      actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
      previewText: selfAssignFailed
        ? "You are not an eligible assignable physician for one or more selected encounter locations, " +
          "or your account could not be matched in the authorized provider list. " +
          "No chart update has been performed."
        : physicianName
          ? `No eligible physician matched "${physicianName}" for the selected encounter locations. ` +
            "Try a fuller name, or show unassigned encounters first.\n" +
            "No chart update has been performed."
          : 'Which physician should I assign? Reply e.g. "Assign Dr. Smith to all today\'s unassigned encounters".\n' +
            "No chart update has been performed.",
    };
  }

  if (resolved.status === "ambiguous") {
    const lines = (resolved.matches || []).map((p, i) => {
      const bits = [p.name || "Unknown"];
      if (p.specialty) bits.push(p.specialty);
      return `${i + 1}. ${bits.join(" — ")} (ID: ${p.id})`;
    });
    return {
      ok: true,
      noop: true,
      needsClarification: true,
      matches: resolved.matches,
      actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
      previewText: [
        "Multiple physicians match that name. Which one should I assign?",
        ...lines,
        'Reply with the full name or "Assign <full name> to all …".',
        "No chart update has been performed yet.",
      ].join("\n"),
    };
  }

  const provider = resolved.provider;
  const eligible = [];
  const alreadyAssigned = [];
  const blocked = [...blockedEarly];

  for (const row of practiceRows) {
    const encounterId = String(row.id);
    try {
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
        dateOfServiceDisplay: dosYmd ? formatDateForDisplay(dosYmd) : null,
        locationId: authorized.location_id
          ? String(authorized.location_id)
          : null,
        locationName: authorized.location_name || row.location_name || null,
        currentProviderId: authorized.provider_id
          ? String(authorized.provider_id)
          : null,
        currentProviderName: authorized.provider_id
          ? formatProviderDisplayName({
              name: authorized.provider_name,
              credential: authorized.provider_credential,
            })
          : null,
      };

      if (authorized.is_sidelist === true) {
        blocked.push({ ...item, reason: "sidelisted" });
        continue;
      }

      if (await isEncounterSentForBilling(pool, encounterId)) {
        blocked.push({ ...item, reason: "sent_for_billing" });
        continue;
      }

      const locList =
        resolved.byLocation[String(authorized.location_id)] || [];
      const eligibleHere = matchPhysicianAgainstList(locList, {
        userId: provider.id,
      });
      if (eligibleHere.status !== "unique") {
        blocked.push({
          ...item,
          reason: "provider_not_eligible_at_location",
        });
        continue;
      }

      if (item.currentProviderId && item.currentProviderId === provider.id) {
        alreadyAssigned.push({ ...item, reason: "already_assigned" });
        continue;
      }

      if (await hasDuplicateProviderOnDos(pool, authorized, provider.id)) {
        blocked.push({ ...item, reason: "duplicate_assignment" });
        continue;
      }

      eligible.push(item);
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
      "BULK ASSIGN PHYSICIAN — PREVIEW",
      `Requested physician: ${provider.name}`,
      `Provider ID: ${provider.id}`,
      `Selected: ${ids.length}`,
      `Eligible: 0`,
      `Already assigned: ${alreadyAssigned.length}`,
      `Blocked: ${blocked.length}`,
    ];
    if (alreadyAssigned.length) {
      lines.push("", "Already assigned (no change):");
      alreadyAssigned.slice(0, 10).forEach((r, i) => {
        lines.push(...formatAssignRow(r, i));
      });
    }
    if (blocked.length) {
      lines.push("", "Blocked:");
      blocked.slice(0, 15).forEach((r, i) => {
        lines.push(
          `${i + 1}. ${r.patientName || r.encounterId} — ${r.reason}`,
        );
      });
    }
    lines.push(
      "",
      "No eligible encounters to update. No chart update was performed.",
    );
    return {
      ok: true,
      noop: true,
      actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
      previewText: lines.join("\n"),
      eligible,
      alreadyAssigned,
      blocked,
      provider,
    };
  }

  const lines = [
    "BULK ASSIGN PHYSICIAN — PREVIEW",
    `Requested physician: ${provider.name}`,
    `Provider ID: ${provider.id}`,
    `Selected encounters: ${ids.length}`,
    `Eligible to assign: ${eligible.length}`,
    `Already assigned to this physician: ${alreadyAssigned.length}`,
    `Blocked / ineligible: ${blocked.length}`,
  ];
  if (scopeNote) {
    lines.push("", String(scopeNote));
  }
  lines.push(
    "",
    `I found ${eligible.length} encounter(s) eligible to assign to ${provider.name} from the resolved scope.`,
    `Do you want me to assign ${eligible.length === 1 ? "this 1 encounter" : `all ${eligible.length} eligible encounters`} to ${provider.name}?`,
    "",
    "Eligible encounters:",
  );
  eligible.forEach((r, i) => lines.push(...formatAssignRow(r, i)));

  if (alreadyAssigned.length) {
    lines.push("", "Excluded — already assigned:");
    alreadyAssigned.slice(0, 8).forEach((r, i) => {
      lines.push(...formatAssignRow(r, i));
    });
  }
  if (blocked.length) {
    lines.push("", "Excluded — blocked:");
    blocked.slice(0, 12).forEach((r, i) => {
      lines.push(
        `${i + 1}. ${r.patientName || "Encounter"} @ ${r.locationName || "—"} — ${r.reason}`,
      );
      if (r.encounterId) lines.push(`   Encounter ID: ${r.encounterId}`);
    });
  }

  lines.push(
    "",
    'Reply "confirm" to apply this exact bulk assignment, or "cancel" to abort.',
    "Confirmation cannot change the target encounter list or physician.",
    "No chart update has been performed yet.",
  );

  const fingerprint = snapshotFingerprint(
    eligible.map((e) => e.encounterId),
    provider.id,
  );

  return {
    ok: true,
    noop: false,
    actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
    encounterId: eligible[0]?.encounterId || null,
    previewText: lines.join("\n"),
    eligible,
    alreadyAssigned,
    blocked,
    provider,
    payload: {
      methodName: METHOD_NAME,
      userId: provider.id,
      assignType: "doctor",
      physicianName: provider.name,
      collectionId: collectionId || null,
      collectionFingerprint: collectionFingerprint || fingerprint,
      snapshotFingerprint: fingerprint,
      encounterIds: eligible.map((e) => e.encounterId),
      alreadyAssignedIds: alreadyAssigned.map((e) => e.encounterId),
      blockedIds: blocked.map((e) => e.encounterId),
      selectedCount: ids.length,
      eligibleCount: eligible.length,
    },
  };
}

/**
 * Commit bulk assign for the exact approved snapshot + provider.
 */
async function commitBulkAssignProvider(
  pool,
  clinicalContext,
  {
    encounterIds = [],
    userId = null,
    expectedFingerprint = null,
    authToken = null,
  } = {},
) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }
  await assertCanAssignProvider({ authToken });

  if (!userId) {
    throw new AuthorizationError(400, "Provider ID is required in approved snapshot");
  }

  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  if (!ids.length) {
    throw new AuthorizationError(400, "No encounter IDs in approved bulk snapshot");
  }
  if (ids.length > BULK_ASSIGN_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk physician assignment is limited to ${BULK_ASSIGN_MAX} encounters per confirmation.`,
    );
  }

  if (expectedFingerprint) {
    const recomputed = snapshotFingerprint(ids, userId);
    if (recomputed !== String(expectedFingerprint)) {
      throw new AuthorizationError(
        409,
        "Bulk target snapshot changed. Please preview again.",
      );
    }
  }

  const {
    commitEncounterProviderAssignment,
  } = require("./encounterProviderAssignmentAction");

  const results = {
    totalRequested: ids.length,
    updated: [],
    alreadyAssigned: [],
    blocked: [],
    failed: [],
    providerId: String(userId),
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

      const dosYmd = normalizeDateToYMD(before.date_of_service) || null;
      const patientName =
        String(row.patient_name || "").trim() || "Unknown patient";
      const mrn = row.mrn == null ? null : String(row.mrn);
      const base = {
        encounterId: String(before.id),
        patientId: String(before.patient_id),
        patientName,
        mrn,
        dateOfService: dosYmd,
        dateOfServiceDisplay: dosYmd ? formatDateForDisplay(dosYmd) : null,
        locationName: before.location_name || row.location_name || null,
      };

      if (before.is_sidelist === true) {
        results.blocked.push({ ...base, reason: "sidelisted" });
        continue;
      }
      if (await isEncounterSentForBilling(pool, encounterId)) {
        results.blocked.push({ ...base, reason: "sent_for_billing" });
        continue;
      }
      if (before.provider_id && String(before.provider_id) === String(userId)) {
        results.alreadyAssigned.push({
          ...base,
          reason: "already_assigned",
          currentProviderId: String(before.provider_id),
        });
        continue;
      }

      const outcome = await commitEncounterProviderAssignment(
        pool,
        patientCtx,
        {
          encounterId: String(before.id),
          userId: String(userId),
          authToken,
        },
      );

      results.updated.push({
        ...base,
        providerId: outcome.providerId || String(userId),
        providerName: outcome.providerName || null,
        via: outcome.via,
      });
    } catch (err) {
      const reason = err.message || "commit_failed";
      const bucket =
        /sidelist|billing|duplicate|eligible|permission/i.test(reason)
          ? "blocked"
          : "failed";
      results[bucket].push({
        encounterId: String(encounterId),
        reason,
        status: err.status || 500,
      });
    }
  }

  const message = formatBulkAssignResult(results);
  return {
    ok: results.failed.length === 0,
    via: "bulk_sequential",
    actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
    ...results,
    message,
    refresh: results.updated.length
      ? { type: "rounding_list", reason: "bulk_assign_provider" }
      : null,
  };
}

function formatBulkAssignResult(results) {
  const lines = [
    "BULK ASSIGN PHYSICIAN — RESULT",
    `Total requested: ${results.totalRequested}`,
    `Successfully assigned: ${results.updated.length}`,
    `Already assigned: ${results.alreadyAssigned.length}`,
    `Blocked: ${results.blocked.length}`,
    `Failed: ${results.failed.length}`,
  ];

  if (results.updated.length) {
    lines.push("", "Assigned:");
    results.updated.forEach((r, i) => {
      lines.push(
        ...formatAssignRow(
          {
            ...r,
            currentProviderName: r.providerName || r.currentProviderName,
          },
          i,
        ),
      );
    });
  }
  if (results.alreadyAssigned.length) {
    lines.push("", "Already assigned (no-op):");
    results.alreadyAssigned.forEach((r, i) => {
      lines.push(...formatAssignRow(r, i));
    });
  }
  if (results.blocked.length) {
    lines.push("", "Blocked:");
    results.blocked.forEach((r, i) => {
      lines.push(
        `${i + 1}. ${r.patientName || r.encounterId} — ${r.reason}`,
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
  REVIEW_METHOD_NAME,
  BULK_ASSIGN_MAX,
  detectBulkAssignProviderIntent,
  detectBulkAssignReviewIntent,
  detectBulkAssignIntent,
  extractBulkPhysicianName,
  isSelfAssignPhrase,
  isSourceMinePhrase,
  isPriorListReferent,
  snapshotFingerprint,
  resolveBulkAssignTargets,
  reviewBulkAssignable,
  previewBulkAssignProvider,
  commitBulkAssignProvider,
  formatBulkAssignResult,
  resolvePhysicianForEncounters,
};
