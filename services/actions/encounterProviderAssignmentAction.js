// =====================================================
// PHYSICIAN / PROVIDER ASSIGNMENT (chatbot)
// =====================================================
// Reuses main-backend:
//   PATCH /patients/encounters/:encounterId/assign-provider
//   POST  /provider/get-providersbyspeciality
//   GET   /user/my-permissions
// Never trusts LLM-supplied provider UUIDs without list match.

const jwt = require("jsonwebtoken");
const { AuthorizationError } = require("../authorizationService");
const { collectRoles } = require("../../utils/roles");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");

const ASSIGN_METHOD_NAME = "assign_encounter_provider";
const GET_ASSIGNED_METHOD_NAME = "get_encounter_assigned_provider";
const LIST_PROVIDERS_METHOD_NAME = "list_practice_providers_for_assignment";
const ASSIGN_PERM_KEY = "provider_assignment";
const ASSIGN_PERM_MODULE = "rounding_list";

/** Frontend permission bypass roles (permissions.js getPermState). */
const ASSIGN_PERM_BYPASS_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "PROVIDER",
  "RESIDENT",
]);

function formatProviderDisplayName(row) {
  if (!row) return null;
  const base =
    String(row.name || "").trim() ||
    `${row.first_name || ""} ${row.last_name || ""}`.trim() ||
    String(row.email || "").trim() ||
    null;
  if (!base) return null;
  const cred = String(row.credential || row.provider_credential || "").trim();
  if (cred && !base.includes(cred)) return `${base} ${cred}`.trim();
  return base;
}

function normalizeNameKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\b(dr|doctor|md|do|np|pa)\b\.?/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameTokens(value) {
  return normalizeNameKey(value)
    .split(" ")
    .filter(Boolean);
}

function isSelfAssigneeToken(name) {
  return /^(me|myself|i)$/i.test(String(name || "").trim());
}

/**
 * Destination self-assign ("assign this patient to me") — assignee is the
 * authenticated actor, never a physician name token like "me".
 */
function isAssignToSelfPhrase(prompt) {
  const text = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!text) return false;
  // Named destination at the end wins over embedded "to me".
  const endDest = text.match(
    /\bto\s+(?:dr\.?\s*)?([a-z][a-z.'\-]+(?:\s+[a-z][a-z.'\-]+)?)\s*[.!]?\s*$/i,
  );
  if (endDest && !isSelfAssigneeToken(endDest[1])) {
    return false;
  }
  return (
    /\bassign\b.{0,64}\bto\s+(me|myself)\b/.test(text) ||
    /\b(reassign|change|update)\b.{0,48}\b(physician|provider|doctor)\b.{0,32}\bto\s+(me|myself)\b/.test(
      text,
    )
  );
}

/**
 * Extract physician name from assign phrasing.
 * Never returns "me"/"myself" — those are self-assign tokens.
 */
function extractPhysicianNameHint(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return null;
  if (isAssignToSelfPhrase(text)) return null;

  const patterns = [
    /\b(?:assign|reassign|change)\b.{0,40}\b(?:to|as)\s+(?:dr\.?\s*)?(.+?)(?:\s+to\s+this|\s+for\s+this|\s+on\s+this|\.|$)/i,
    /\b(?:physician|provider|doctor)\s+to\s+(?:dr\.?\s*)?(.+?)(?:\.|$)/i,
    /\b(?:assign|reassign)\s+(?:dr\.?\s*)?(.+?)\s+to\s+this\b/i,
    /\bdr\.?\s+([a-z][a-z .'-]{1,60})$/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) {
      const cleaned = m[1]
        .replace(/\b(this\s+encounter|this\s+patient|the\s+encounter)\b/gi, "")
        .replace(/[.!?]+$/g, "")
        .trim();
      if (
        cleaned &&
        !/^(him|her|them|it|this|that)$/i.test(cleaned) &&
        !isSelfAssigneeToken(cleaned)
      ) {
        return cleaned;
      }
    }
  }
  return null;
}

function detectAssignedProviderStatusIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (
    /\b(assign|reassign|change)\b/.test(lower) &&
    !/\b(who|which|currently|assigned\s+to)\b/.test(lower)
  ) {
    return null;
  }
  if (
    /\bwho\b.{0,40}\b(assigned|physician|provider|doctor)\b/.test(lower) ||
    /\bwhich\b.{0,40}\b(physician|provider|doctor)\b.{0,24}\bassign/.test(
      lower,
    ) ||
    /\b(currently\s+)?assigned\b.{0,24}\b(physician|provider|doctor|encounter|patient)\b/.test(
      lower,
    ) ||
    /\b(physician|provider|doctor)\b.{0,24}\b(assigned|on this encounter)\b/.test(
      lower,
    )
  ) {
    return { action: "status" };
  }
  return null;
}

function detectListProvidersIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (
    /\b(show|list|which|available|can i assign)\b/.test(lower) &&
    /\b(physician|physicians|doctor|doctors|provider|providers)\b/.test(lower)
  ) {
    // Exclude assign-to-name writes
    if (
      /\b(assign|reassign|change)\b.{0,20}\b(to|dr)\b/.test(lower) &&
      !/\b(available|list|show|which)\b/.test(lower)
    ) {
      return null;
    }
    return { action: "list" };
  }
  return null;
}

function detectAssignProviderIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (detectAssignedProviderStatusIntent(prompt)) return null;
  if (detectListProvidersIntent(prompt)) return null;

  const assignToSelf = isAssignToSelfPhrase(lower);

  if (
    assignToSelf ||
    /\b(assign|reassign)\b.{0,48}\b(physician|provider|doctor|dr\.?|to this|this\s+patient|this\s+encounter)\b/.test(
      lower,
    ) ||
    /\b(change|update)\b.{0,32}\b(assigned\s+)?(physician|provider|doctor)\b/.test(
      lower,
    ) ||
    /\breassign\b.{0,40}\b(encounter|patient|physician|provider|doctor)\b/.test(
      lower,
    ) ||
    /\bassign\b.{0,24}\bdr\.?\b/.test(lower)
  ) {
    return {
      action: "assign",
      assignToSelf,
      // Self-assign never carries a name hint ("me" must not fuzzy-match Methew).
      physicianName: assignToSelf ? null : extractPhysicianNameHint(prompt),
    };
  }
  return null;
}

function isDoctorEligibleProvider(p) {
  return Boolean(
    p?.is_provider === true ||
      p?.isProvider === true ||
      p?.is_pcp_physician === true ||
      p?.isPcpPhysician === true ||
      p?.is_admitting_physician === true ||
      p?.isAdmittingPhysician === true ||
      p?.is_app_provider === true,
  );
}

function mapProviderRow(raw) {
  return {
    id: String(raw.id),
    first_name: raw.first_name || "",
    last_name: raw.last_name || "",
    name: formatProviderDisplayName(raw),
    specialty: raw.specialty || "",
    credential: raw.credential || "",
    status: raw.status || "",
    is_provider: raw.is_provider === true,
    is_pcp_physician: raw.is_pcp_physician === true,
    is_admitting_physician: raw.is_admitting_physician === true,
    is_app_provider: raw.is_app_provider === true,
    is_resident: raw.is_resident === true,
    is_nurse_practitioner: raw.is_nurse_practitioner === true,
    location_ids: raw.selected_location_ids || [],
  };
}

/**
 * Match physician name against authorized list. Never invents IDs.
 * @returns {{ status: 'unique'|'ambiguous'|'none'|'invalid_id', matches: array, provider?: object }}
 */
function matchPhysicianAgainstList(candidates, { physicianName, userId } = {}) {
  const list = (candidates || []).filter(isDoctorEligibleProvider).map(mapProviderRow);

  if (userId) {
    const id = String(userId).trim();
    const hit = list.find((p) => p.id === id);
    if (!hit) {
      return { status: "invalid_id", matches: [] };
    }
    return { status: "unique", matches: [hit], provider: hit };
  }

  // "me"/"myself" are self-assign tokens — never substring-match into Methew/James/etc.
  if (isSelfAssigneeToken(physicianName)) {
    return { status: "none", matches: [] };
  }

  const hint = normalizeNameKey(physicianName);
  if (!hint) {
    return { status: "none", matches: [] };
  }
  // Tiny tokens are unsafe for includes() scoring (e.g. "me" ⊂ "methew").
  if (hint.length < 3) {
    return { status: "none", matches: [] };
  }
  const hintTokens = hint.split(" ").filter(Boolean);

  const scored = list
    .map((p) => {
      const full = normalizeNameKey(
        `${p.first_name} ${p.last_name} ${p.name}`,
      );
      const last = normalizeNameKey(p.last_name);
      const first = normalizeNameKey(p.first_name);
      let score = 0;
      if (full === hint) score = 100;
      else if (last && hint === last) score = 80;
      else if (full.includes(hint) || hint.includes(full)) score = 70;
      else if (
        hintTokens.length &&
        hintTokens.every((t) => full.includes(t))
      ) {
        score = 60;
      } else if (last && hintTokens.includes(last)) score = 50;
      else if (first && last && hint.includes(last) && hint.includes(first)) {
        score = 90;
      }
      return { provider: p, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return { status: "none", matches: [] };

  const top = scored[0].score;
  const topMatches = scored
    .filter((x) => x.score === top || (top >= 60 && x.score >= top - 10))
    .map((x) => x.provider);

  // Strict: more than one distinct person at competitive score → ask
  const uniqueIds = [...new Set(topMatches.map((p) => p.id))];
  if (uniqueIds.length > 1) {
    return {
      status: "ambiguous",
      matches: uniqueIds.map((id) => topMatches.find((p) => p.id === id)),
    };
  }
  const provider = topMatches[0];
  return { status: "unique", matches: [provider], provider };
}

function verifyActorFromToken(authToken) {
  const { extractBearerToken } = require("../backendApiClient");
  const token = extractBearerToken(authToken);
  if (!token) {
    throw new AuthorizationError(401, "Auth token required for physician assignment");
  }
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AuthorizationError(500, "Authentication is not configured");
  }
  try {
    const decoded = jwt.verify(token, secret);
    if (!decoded?.id) {
      throw new AuthorizationError(401, "Invalid or expired token");
    }
    return decoded;
  } catch (err) {
    if (err instanceof AuthorizationError) throw err;
    throw new AuthorizationError(401, "Invalid or expired token");
  }
}

function hasAssignRoleBypass(userOrRoles) {
  const roles =
    userOrRoles && typeof userOrRoles === "object" && !Array.isArray(userOrRoles)
      ? collectRoles(userOrRoles)
      : new Set(
          (Array.isArray(userOrRoles) ? userOrRoles : [])
            .map((r) => String(r || "").toUpperCase())
            .filter(Boolean),
        );
  for (const r of roles) {
    if (ASSIGN_PERM_BYPASS_ROLES.has(r)) return true;
  }
  return false;
}

function permissionsAllowAssign(permissions) {
  const mod = permissions?.[ASSIGN_PERM_MODULE];
  const value = mod?.[ASSIGN_PERM_KEY];
  return value === true || value === "t" || value === 1 || value === "1";
}

/**
 * Enforce rounding_list.provider_assignment (or frontend role bypass).
 * Unit tests with CHATBOT_WRITE_VIA_BACKEND=0: allow unless CHATBOT_TEST_ASSIGN_PERM=deny.
 */
async function assertCanAssignProvider({ authToken } = {}) {
  // Unit tests (local write path): allow unless explicitly denied.
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_ASSIGN_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You don't have permission to assign a provider",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_ASSIGN_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You don't have permission to assign a provider",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (hasAssignRoleBypass(user)) {
    return { ok: true, via: "role_bypass", userId: String(user.id) };
  }

  const { invokeBackendRequest } = require("../backendApiClient");
  const api = await invokeBackendRequest({
    authToken,
    method: "GET",
    path: "/api/user/my-permissions",
  });
  const permissions = api?.data?.data || api?.data || {};
  if (!permissionsAllowAssign(permissions)) {
    throw new AuthorizationError(
      403,
      "You don't have permission to assign a provider",
    );
  }
  return { ok: true, via: "my_permissions", userId: String(user.id) };
}

/**
 * Fetch location-scoped providers (same API as Rounding List assign modal).
 */
async function fetchEligiblePhysicians({
  authToken,
  locationId,
  dateOfService = null,
} = {}) {
  if (!locationId) {
    throw new AuthorizationError(
      400,
      "Encounter location is required to list physicians",
    );
  }
  if (!authToken && process.env.CHATBOT_WRITE_VIA_BACKEND !== "0") {
    throw new AuthorizationError(
      401,
      "Auth token required to list physicians",
    );
  }

  // Unit-test / offline injection
  if (
    process.env.CHATBOT_WRITE_VIA_BACKEND === "0" &&
    typeof global.__CHATBOT_TEST_PROVIDERS__ === "function"
  ) {
    const rows = global.__CHATBOT_TEST_PROVIDERS__({ locationId, dateOfService });
    return (rows || []).map(mapProviderRow).filter(isDoctorEligibleProvider);
  }

  const { invokeRegisteredBackendMethod } = require("../backendApiClient");
  const body = {
    location_id: [String(locationId)],
  };
  if (dateOfService) {
    body.dos = String(dateOfService).slice(0, 10);
  }

  const api = await invokeRegisteredBackendMethod(
    {
      method: "POST",
      path: "/provider/get-providersbyspeciality",
      body: {
        location_id: "array",
        dos: "string?",
        date_from: "string?",
        date_to: "string?",
      },
    },
    body,
    authToken,
  );

  const raw =
    api?.data?.data?.rows ||
    api?.data?.data ||
    api?.data?.rows ||
    api?.data ||
    [];
  const rows = Array.isArray(raw) ? raw : [];
  return rows.map(mapProviderRow).filter(isDoctorEligibleProvider);
}

async function getEncounterAssignedProvider(
  pool,
  clinicalContext,
  encounterId,
) {
  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const name = formatProviderDisplayName({
    name: row.provider_name,
    credential: row.provider_credential,
  });
  const assigned = Boolean(row.provider_id);
  const message = assigned
    ? [
        `Assigned physician: ${name || "Unknown"}`,
        `Provider ID: ${row.provider_id}`,
        `Encounter: ${row.date_of_service || row.id}`,
        `Location: ${row.location_name || "—"}`,
        "No chart update was performed.",
      ].join("\n")
    : [
        `No physician is currently assigned to encounter ${row.date_of_service || row.id}.`,
        `Location: ${row.location_name || "—"}`,
        "No chart update was performed.",
      ].join("\n");

  return {
    ok: true,
    via: "local_read",
    encounterId: String(row.id),
    dateOfService: row.date_of_service,
    providerId: row.provider_id ? String(row.provider_id) : null,
    providerName: name,
    locationName: row.location_name || null,
    message,
  };
}

async function listProvidersForAssignment(
  pool,
  clinicalContext,
  { encounterId, authToken } = {},
) {
  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);
  const providers = await fetchEligiblePhysicians({
    authToken,
    locationId: row.location_id,
    dateOfService: row.date_of_service,
  });

  if (!providers.length) {
    return {
      ok: true,
      via: "backend_api",
      encounterId: String(row.id),
      locationId: row.location_id ? String(row.location_id) : null,
      locationName: row.location_name || null,
      providers: [],
      message: [
        `No eligible physicians were found for location ${row.location_name || row.location_id}.`,
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const lines = providers.slice(0, 40).map((p, i) => {
    const bits = [p.name || "Unknown"];
    if (p.specialty) bits.push(p.specialty);
    return `${i + 1}. ${bits.join(" — ")} (ID: ${p.id})`;
  });

  return {
    ok: true,
    via: "backend_api",
    encounterId: String(row.id),
    locationId: row.location_id ? String(row.location_id) : null,
    locationName: row.location_name || null,
    providers,
    message: [
      `Eligible physicians for ${row.location_name || "this location"}:`,
      ...lines,
      providers.length > 40 ? `…and ${providers.length - 40} more.` : null,
      "No chart update was performed.",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function formatDisambiguationMessage(matches, locationName) {
  const lines = matches.map((p, i) => {
    const bits = [p.name || "Unknown"];
    if (p.specialty) bits.push(p.specialty);
    if (locationName) bits.push(locationName);
    return `${i + 1}. ${bits.join(" — ")} (ID: ${p.id})`;
  });
  return [
    "Multiple physicians match that name. Which one should I assign?",
    ...lines,
    'Reply with the full name or provider ID, e.g. "Assign <full name> to this encounter".',
    "No chart update has been performed yet.",
  ].join("\n");
}

/**
 * Preview assign/reassign (no write).
 */
async function previewEncounterProviderAssignment(
  pool,
  clinicalContext,
  {
    encounterId,
    physicianName = null,
    userId = null,
    assignToSelf = false,
    authToken = null,
  } = {},
) {
  await assertCanAssignProvider({ authToken });

  const row = await loadAuthorizedEncounter(pool, clinicalContext, encounterId);

  if (row.is_sidelist === true) {
    throw new AuthorizationError(
      403,
      "Cannot assign provider to a sidelisted encounter",
    );
  }

  const candidates = await fetchEligiblePhysicians({
    authToken,
    locationId: row.location_id,
    dateOfService: row.date_of_service,
  });

  // "Assign … to me" → authenticated actor only (never name-search "me").
  let resolvedUserId = userId || null;
  let resolvedName = physicianName || null;
  const wantsSelf =
    Boolean(assignToSelf) || isSelfAssigneeToken(physicianName);
  if (wantsSelf) {
    if (!clinicalContext?.actorId) {
      return {
        ok: true,
        noop: true,
        needsClarification: true,
        previewText:
          "I could not resolve the logged-in physician for self-assignment. No chart update was performed.",
      };
    }
    resolvedUserId = String(clinicalContext.actorId);
    resolvedName = null;
  }

  const matched = matchPhysicianAgainstList(candidates, {
    physicianName: resolvedName,
    userId: resolvedUserId,
  });

  if (matched.status === "invalid_id") {
    return {
      ok: true,
      noop: true,
      needsClarification: true,
      previewText: wantsSelf
        ? "You are not in the eligible physician list for this encounter's location, so I cannot assign it to you. " +
          "Ask me to list available physicians.\n" +
          "No chart update has been performed."
        : "That provider ID is not in the eligible physician list for this encounter's location. " +
          "Ask me to list available physicians, then assign by name.\n" +
          "No chart update has been performed.",
    };
  }

  if (matched.status === "none") {
    return {
      ok: true,
      noop: true,
      needsClarification: true,
      previewText: resolvedName
        ? `No eligible physician matched "${resolvedName}" at ${row.location_name || "this location"}. ` +
          "Ask me to list available physicians, or try a fuller name.\n" +
          "No chart update has been performed."
        : 'Which physician should I assign? Reply e.g. "Assign Dr. Smith to this encounter".\n' +
          "No chart update has been performed.",
    };
  }

  if (matched.status === "ambiguous") {
    return {
      ok: true,
      noop: true,
      needsClarification: true,
      matches: matched.matches,
      previewText: formatDisambiguationMessage(
        matched.matches,
        row.location_name,
      ),
    };
  }

  const provider = matched.provider;
  const currentId = row.provider_id ? String(row.provider_id) : null;
  const currentName = currentId
    ? formatProviderDisplayName({
        name: row.provider_name,
        credential: row.provider_credential,
      })
    : null;

  if (currentId && currentId === provider.id) {
    return {
      ok: true,
      noop: true,
      encounterId: String(row.id),
      previewText:
        `Encounter ${row.date_of_service || row.id} is already assigned to ${provider.name}. ` +
        "No change needed.",
      currentProviderId: currentId,
      currentProviderName: currentName,
      targetProviderId: provider.id,
      targetProviderName: provider.name,
    };
  }

  const previewText = [
    "PHYSICIAN ASSIGNMENT",
    `Encounter: ${row.date_of_service || row.id}`,
    `Location: ${row.location_name || "—"}`,
    `Current Physician: ${currentName || "(unassigned)"}`,
    `New Physician: ${provider.name}`,
    `Provider ID: ${provider.id}`,
    "",
    'Reply "confirm" to apply this change, or "cancel" to abort.',
    "No chart update has been performed yet.",
  ].join("\n");

  return {
    ok: true,
    noop: false,
    encounterId: String(row.id),
    currentProviderId: currentId,
    currentProviderName: currentName,
    targetProviderId: provider.id,
    targetProviderName: provider.name,
    locationId: row.location_id ? String(row.location_id) : null,
    locationName: row.location_name || null,
    previewText,
    payload: {
      encounterId: String(row.id),
      userId: provider.id,
      assignType: "doctor",
      physicianName: provider.name,
      previousProviderId: currentId,
    },
  };
}

async function commitEncounterProviderAssignment(
  pool,
  clinicalContext,
  {
    encounterId,
    userId,
    authToken = null,
  } = {},
) {
  await assertCanAssignProvider({ authToken });

  const before = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  if (before.is_sidelist === true) {
    throw new AuthorizationError(
      403,
      "Cannot assign provider to a sidelisted encounter",
    );
  }

  const candidates = await fetchEligiblePhysicians({
    authToken,
    locationId: before.location_id,
    dateOfService: before.date_of_service,
  });
  const matched = matchPhysicianAgainstList(candidates, { userId });
  if (matched.status !== "unique") {
    throw new AuthorizationError(
      403,
      "Selected physician is no longer eligible for this encounter location",
    );
  }
  const provider = matched.provider;

  const {
    writesViaBackend,
    invokeRegisteredBackendMethod,
  } = require("../backendApiClient");

  if (writesViaBackend()) {
    const api = await invokeRegisteredBackendMethod(
      {
        method: "PATCH",
        path: "/patients/encounters/:encounterId/assign-provider",
        body: {
          userId: "uuid",
          assignType: "string",
          discard: "boolean?",
          duplicate_assign: "boolean?",
        },
      },
      {
        encounterId,
        userId: provider.id,
        assignType: "doctor",
      },
      authToken,
    );

    const after = await loadAuthorizedEncounter(
      pool,
      clinicalContext,
      encounterId,
    );
    const afterName = formatProviderDisplayName({
      name: after.provider_name,
      credential: after.provider_credential,
    });
    const backendMsg = String(api.message || "").trim();
    const detailed = `Encounter ${after.date_of_service || after.id} assigned to ${afterName || provider.name}.`;
    return {
      ok: true,
      via: "backend_api",
      encounterId: String(after.id),
      providerId: after.provider_id ? String(after.provider_id) : provider.id,
      providerName: afterName || provider.name,
      backend: api.data || null,
      message:
        !backendMsg || /assigned successfully/i.test(backendMsg)
          ? detailed
          : backendMsg,
    };
  }

  // Local SQL fallback for unit tests only
  const execResult = await pool.execute(
    `
      UPDATE public.encounters
      SET provider_id = ?
      WHERE id = ?
        AND patient_id = ?
      RETURNING id, provider_id, date_of_service
    `,
    [provider.id, encounterId, clinicalContext.patientId],
  );
  const resultRows = Array.isArray(execResult[0])
    ? execResult[0]
    : execResult[0]?.rows || [];
  const result = resultRows[0];
  if (!result) {
    throw new AuthorizationError(404, "Encounter not found");
  }
  await loadAuthorizedEncounter(pool, clinicalContext, encounterId);

  return {
    ok: true,
    via: "local_sql",
    encounterId: String(result.id),
    providerId: String(result.provider_id),
    providerName: provider.name,
    message: `Encounter ${result.date_of_service || result.id} assigned to ${provider.name}.`,
  };
}

module.exports = {
  ASSIGN_METHOD_NAME,
  GET_ASSIGNED_METHOD_NAME,
  LIST_PROVIDERS_METHOD_NAME,
  ASSIGN_PERM_MODULE,
  ASSIGN_PERM_KEY,
  formatProviderDisplayName,
  normalizeNameKey,
  isSelfAssigneeToken,
  isAssignToSelfPhrase,
  extractPhysicianNameHint,
  detectAssignedProviderStatusIntent,
  detectListProvidersIntent,
  detectAssignProviderIntent,
  isDoctorEligibleProvider,
  matchPhysicianAgainstList,
  assertCanAssignProvider,
  fetchEligiblePhysicians,
  getEncounterAssignedProvider,
  listProvidersForAssignment,
  previewEncounterProviderAssignment,
  commitEncounterProviderAssignment,
  hasAssignRoleBypass,
  permissionsAllowAssign,
};
