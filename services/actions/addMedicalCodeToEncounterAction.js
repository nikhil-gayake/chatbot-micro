// =====================================================
// ADD MEDICAL CODE TO ENCOUNTER (Scenario 4.1) — WRITE
// =====================================================
// Confirmed append of ONE ICD or CPT via existing
// POST /coding/:encounterId/save-draft (full-list replace).
// Always GET → merge → save-draft with skip_log:true.
// Never overloads get_encounter_medical_codes.
// Never invents codes from clinical descriptions.

const { createHash } = require("crypto");
const axios = require("axios");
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
  fetchCodingSessionFromBackend,
  isMedicalCodingMutationIntent,
  pickDescription,
} = require("./encounterMedicalCodesAction");
const {
  formatDateForDisplay,
} = require("../../utils/patientUtils");
const { logInfo } = require("../../utils/safeLog");

const METHOD_NAME = "add_medical_code_to_encounter";

const CODE_TYPE = Object.freeze({
  ICD: "ICD",
  CPT: "CPT",
});

/** Verified my-permissions key (PERMISSION_TEMPLATE). */
const CODING_PERM_MODULE = "notes_editor";
const CODING_PERM_KEY = "medical_coding";

/** FE isSuperUser-equivalent bypass (usePermissions.js). */
const CODING_PERM_BYPASS_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "PROVIDER",
  "RESIDENT",
  "NURSE_PRACTITIONER",
  "APP_PROVIDER",
]);

const ICD_MAX = 12;

const CLARIFY_EXACT_CODE =
  "Please provide the exact code and type (for example: Add ICD-10 J18.9 or Add CPT 99223). I will not invent a code from a diagnosis description.";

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
    .replace(/[\s-]+/g, "_")
    .trim();
}

function collectRoles(user) {
  return [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])]
    .map(normalizeRole)
    .filter(Boolean);
}

function hasCodingRoleBypass(user) {
  return collectRoles(user).some((r) => CODING_PERM_BYPASS_ROLES.has(r));
}

function permissionsAllowCodingSave(permissions) {
  const mod = permissions?.[CODING_PERM_MODULE];
  const value = mod?.[CODING_PERM_KEY];
  if (value === true || value === "t" || value === 1 || value === "1") {
    return true;
  }
  // Legacy shape if ever present outside sanitize template
  const legacy = permissions?.Coding?.can_save_as_draft;
  if (legacy === true || legacy === "t" || legacy === 1 || legacy === "1") {
    return true;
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
    const token = String(authToken).replace(/^Bearer\s+/i, "").trim();
    return jwt.verify(token, secret);
  } catch {
    throw new AuthorizationError(401, "Unauthorized");
  }
}

/**
 * Enforce notes_editor.medical_coding (or role bypass).
 * Coding.can_save_as_draft is NOT in my-permissions PERMISSION_TEMPLATE.
 */
async function assertCanSaveCodingDraft({ authToken } = {}) {
  if (process.env.CHATBOT_WRITE_VIA_BACKEND === "0") {
    if (process.env.CHATBOT_TEST_CODING_PERM === "deny") {
      throw new AuthorizationError(
        403,
        "You don't have permission to save medical coding drafts (notes_editor.medical_coding).",
      );
    }
    return { ok: true, via: "test_local" };
  }

  if (process.env.CHATBOT_TEST_CODING_PERM === "deny") {
    throw new AuthorizationError(
      403,
      "You don't have permission to save medical coding drafts (notes_editor.medical_coding).",
    );
  }

  const user = verifyActorFromToken(authToken);
  if (hasCodingRoleBypass(user)) {
    return { ok: true, via: "role_bypass", userId: String(user.id) };
  }

  const { invokeBackendRequest } = require("../backendApiClient");
  const api = await invokeBackendRequest({
    authToken,
    method: "GET",
    path: "/api/user/my-permissions",
  });
  const permissions = api?.data?.data || api?.data || {};
  if (!permissionsAllowCodingSave(permissions)) {
    throw new AuthorizationError(
      403,
      "You don't have permission to save medical coding drafts (notes_editor.medical_coding).",
    );
  }
  return { ok: true, via: "my_permissions", userId: String(user.id) };
}

function normalizeCodeValue(code) {
  return String(code || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

function getIcdCode(row) {
  return normalizeCodeValue(
    row?.icd10_code || row?.icd_code || row?.code || "",
  );
}

function getCptCode(row) {
  return normalizeCodeValue(
    row?.cpt_code || row?.hcpcs_code || row?.code || "",
  );
}

function getBackendCodeSource(source) {
  const normalizedSource = String(source || "").toLowerCase();
  return normalizedSource === "manual" ||
    normalizedSource === "prediction" ||
    normalizedSource === "favourite" ||
    normalizedSource === "chatbot"
    ? normalizedSource === "chatbot"
      ? "manual"
      : normalizedSource
    : "manual";
}

function meaningfulDescription(...values) {
  for (const v of values) {
    const s = String(v || "").trim();
    if (s && s.toLowerCase() !== "no description" && s !== "—") return s;
  }
  return "";
}

/**
 * Detect add-one-code intent. Requires exact code + ICD|CPT type.
 * Remove/edit/replace stay out. Diagnosis-only → askExactCode.
 */
function detectAddMedicalCodeIntent(prompt) {
  const raw = String(prompt || "").trim();
  const lower = raw.toLowerCase();
  if (!lower) return null;

  // Remove / edit / replace / delete — out of scope for this method
  if (
    /\b(remove|delete|drop|edit|change|replace|update)\b.{0,48}\b(icd|cpt|hcpcs|codes?|coding|diagnosis\s+code|procedure\s+code)\b/.test(
      lower,
    ) ||
    /\b(icd|cpt|hcpcs|codes?|coding)\b.{0,48}\b(remove|delete|drop|edit|change|replace|update)\b/.test(
      lower,
    )
  ) {
    return null;
  }

  // Pure read — leave to Scenario 5
  if (
    /\b(show|list|what|get|retrieve|display|view|tell me)\b/.test(lower) &&
    !/\b(add|insert|attach)\b/.test(lower)
  ) {
    return null;
  }

  const wantsAdd =
    /\b(add|insert|attach)\b/.test(lower) &&
    /\b(icd[\s-]?10|icd[\s-]?11|icd|cpt|hcpcs|medical\s+codes?|diagnosis\s+codes?|procedure\s+codes?|coding|codes?)\b/.test(
      lower,
    );

  if (!wantsAdd && !isMedicalCodingMutationIntent(lower)) {
    return null;
  }
  if (!wantsAdd) return null;

  let codeType = null;
  if (/\b(icd[\s-]?10|icd[\s-]?11|icd)\b/.test(lower)) {
    codeType = CODE_TYPE.ICD;
  } else if (/\b(cpt|hcpcs)\b/.test(lower)) {
    codeType = CODE_TYPE.CPT;
  }

  // Exact ICD pattern (e.g. J18.9, E11.9, I10)
  const icdMatch = raw.match(
    /\b([A-TV-Z][0-9][0-9A-Z](?:\.[0-9A-Z]{1,4})?)\b/i,
  );
  // Exact CPT / HCPCS (5-digit or letter+4)
  const cptMatch = raw.match(/\b([0-9]{5}|[A-Z][0-9]{4})\b/i);

  let code = null;
  if (codeType === CODE_TYPE.ICD && icdMatch) {
    code = normalizeCodeValue(icdMatch[1]);
  } else if (codeType === CODE_TYPE.CPT && cptMatch) {
    code = normalizeCodeValue(cptMatch[1]);
  } else if (!codeType && icdMatch && !cptMatch) {
    codeType = CODE_TYPE.ICD;
    code = normalizeCodeValue(icdMatch[1]);
  } else if (!codeType && cptMatch && !icdMatch) {
    codeType = CODE_TYPE.CPT;
    code = normalizeCodeValue(cptMatch[1]);
  } else if (icdMatch && cptMatch) {
    // Ambiguous both — prefer typed keyword
    if (codeType === CODE_TYPE.ICD) code = normalizeCodeValue(icdMatch[1]);
    else if (codeType === CODE_TYPE.CPT) code = normalizeCodeValue(cptMatch[1]);
  }

  const asSecondary =
    /\b(secondary|non[\s-]?primary)\b/.test(lower) ||
    /\bas\s+a\s+secondary\b/.test(lower);

  if (!codeType || !code) {
    return {
      matched: false,
      askExactCode: true,
      clarification: CLARIFY_EXACT_CODE,
      codeType: codeType || null,
      code: code || null,
    };
  }

  return {
    matched: true,
    codeType,
    code,
    asSecondary: Boolean(asSecondary) && codeType === CODE_TYPE.ICD,
  };
}

function detectAmbiguousAddMedicalCode(prompt) {
  const hit = detectAddMedicalCodeIntent(prompt);
  if (hit?.askExactCode) {
    return {
      ambiguous: true,
      clarification: hit.clarification || CLARIFY_EXACT_CODE,
    };
  }
  return null;
}

function getAmaBaseUrl() {
  const raw =
    process.env.AMA_MICROSERVICE_URL ||
    process.env.AMA_BASE_URL ||
    process.env.VITE_AMA_BASE_URL ||
    "";
  return String(raw).trim().replace(/\/+$/, "");
}

function extractCatalogRows(responseData) {
  if (Array.isArray(responseData?.data?.data)) return responseData.data.data;
  if (Array.isArray(responseData?.data)) return responseData.data;
  if (Array.isArray(responseData)) return responseData;
  return [];
}

function rowCatalogCode(row, codeType) {
  if (codeType === CODE_TYPE.ICD) {
    return normalizeCodeValue(
      row?.icd10_code || row?.code || row?.icd_code || row?.name || "",
    );
  }
  return normalizeCodeValue(
    row?.cpt_code ||
      row?.hcpcs_code ||
      row?.code ||
      row?.name ||
      "",
  );
}

/**
 * Validate clinician-supplied code against AMA catalog (exact match required).
 */
async function validateCodeInCatalog({ codeType, code } = {}) {
  const normalized = normalizeCodeValue(code);
  if (!normalized) {
    throw new AuthorizationError(400, "An exact medical code is required.");
  }
  if (codeType !== CODE_TYPE.ICD && codeType !== CODE_TYPE.CPT) {
    throw new AuthorizationError(
      400,
      "Unsupported code type. Use ICD or CPT.",
    );
  }

  if (
    process.env.CHATBOT_WRITE_VIA_BACKEND === "0" &&
    typeof global.__CHATBOT_TEST_AMA_LOOKUP__ === "function"
  ) {
    const stub = await global.__CHATBOT_TEST_AMA_LOOKUP__({
      codeType,
      code: normalized,
    });
    if (!stub?.ok) {
      throw new AuthorizationError(
        stub?.status || 400,
        stub?.message ||
          `Code ${normalized} was not found as an exact match in the AMA catalog.`,
      );
    }
    return {
      code: normalized,
      codeType,
      shortDescription: stub.shortDescription || "",
      longDescription: stub.longDescription || "",
      via: "test_stub",
    };
  }

  const base = getAmaBaseUrl();
  if (!base) {
    throw new AuthorizationError(
      503,
      "AMA catalog is not configured (set AMA_MICROSERVICE_URL). I cannot validate medical codes without the catalog.",
    );
  }

  const path = codeType === CODE_TYPE.ICD ? "/icd/search" : "/cpt/search";
  let response;
  try {
    response = await axios.get(`${base}${path}`, {
      params: { search: normalized },
      timeout: Number(process.env.AMA_TIMEOUT_MS) || 15000,
      validateStatus: () => true,
    });
  } catch (err) {
    throw new AuthorizationError(
      502,
      "AMA catalog is unavailable. Medical code was not added.",
    );
  }

  if (response.status < 200 || response.status >= 300) {
    throw new AuthorizationError(
      502,
      "AMA catalog lookup failed. Medical code was not added.",
    );
  }

  const rows = extractCatalogRows(response.data);
  const exact = rows.filter(
    (row) => rowCatalogCode(row, codeType) === normalized,
  );
  if (exact.length === 0) {
    throw new AuthorizationError(
      400,
      `Code ${normalized} was not found as an exact match in the AMA catalog. No chart update was proposed.`,
    );
  }
  if (exact.length > 1) {
    throw new AuthorizationError(
      400,
      `Code ${normalized} matched multiple AMA catalog rows. Please confirm the exact code with your coding team. No chart update was proposed.`,
    );
  }

  const hit = exact[0];
  return {
    code: normalized,
    codeType,
    shortDescription: meaningfulDescription(
      hit.short_description,
      hit.short_desc,
      hit.description,
      hit.desc,
      pickDescription(hit),
    ),
    longDescription: meaningfulDescription(
      hit.long_description,
      hit.long_desc,
      hit.consumer_description,
    ),
    via: "ama_catalog",
  };
}

async function loadEncounterServiceMappings(pool, encounterId) {
  if (
    process.env.CHATBOT_WRITE_VIA_BACKEND === "0" &&
    typeof global.__CHATBOT_TEST_CODING_SERVICES__ === "function"
  ) {
    const rows = await global.__CHATBOT_TEST_CODING_SERVICES__({ encounterId });
    return Array.isArray(rows) ? rows : [];
  }

  if (!pool?.execute) {
    throw new AuthorizationError(
      500,
      "Unable to load encounter service mappings for safe save-draft merge.",
    );
  }

  const [rows] = await pool.execute(
    `
      SELECT service_id, cpt_code
      FROM public.encounter_service_mapping
      WHERE encounter_id = ?
      ORDER BY service_id ASC
    `,
    [encounterId],
  );
  return (rows || []).map((r) => ({
    id: r.service_id,
    cpt_code: r.cpt_code,
  }));
}

function codingStateFingerprint({
  encounterId,
  icdCodes,
  cptCodes,
  flags,
  remarks,
  services,
  proposed,
}) {
  const icdPart = (icdCodes || [])
    .map(
      (r, i) =>
        `${getIcdCode(r)}|${r.is_primary === true || r.primary === true ? 1 : 0}|${r.sort_order ?? i}|${getBackendCodeSource(r.source)}`,
    )
    .join(";");
  const cptPart = (cptCodes || [])
    .map(
      (r) =>
        `${getCptCode(r)}|${r.modifier || ""}|${r.quantity ?? 1}|${r.billing_group || r.map || ""}|${r.do_not_bill ? 1 : 0}|${r.mark_no_show ? 1 : 0}`,
    )
    .join(";");
  const svcPart = (services || [])
    .map((s) => `${s.id || s.service_id}|${s.cpt_code || ""}`)
    .join(";");
  const flagPart = [
    flags?.doNotBill ? 1 : 0,
    flags?.markNoShow ? 1 : 0,
    flags?.residentTeaching || flags?.isResidentTeaching ? 1 : 0,
    flags?.sharedVisit || flags?.isSharedVisit ? 1 : 0,
    String(remarks || ""),
  ].join("|");
  const proposedPart = `${proposed?.codeType || ""}:${proposed?.code || ""}:${proposed?.asSecondary ? 1 : 0}`;
  return createHash("sha256")
    .update(
      [
        String(encounterId),
        icdPart,
        cptPart,
        svcPart,
        flagPart,
        proposedPart,
      ].join("||"),
    )
    .digest("hex")
    .slice(0, 32);
}

function mapExistingIcdsToSavePayload(icdCodes) {
  return (icdCodes || []).map((item, index) => {
    const code = getIcdCode(item);
    const shortDesc =
      meaningfulDescription(
        item.short_description,
        item.short_desc,
        item.desc,
        pickDescription(item),
      ) || null;
    const longDesc =
      meaningfulDescription(
        item.long_description,
        item.long_desc,
      ) || null;
    return {
      code,
      short_desc: shortDesc,
      short_description: shortDesc,
      long_desc: longDesc,
      long_description: longDesc,
      primary: item.is_primary === true || item.primary === true,
      source: getBackendCodeSource(item.source),
      category: item.category || item.map || "",
      type: item.type || "",
      _sort: item.sort_order ?? index,
    };
  });
}

function mapExistingCptsToSavePayload(cptCodes) {
  return (cptCodes || []).map((row) => {
    const code = getCptCode(row);
    const shortDesc =
      meaningfulDescription(
        row.short_description,
        row.short_desc,
        row.desc,
        pickDescription(row),
      ) || null;
    const longDesc =
      meaningfulDescription(row.long_description, row.long_desc) || null;
    const billingGroup = row.billing_group || row.map || row.category || "";
    return {
      code,
      short_desc: shortDesc,
      short_description: shortDesc,
      long_desc: longDesc,
      long_description: longDesc,
      cpt_code: row.type === "HCPCS" ? null : code,
      modifier: row.modifier || "",
      map: billingGroup,
      category: row.category || billingGroup,
      type: row.type || (row.hcpcs_code ? "HCPCS" : "CPT"),
      source: getBackendCodeSource(row.source),
      quantity: row.quantity ?? 1,
    };
  });
}

function resolveSessionFlags(coding) {
  const flags = coding?.flags || {};
  const session = coding?.session || {};
  return {
    doNotBill: Boolean(flags.doNotBill),
    markNoShow: Boolean(flags.markNoShow),
    isResidentTeaching: Boolean(
      flags.residentTeaching ??
        session.is_resident_teaching ??
        false,
    ),
    isSharedVisit: Boolean(
      flags.sharedVisit ?? session.is_shared_visit ?? false,
    ),
    remarks:
      session.remarks != null && String(session.remarks).trim() !== ""
        ? session.remarks
        : null,
    sentForBilling: session.sent_for_billing === true,
  };
}

function assertNotBilled(sessionFlags) {
  if (sessionFlags.sentForBilling) {
    throw new AuthorizationError(
      400,
      "This encounter coding session was already sent for billing. Medical codes cannot be changed.",
    );
  }
}

function findDuplicate(codeType, code, icdCodes, cptCodes) {
  const normalized = normalizeCodeValue(code);
  if (codeType === CODE_TYPE.ICD) {
    return (icdCodes || []).some((r) => getIcdCode(r) === normalized);
  }
  return (cptCodes || []).some((r) => getCptCode(r) === normalized);
}

/**
 * Build full save-draft payload: existing lists + one new code.
 */
function buildMergedSaveDraftPayload({
  coding,
  services,
  catalogHit,
  asSecondary = false,
}) {
  const sessionFlags = resolveSessionFlags(coding);
  assertNotBilled(sessionFlags);

  const existingIcd = mapExistingIcdsToSavePayload(coding.icdCodes || []);
  const existingCpt = mapExistingCptsToSavePayload(coding.cptCodes || []);
  const codeType = catalogHit.codeType;
  const code = catalogHit.code;

  if (findDuplicate(codeType, code, coding.icdCodes, coding.cptCodes)) {
    const err = new AuthorizationError(
      409,
      "This code is already present in this encounter.",
    );
    err.duplicate = true;
    throw err;
  }

  let icdCodes = existingIcd.map(({ _sort, ...rest }) => rest);
  let cptCodes = existingCpt;

  if (codeType === CODE_TYPE.ICD) {
    if (icdCodes.length >= ICD_MAX) {
      throw new AuthorizationError(
        400,
        `This encounter already has the maximum of ${ICD_MAX} ICD codes.`,
      );
    }
    // Empty list: first ICD is primary (FE behavior) unless user asked secondary.
    // Non-empty: always append non-primary — never silently replace existing primary.
    const newIcd = {
      code,
      short_desc: catalogHit.shortDescription || null,
      short_description: catalogHit.shortDescription || null,
      long_desc: catalogHit.longDescription || null,
      long_description: catalogHit.longDescription || null,
      primary: icdCodes.length === 0 ? !asSecondary : false,
      source: "manual",
      category: "",
      type: "",
    };
    icdCodes = [...icdCodes, newIcd];
  } else {
    const newCpt = {
      code,
      short_desc: catalogHit.shortDescription || null,
      short_description: catalogHit.shortDescription || null,
      long_desc: catalogHit.longDescription || null,
      long_description: catalogHit.longDescription || null,
      cpt_code: code,
      modifier: "",
      map: "",
      category: "",
      type: "CPT",
      source: "manual",
      quantity: 1,
    };
    cptCodes = [...cptCodes, newCpt];
  }

  const servicePayload = (services || []).map((s) => ({
    id: s.id || s.service_id,
    cpt_code: s.cpt_code,
  }));

  return {
    icdCodes,
    cptCodes,
    doNotBill: sessionFlags.doNotBill,
    markNoShow: sessionFlags.markNoShow,
    isResidentTeaching: sessionFlags.isResidentTeaching,
    isSharedVisit: sessionFlags.isSharedVisit,
    remarks: sessionFlags.remarks,
    services: servicePayload,
    skip_log: true,
  };
}

function buildPreviewText({
  encounter,
  codeType,
  code,
  catalogHit,
  beforeIcd,
  beforeCpt,
  afterPayload,
  asSecondary,
}) {
  const dos = formatDateForDisplay(encounter.date_of_service) || "—";
  const beforeIcdLines = (beforeIcd || []).length
    ? beforeIcd.map(
        (r, i) =>
          `  ${i + 1}. ${getIcdCode(r)}${r.is_primary || r.primary ? " (primary)" : ""}`,
      )
    : ["  (none)"];
  const beforeCptLines = (beforeCpt || []).length
    ? beforeCpt.map((r, i) => `  ${i + 1}. ${getCptCode(r)}`)
    : ["  (none)"];
  const afterIcd = afterPayload.icdCodes || [];
  const afterCpt = afterPayload.cptCodes || [];
  const afterIcdLines = afterIcd.length
    ? afterIcd.map(
        (r, i) =>
          `  ${i + 1}. ${r.code}${r.primary ? " (primary)" : ""}`,
      )
    : ["  (none)"];
  const afterCptLines = afterCpt.length
    ? afterCpt.map((r, i) => `  ${i + 1}. ${r.code}`)
    : ["  (none)"];

  return [
    "ADD MEDICAL CODE — PREVIEW (confirmation required)",
    `Encounter: ${dos}`,
    `Encounter ID: ${encounter.id}`,
    `Proposed: add ${codeType} ${code}${asSecondary ? " as secondary diagnosis" : ""}`,
    catalogHit.shortDescription
      ? `Catalog description: ${catalogHit.shortDescription}`
      : null,
    "",
    "BEFORE — ICD:",
    ...beforeIcdLines,
    "BEFORE — CPT:",
    ...beforeCptLines,
    "",
    "AFTER — ICD:",
    ...afterIcdLines,
    "AFTER — CPT:",
    ...afterCptLines,
    "",
    "Existing codes, primary diagnosis, CPT modifiers/quantities, session flags, remarks, and service mappings are preserved.",
    "Save uses POST /coding/:encounterId/save-draft with the FULL merged lists and skip_log:true (no provider seen/sign side effects).",
    "Send-for-billing and delete-session are NOT called.",
    "",
    'Reply "confirm" to save this draft, or "cancel" to abort.',
    "No chart update has been performed yet.",
  ]
    .filter((x) => x != null)
    .join("\n");
}

async function previewAddMedicalCodeToEncounter(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertCanSaveCodingDraft({ authToken: args.authToken || null });

  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const codeType = String(args.codeType || "")
    .trim()
    .toUpperCase();
  const code = normalizeCodeValue(args.code);
  if (codeType !== CODE_TYPE.ICD && codeType !== CODE_TYPE.CPT) {
    throw new AuthorizationError(400, "Unsupported code type. Use ICD or CPT.");
  }
  if (!code) {
    throw new AuthorizationError(400, CLARIFY_EXACT_CODE);
  }

  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  const catalogHit = await validateCodeInCatalog({ codeType, code });

  const coding = await fetchCodingSessionFromBackend(
    String(encounter.id),
    args.authToken || null,
  );
  const sessionFlags = resolveSessionFlags(coding);
  assertNotBilled(sessionFlags);

  if (
    findDuplicate(codeType, code, coding.icdCodes, coding.cptCodes)
  ) {
    return {
      ok: true,
      noop: true,
      encounterId: String(encounter.id),
      previewText: [
        "This code is already present in this encounter.",
        `Code: ${codeType} ${code}`,
        "I did not propose a save-draft (avoids duplicate insertion).",
        "No chart update was performed.",
      ].join("\n"),
      payload: {
        methodName: METHOD_NAME,
        encounterId: String(encounter.id),
        codeType,
        code,
        alreadyPresent: true,
      },
    };
  }

  const services = await loadEncounterServiceMappings(
    pool,
    String(encounter.id),
  );

  const asSecondary = Boolean(args.asSecondary) && codeType === CODE_TYPE.ICD;
  const savePayload = buildMergedSaveDraftPayload({
    coding,
    services,
    catalogHit,
    asSecondary,
  });

  const fingerprint = codingStateFingerprint({
    encounterId: String(encounter.id),
    icdCodes: coding.icdCodes || [],
    cptCodes: coding.cptCodes || [],
    flags: {
      doNotBill: sessionFlags.doNotBill,
      markNoShow: sessionFlags.markNoShow,
      residentTeaching: sessionFlags.isResidentTeaching,
      sharedVisit: sessionFlags.isSharedVisit,
    },
    remarks: sessionFlags.remarks,
    services,
    proposed: { codeType, code, asSecondary },
  });

  const previewText = buildPreviewText({
    encounter,
    codeType,
    code,
    catalogHit,
    beforeIcd: coding.icdCodes || [],
    beforeCpt: coding.cptCodes || [],
    afterPayload: savePayload,
    asSecondary,
  });

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    codeType,
    code,
    asSecondary,
    shortDescription: catalogHit.shortDescription || "",
    longDescription: catalogHit.longDescription || "",
    sourceFingerprint: fingerprint,
    patientId: String(encounter.patient_id),
    practiceId: String(clinicalContext.practiceId),
    // Stashed merge snapshot for commit rebuild identity (not sent to backend as-is)
    _previewIcdCount: (coding.icdCodes || []).length,
    _previewCptCount: (coding.cptCodes || []).length,
  };

  logInfo("addMedicalCode.preview", {
    encounterId: String(encounter.id),
    codeType,
    // no PHI / descriptions in logs
    sourceFingerprint: fingerprint,
  });

  return {
    ok: true,
    noop: false,
    encounterId: String(encounter.id),
    previewText,
    payload,
    // Not stored on gateway unless in payload — keep on preview for tests
    _savePayloadPreview: savePayload,
  };
}

async function assertAddMedicalCodeStillValid(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertCanSaveCodingDraft({ authToken: args.authToken || null });

  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  const codeType = String(args.codeType || "")
    .trim()
    .toUpperCase();
  const code = normalizeCodeValue(args.code);
  if (codeType !== CODE_TYPE.ICD && codeType !== CODE_TYPE.CPT) {
    throw new AuthorizationError(400, "Unsupported code type. Use ICD or CPT.");
  }
  if (!code) {
    throw new AuthorizationError(400, "An exact medical code is required.");
  }

  const coding = await fetchCodingSessionFromBackend(
    String(encounter.id),
    args.authToken || null,
  );
  const sessionFlags = resolveSessionFlags(coding);
  assertNotBilled(sessionFlags);

  if (findDuplicate(codeType, code, coding.icdCodes, coding.cptCodes)) {
    throw new AuthorizationError(
      409,
      "This code is already present in this encounter. Confirm was rejected to avoid a duplicate insert. No chart update was performed.",
    );
  }

  const services = await loadEncounterServiceMappings(
    pool,
    String(encounter.id),
  );

  const asSecondary = Boolean(args.asSecondary) && codeType === CODE_TYPE.ICD;
  const fingerprint = codingStateFingerprint({
    encounterId: String(encounter.id),
    icdCodes: coding.icdCodes || [],
    cptCodes: coding.cptCodes || [],
    flags: {
      doNotBill: sessionFlags.doNotBill,
      markNoShow: sessionFlags.markNoShow,
      residentTeaching: sessionFlags.isResidentTeaching,
      sharedVisit: sessionFlags.isSharedVisit,
    },
    remarks: sessionFlags.remarks,
    services,
    proposed: { codeType, code, asSecondary },
  });

  if (
    args.sourceFingerprint &&
    fingerprint !== String(args.sourceFingerprint)
  ) {
    throw new AuthorizationError(
      409,
      "Coding state changed since preview (stale). Confirm was rejected — refresh codes and try again. No chart update was performed.",
    );
  }

  // Re-validate catalog on commit (no invent)
  const catalogHit = await validateCodeInCatalog({ codeType, code });
  const savePayload = buildMergedSaveDraftPayload({
    coding,
    services,
    catalogHit,
    asSecondary,
  });

  args.encounterId = String(encounter.id);
  args._saveDraftBody = savePayload;
  return { encounter, coding, savePayload, catalogHit };
}

/**
 * Mutate args into save-draft HTTP body (path uses :encounterId).
 * Extra __chatbot* keys are ignored by codingController destructure.
 */
function applySaveDraftBackendArgs(args) {
  const body = args._saveDraftBody;
  if (!body || typeof body !== "object") {
    throw new AuthorizationError(
      500,
      "Internal save-draft payload missing after revalidation.",
    );
  }
  if (body.skip_log !== true) {
    throw new AuthorizationError(
      500,
      "Refusing save-draft without skip_log:true (provider side-effect guard).",
    );
  }

  const encounterId = args.encounterId;
  const codeType = String(args.codeType || "").toUpperCase();
  const code = normalizeCodeValue(args.code);
  // Clear then set allow-listed body keys
  for (const key of Object.keys(args)) {
    delete args[key];
  }
  args.encounterId = String(encounterId);
  args.icdCodes = body.icdCodes;
  args.cptCodes = body.cptCodes;
  args.doNotBill = body.doNotBill;
  args.markNoShow = body.markNoShow;
  args.isResidentTeaching = body.isResidentTeaching;
  args.isSharedVisit = body.isSharedVisit;
  args.remarks = body.remarks;
  args.services = body.services;
  args.skip_log = true;
  args.__chatbotCodeType = codeType;
  args.__chatbotCode = code;
  return args;
}

async function commitAddMedicalCodeLocal(
  pool,
  clinicalContext,
  args = {},
) {
  const { encounter, savePayload } = await assertAddMedicalCodeStillValid(
    pool,
    clinicalContext,
    args,
  );

  if (typeof pool?.__onSaveCodingDraft === "function") {
    const result = await pool.__onSaveCodingDraft({
      encounterId: String(encounter.id),
      body: { ...savePayload, skip_log: true },
    });
    if (result?.error) {
      throw new AuthorizationError(
        result.status || 400,
        result.message || "Save coding draft failed",
      );
    }
    return formatAddSuccess(clinicalContext, {
      encounterId: String(encounter.id),
      codeType: args.codeType,
      code: args.code,
      savePayload,
      via: "local_stub",
      skip_log: true,
      providerSideEffects: false,
    });
  }

  throw new AuthorizationError(
    500,
    "Local coding save stub is not configured (set CHATBOT_WRITE_VIA_BACKEND=1 for live API).",
  );
}

function formatAddSuccess(clinicalContext, {
  encounterId,
  codeType,
  code,
  savePayload,
  via,
  api = null,
}) {
  const icdCount = savePayload?.icdCodes?.length || 0;
  const cptCount = savePayload?.cptCodes?.length || 0;
  return {
    ok: true,
    via,
    encounterId: String(encounterId),
    codeType: String(codeType || "").toUpperCase(),
    code: normalizeCodeValue(code),
    skip_log: true,
    providerSideEffects: false,
    icdCount,
    cptCount,
    message: [
      api?.data?.message ||
        api?.message ||
        "Medical code draft saved successfully.",
      `Added ${String(codeType || "").toUpperCase()} ${normalizeCodeValue(code)}.`,
      `Encounter now has ${icdCount} ICD and ${cptCount} CPT code(s).`,
      "skip_log:true was sent — provider seen/sign side effects were not triggered by this chatbot write.",
      "Existing codes were preserved (full-list merge).",
    ].join("\n"),
    refresh: {
      type: "encounter_medical_code_added",
      encounterId: String(encounterId),
      patientId: String(clinicalContext.patientId),
      practiceId: String(clinicalContext.practiceId),
      codeType: String(codeType || "").toUpperCase(),
      code: normalizeCodeValue(code),
    },
    backend: api?.data || null,
  };
}

module.exports = {
  METHOD_NAME,
  CODE_TYPE,
  CODING_PERM_MODULE,
  CODING_PERM_KEY,
  CLARIFY_EXACT_CODE,
  ICD_MAX,
  detectAddMedicalCodeIntent,
  detectAmbiguousAddMedicalCode,
  permissionsAllowCodingSave,
  assertCanSaveCodingDraft,
  validateCodeInCatalog,
  normalizeCodeValue,
  getIcdCode,
  getCptCode,
  codingStateFingerprint,
  buildMergedSaveDraftPayload,
  loadEncounterServiceMappings,
  resolveSessionFlags,
  previewAddMedicalCodeToEncounter,
  assertAddMedicalCodeStillValid,
  applySaveDraftBackendArgs,
  commitAddMedicalCodeLocal,
  formatAddSuccess,
  resolveEncounterTargetForWrite,
};
