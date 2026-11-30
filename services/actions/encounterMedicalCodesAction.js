// =====================================================
// READ stored encounter medical codes (ICD-10 / CPT)
// =====================================================
// Reuses GET /coding/:encounterId. Never searches AMA,
// never saves/drafts/bills. Codes come from coding tables.

const { AuthorizationError } = require("../authorizationService");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");
const {
  getMainClinicalNoteForEncounter,
} = require("../clinicalNoteSourceService");

const METHOD_NAME = "get_encounter_medical_codes";
const CODE_FILTER = Object.freeze({
  ALL: "all",
  ICD: "icd",
  CPT: "cpt",
});

function isFinalizedNote(note) {
  if (!note) return false;
  const status = String(note.status || "").trim();
  if (status === "Final") return true;
  return note.isFinalize === true;
}

/**
 * True when the clinician is asking to mutate codes (add/remove/edit).
 * Phase 0: routing only — coding writes are not implemented yet.
 * Must NOT match the read-only get_encounter_medical_codes method.
 */
function isMedicalCodingMutationIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return false;

  const mentionsCodes =
    /\b(icd[\s-]?10|icd[\s-]?11|icd|cpt|hcpcs|medical\s+codes?|diagnosis\s+codes?|procedure\s+codes?|coding)\b/.test(
      lower,
    ) || /\bcodes?\b/.test(lower);

  if (!mentionsCodes) return false;

  const mutationNearCodes =
    /\b(add|remove|delete|drop|insert|attach|update|edit|change|replace)\b.{0,48}\b(icd|cpt|hcpcs|codes?|coding|diagnosis\s+code|procedure\s+code)\b/.test(
      lower,
    ) ||
    /\b(icd|cpt|hcpcs|codes?|coding|diagnosis\s+code|procedure\s+code)\b.{0,48}\b(add|remove|delete|drop|insert|attach|update|edit|change|replace)\b/.test(
      lower,
    );

  if (!mutationNearCodes) return false;

  // "show/list/what codes" without an add/remove verb targeting a code → read
  const clearlyReadOnly =
    /\b(show|list|what|get|retrieve|extract|display|view|tell me)\b/.test(
      lower,
    ) &&
    !/\b(add|remove|delete|drop|insert|attach|update|edit|replace)\s+(an?\s+)?(icd|cpt|hcpcs|code|codes|coding)\b/.test(
      lower,
    );

  return !clearlyReadOnly;
}

/**
 * Detect medical-code retrieval intent.
 * Avoids generic diagnosis questions without code/coding language.
 * Does not match add/remove/update coding requests (writes not routed here).
 */
function detectMedicalCodesIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Add/remove/edit coding must not route to read-only retrieval
  if (isMedicalCodingMutationIntent(lower)) return null;

  const mentionsCodes =
    /\b(icd[\s-]?10|icd[\s-]?11|icd|cpt|hcpcs|medical\s+codes?|diagnosis\s+codes?|procedure\s+codes?|coding\s+codes?)\b/.test(
      lower,
    ) ||
    (/\bcodes?\b/.test(lower) &&
      /\b(extract|show|list|what|get|retrieve|saved|encounter|note)\b/.test(
        lower,
      ));

  if (!mentionsCodes) return null;

  // Pure clinical diagnosis Q without coding language → leave to QA
  if (
    /\b(diagnosis|diagnoses|assessment)\b/.test(lower) &&
    !/\b(icd|cpt|hcpcs|code|codes|coding)\b/.test(lower)
  ) {
    return null;
  }

  const requireFinalNote =
    /\b(final\s+note|finalized\s+note|signed\s+note|finalized\s+documentation)\b/.test(
      lower,
    ) ||
    (/\bextract\b/.test(lower) &&
      /\b(final|signed|finalized)\b/.test(lower));

  let codeFilter = CODE_FILTER.ALL;
  const wantsIcd = /\b(icd[\s-]?10|icd[\s-]?11|icd)\b/.test(lower);
  const wantsCpt = /\b(cpt|hcpcs|procedure\s+codes?)\b/.test(lower);
  const only =
    /\b(only|just)\b/.test(lower) ||
    (/^what\b/.test(lower) && wantsIcd !== wantsCpt);

  if (wantsIcd && !wantsCpt && (only || !/\ball\b/.test(lower))) {
    // "Show me the ICD codes" / "Show only ICD-10"
    if (!/\bcpt\b/.test(lower) && !/\bhcpcs\b/.test(lower)) {
      codeFilter = CODE_FILTER.ICD;
    }
  }
  if (wantsCpt && !wantsIcd) {
    codeFilter = CODE_FILTER.CPT;
  }
  if (/\b(icd|diagnosis\s+codes?).{0,40}\band\b.{0,40}\b(cpt|hcpcs|procedure)/.test(lower) ||
      /\b(cpt|hcpcs).{0,40}\band\b.{0,40}\b(icd|diagnosis)/.test(lower) ||
      /\ball\s+(medical\s+)?codes?\b/.test(lower) ||
      /\b(icd|cpt|hcpcs).{0,20}\band\b.{0,20}\b(icd|cpt|hcpcs)\b/.test(lower)) {
    codeFilter = CODE_FILTER.ALL;
  }

  return {
    action: "get_codes",
    codeFilter,
    requireFinalNote,
  };
}

function pickDescription(row) {
  const short = String(row?.short_description || "").trim();
  const long = String(row?.long_description || "").trim();
  if (short && short.toLowerCase() !== "no description") return short;
  if (long && long.toLowerCase() !== "no description") return long;
  return short || long || "—";
}

function normalizeCodingPayload(apiData) {
  const root = apiData?.data && typeof apiData.data === "object"
    ? apiData.data
    : apiData && typeof apiData === "object"
      ? apiData
      : {};

  const icdCodes = Array.isArray(root.icdCodes)
    ? root.icdCodes
    : Array.isArray(root.icd_codes)
      ? root.icd_codes
      : [];
  const cptCodes = Array.isArray(root.cptCodes)
    ? root.cptCodes
    : Array.isArray(root.cpt_codes)
      ? root.cpt_codes
      : [];
  const session =
    root.session && typeof root.session === "object" ? root.session : null;
  const flags =
    root.flags && typeof root.flags === "object" ? root.flags : null;

  return { session, icdCodes, cptCodes, flags };
}

function formatIcdLines(icdCodes) {
  if (!icdCodes.length) return ["(none)"];
  return icdCodes.map((row, i) => {
    const code = row.icd10_code || row.icd_code || row.code || "—";
    const desc = pickDescription(row);
    const bits = [`${i + 1}. ${code} — ${desc}`];
    if (row.is_primary === true || row.primary === true) {
      bits.push("(primary)");
    }
    if (row.source != null && String(row.source).trim() !== "") {
      bits.push(`[source: ${row.source}]`);
    }
    return bits.join(" ");
  });
}

function formatCptLines(cptCodes) {
  if (!cptCodes.length) return ["(none)"];
  return cptCodes.map((row, i) => {
    const code = row.cpt_code || row.hcpcs_code || row.code || "—";
    const desc = pickDescription(row);
    const bits = [`${i + 1}. ${code} — ${desc}`];
    if (row.modifier != null && String(row.modifier).trim() !== "") {
      bits.push(`mod ${row.modifier}`);
    }
    if (row.quantity != null && Number(row.quantity) !== 1) {
      bits.push(`qty ${row.quantity}`);
    }
    if (row.billing_group != null && String(row.billing_group).trim() !== "") {
      bits.push(`(${row.billing_group})`);
    }
    if (row.source != null && String(row.source).trim() !== "") {
      bits.push(`[source: ${row.source}]`);
    }
    return bits.join(" ");
  });
}

function buildCodesMessage({
  encounterId,
  dateOfService,
  noteStatus,
  requireFinalNote,
  codeFilter,
  icdCodes,
  cptCodes,
  session,
}) {
  const showIcd =
    codeFilter === CODE_FILTER.ALL || codeFilter === CODE_FILTER.ICD;
  const showCpt =
    codeFilter === CODE_FILTER.ALL || codeFilter === CODE_FILTER.CPT;

  const filteredIcd = showIcd ? icdCodes : [];
  const filteredCpt = showCpt ? cptCodes : [];
  const empty =
    (showIcd ? filteredIcd.length === 0 : true) &&
    (showCpt ? filteredCpt.length === 0 : true);

  if (empty) {
    return [
      "No medical codes are currently saved for this encounter.",
      `Encounter: ${dateOfService || encounterId}`,
      noteStatus
        ? `Clinical note status: ${noteStatus}`
        : "Clinical note status: (none found)",
      "These codes are read from the encounter coding tables (not extracted from note text).",
      "No chart update was performed.",
    ].join("\n");
  }

  const lines = [
    "MEDICAL CODES – CURRENT ENCOUNTER",
    `Encounter: ${dateOfService || encounterId}`,
    noteStatus
      ? `Clinical note status: ${noteStatus}`
      : "Clinical note status: (none found)",
    session?.status
      ? `Coding session status: ${session.status}`
      : null,
    requireFinalNote
      ? "Request scoped to final-note wording; codes below are stored coding-table values for this encounter."
      : "Codes below are stored on the encounter coding tables (not extracted from note text).",
    "",
  ].filter((x) => x != null);

  if (showIcd) {
    lines.push("ICD-10 CODES");
    lines.push(...formatIcdLines(filteredIcd));
    lines.push("");
  }
  if (showCpt) {
    lines.push("CPT / HCPCS CODES");
    lines.push(...formatCptLines(filteredCpt));
    lines.push("");
  }

  lines.push("No chart update was performed.");
  return lines.join("\n").trim();
}

async function fetchCodingSessionFromBackend(encounterId, authToken) {
  if (
    process.env.CHATBOT_WRITE_VIA_BACKEND === "0" &&
    typeof global.__CHATBOT_TEST_CODING_SESSION__ === "function"
  ) {
    return global.__CHATBOT_TEST_CODING_SESSION__({ encounterId });
  }

  if (!authToken) {
    throw new AuthorizationError(
      401,
      "Auth token required to retrieve medical codes",
    );
  }

  const { invokeRegisteredBackendMethod } = require("../backendApiClient");
  const api = await invokeRegisteredBackendMethod(
    {
      method: "GET",
      path: "/coding/:encounterId",
      body: {},
    },
    { encounterId },
    authToken,
  );

  return normalizeCodingPayload(api?.data);
}

/**
 * Read stored medical codes for an authorized encounter.
 */
async function getEncounterMedicalCodes(
  pool,
  clinicalContext,
  {
    encounterId,
    codeFilter = CODE_FILTER.ALL,
    requireFinalNote = false,
    authToken = null,
  } = {},
) {
  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  // Note status is informational; coding tables remain authoritative.
  // Soft-fail note lookup so a missing note does not block saved-code reads.
  let note = null;
  try {
    note = await getMainClinicalNoteForEncounter(
      pool,
      clinicalContext,
      encounterId,
    );
  } catch {
    note = null;
  }

  const noteStatus = note?.status || null;
  const finalized = isFinalizedNote(note);

  if (requireFinalNote && !finalized) {
    return {
      ok: true,
      via: "local_read",
      encounterId: String(encounter.id),
      dateOfService: encounter.date_of_service,
      noteStatus,
      isFinalized: false,
      requireFinalNote: true,
      icdCodes: [],
      cptCodes: [],
      message: [
        `No finalized clinical note was found for encounter ${encounter.date_of_service || encounter.id}.`,
        noteStatus
          ? `Current clinical note status: ${noteStatus} (not Final).`
          : "No clinical note is available for this encounter.",
        "I did not retrieve or invent medical codes from another encounter.",
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const coding = await fetchCodingSessionFromBackend(
    String(encounter.id),
    authToken,
  );
  const icdCodes = Array.isArray(coding.icdCodes) ? coding.icdCodes : [];
  const cptCodes = Array.isArray(coding.cptCodes) ? coding.cptCodes : [];
  const filter = Object.values(CODE_FILTER).includes(codeFilter)
    ? codeFilter
    : CODE_FILTER.ALL;

  const message = buildCodesMessage({
    encounterId: String(encounter.id),
    dateOfService: encounter.date_of_service,
    noteStatus,
    requireFinalNote: Boolean(requireFinalNote),
    codeFilter: filter,
    icdCodes,
    cptCodes,
    session: coding.session,
  });

  return {
    ok: true,
    via: coding.session != null || icdCodes.length || cptCodes.length
      ? "backend_api"
      : "backend_api",
    encounterId: String(encounter.id),
    dateOfService: encounter.date_of_service,
    noteStatus,
    isFinalized: finalized,
    requireFinalNote: Boolean(requireFinalNote),
    codeFilter: filter,
    session: coding.session,
    flags: coding.flags,
    icdCodes,
    cptCodes,
    message,
  };
}

module.exports = {
  METHOD_NAME,
  CODE_FILTER,
  isFinalizedNote,
  isMedicalCodingMutationIntent,
  detectMedicalCodesIntent,
  normalizeCodingPayload,
  buildCodesMessage,
  getEncounterMedicalCodes,
  fetchCodingSessionFromBackend,
  formatIcdLines,
  formatCptLines,
  pickDescription,
};
