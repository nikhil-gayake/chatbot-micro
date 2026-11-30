// =====================================================
// BULK MEDICAL CODE RETRIEVAL (Phase 2.4) — READ-ONLY
// =====================================================
// Practice worklist bulk read of saved ICD/CPT codes via
// sequential GET /coding/:encounterId. Reuses
// encounterMedicalCodesAction + Phase 2 collections.
// Never writes, never AMA search, never invents codes.

const { AuthorizationError } = require("../authorizationService");
const { hasAuthorizedPracticeScope } = require("../clinicalContextService");
const {
  loadAuthorizedEncounterInPractice,
  patientContextForEncounter,
} = require("./bulkMarkSeenAction");
const {
  CODE_FILTER,
  isFinalizedNote,
  isMedicalCodingMutationIntent,
  detectMedicalCodesIntent,
  getEncounterMedicalCodes,
  formatIcdLines,
  formatCptLines,
  pickDescription,
} = require("./encounterMedicalCodesAction");
const {
  getPracticeEncounterWorklist,
  detectPracticeWorklistIntent,
  validateWorklistCollection,
  MAX_LIMIT,
  clampLimit,
  clinicTodayYmd,
  SIDELIST_FILTER,
} = require("../practiceWorklistService");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../../utils/patientUtils");

const METHOD_NAME = "bulk_get_encounter_medical_codes";
const BULK_CODES_MAX =
  Number(process.env.CHATBOT_BULK_CODES_MAX) ||
  Number(process.env.CHATBOT_BULK_SEEN_MAX) ||
  Math.min(25, MAX_LIMIT);

const VIEW = Object.freeze({
  LIST: "list",
  MISSING_ICD: "missing_icd",
  MISSING_CPT: "missing_cpt",
  MISSING_ANY: "missing_any",
  COVERAGE: "coverage",
  FREQUENCY: "frequency",
});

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

function hasBulkSignal(lower) {
  return (
    /\b(all|every|these|those|selected|matching|worklist)\b/.test(lower) ||
    /\b(?:first|top)\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(
      lower,
    ) ||
    /\bencounters\b/.test(lower) ||
    /\btoday'?s?\b/.test(lower) ||
    /\bacross\b/.test(lower)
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
  return clampLimit(n, BULK_CODES_MAX);
}

function mentionsCodingLanguage(lower) {
  return (
    /\b(icd[\s-]?10|icd[\s-]?11|icd|cpt|hcpcs|medical\s+codes?|diagnosis\s+codes?|procedure\s+codes?|coding)\b/.test(
      lower,
    ) ||
    (/\bcodes?\b/.test(lower) &&
      /\b(show|list|find|missing|without|coverage|frequent|summarize|compare|saved)\b/.test(
        lower,
      ))
  );
}

/**
 * Practice-level bulk medical-code read intent.
 * Does not match single-encounter reads or coding mutations.
 */
function detectBulkMedicalCodesIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  if (isMedicalCodingMutationIntent(lower)) return null;
  if (!mentionsCodingLanguage(lower)) return null;

  const aggregateAsk =
    /\b(frequent|frequency|most\s+common|summarize|coverage|compare)\b/.test(
      lower,
    );
  if (!hasBulkSignal(lower) && !aggregateAsk) return null;

  // Single-encounter phrasing without bulk → leave to patient-scoped method
  if (
    /\b(this\s+encounter|this\s+patient|the\s+encounter)\b/.test(lower) &&
    !/\b(all|every|today|across|selected|encounters)\b/.test(lower) &&
    !aggregateAsk
  ) {
    return null;
  }

  const single = detectMedicalCodesIntent(prompt);
  // Reuse filter/final-note flags when single detector also matches
  const codeFilter = single?.codeFilter || CODE_FILTER.ALL;
  const requireFinalNote = Boolean(single?.requireFinalNote);

  let view = VIEW.LIST;
  if (
    /\b(without|missing|no)\b.{0,24}\bicd\b/.test(lower) ||
    /\bicd\b.{0,24}\b(missing|without|none)\b/.test(lower)
  ) {
    view = VIEW.MISSING_ICD;
  } else if (
    /\b(without|missing|no)\b.{0,24}\b(cpt|hcpcs)\b/.test(lower) ||
    /\b(cpt|hcpcs)\b.{0,24}\b(missing|without|none)\b/.test(lower)
  ) {
    view = VIEW.MISSING_CPT;
  } else if (
    /\b(without|missing|no)\b.{0,40}\b(medical\s+)?codes?\b/.test(lower) ||
    /\b(no|without|missing)\b.{0,20}\bsaved\b.{0,20}\bcodes?\b/.test(lower) ||
    /\bencounters?\s+without\s+(any\s+)?(saved\s+)?(medical\s+)?codes?\b/.test(
      lower,
    )
  ) {
    view = VIEW.MISSING_ANY;
  } else if (
    /\b(compare|coverage)\b/.test(lower) ||
    /\bicd\b.{0,30}\band\b.{0,30}\bcpt\b.{0,30}\bcoverage\b/.test(lower)
  ) {
    view = VIEW.COVERAGE;
  } else if (
    /\b(frequent|frequency|most\s+common|summarize)\b/.test(lower) ||
    /\bmost\s+frequently\b/.test(lower)
  ) {
    view = VIEW.FREQUENCY;
  }

  const limit = parseFirstN(lower);
  const allMatching =
    /\b(all|every|entire|whole)\b/.test(lower) ||
    /\ball\s+matching\b/.test(lower) ||
    /\bthis\s+worklist\b/.test(lower) ||
    /\bselected\b/.test(lower) ||
    /\btoday'?s?\b/.test(lower) ||
    /\bacross\b/.test(lower);

  const worklistHint = detectPracticeWorklistIntent(lower) || {};
  worklistHint.sidelist =
    worklistHint.sidelist && worklistHint.sidelist !== "any"
      ? worklistHint.sidelist
      : SIDELIST_FILTER.EXCLUDE;
  if (/\btoday\b/.test(lower) && !worklistHint.dos) {
    worklistHint.dos = clinicTodayYmd();
  }
  if (/\bmy\b/.test(lower)) worklistHint.mineOnly = true;

  return {
    action: "bulk_get_codes",
    view,
    codeFilter,
    requireFinalNote,
    allMatching,
    limit,
    worklistHint,
  };
}

async function resolveBulkMedicalCodesTargets({
  pool,
  clinicalContext,
  prompt,
  collectionRef = null,
  sessionEpoch = null,
  intent = null,
} = {}) {
  const detected = intent || detectBulkMedicalCodesIntent(prompt);
  if (!detected) {
    return { ok: false, reason: "not_bulk_codes", message: null };
  }

  let collection = null;
  const validated = validateWorklistCollection({
    collectionRef,
    clinicalContext,
    sessionEpoch,
  });
  if (validated.ok) collection = validated.collectionRef;

  const filters = {
    ...(collection?.filter || detected.worklistHint || {}),
    ...(detected.worklistHint || {}),
    countOnly: false,
  };

  if (detected.limit) {
    filters.limit = detected.limit;
    filters.offset = 0;
  } else if (detected.allMatching) {
    filters.limit = BULK_CODES_MAX;
    filters.offset = 0;
  } else if (collection?.encounterIds?.length) {
    return {
      ok: true,
      source: "collection",
      collection,
      encounterIds: collection.encounterIds.slice(0, BULK_CODES_MAX),
      totalMatching: collection.total,
      capped: collection.encounterIds.length > BULK_CODES_MAX,
      intent: detected,
      needsRefresh: false,
    };
  } else {
    filters.limit = clampLimit(filters.limit || 10, BULK_CODES_MAX);
    filters.offset = 0;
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
      intent: detected,
      needsRefresh: !validated.ok,
      message: worklist.message,
    };
  }

  if (
    worklist.total > BULK_CODES_MAX &&
    detected.allMatching &&
    !detected.limit
  ) {
    return {
      ok: false,
      reason: "batch_limit",
      totalMatching: worklist.total,
      limit: BULK_CODES_MAX,
      collection: worklist.collectionRef,
      intent: detected,
      message: [
        `Found ${worklist.total} matching encounters, which exceeds the safe bulk limit of ${BULK_CODES_MAX}.`,
        "Please narrow the filters (date, unseen, my encounters) or ask for the first N encounters.",
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const ids = (worklist.rows || [])
    .map((r) => r.encounterId)
    .filter(Boolean)
    .slice(0, detected.limit || BULK_CODES_MAX);

  return {
    ok: true,
    source:
      validated.ok && !detected.allMatching
        ? "collection"
        : "worklist_refresh",
    collection: worklist.collectionRef,
    encounterIds: ids,
    totalMatching: worklist.total,
    capped: worklist.total > ids.length,
    intent: detected,
    needsRefresh: !validated.ok,
    rows: worklist.rows,
  };
}

function codeKey(row, kind) {
  if (kind === "icd") {
    return String(row.icd10_code || row.icd_code || row.code || "")
      .trim()
      .toUpperCase();
  }
  return String(row.cpt_code || row.hcpcs_code || row.code || "")
    .trim()
    .toUpperCase();
}

/**
 * Retrieve saved codes for authorized encounters (read-only).
 */
async function retrieveBulkMedicalCodes(
  pool,
  clinicalContext,
  {
    encounterIds = [],
    codeFilter = CODE_FILTER.ALL,
    requireFinalNote = false,
    view = VIEW.LIST,
    authToken = null,
  } = {},
) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  if (ids.length > BULK_CODES_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk medical-code retrieval is limited to ${BULK_CODES_MAX} encounters.`,
    );
  }

  const results = {
    totalRequested: ids.length,
    retrieved: [],
    failed: [],
    withIcd: 0,
    withCpt: 0,
    withoutCodes: 0,
    emptySession: 0,
    finalizedNote: 0,
    draftOrMissingNote: 0,
  };

  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      const patientCtx = patientContextForEncounter(clinicalContext, row);
      const coding = await getEncounterMedicalCodes(pool, patientCtx, {
        encounterId: String(row.id),
        codeFilter: CODE_FILTER.ALL,
        requireFinalNote: false,
        authToken,
      });

      const icdCodes = Array.isArray(coding.icdCodes) ? coding.icdCodes : [];
      const cptCodes = Array.isArray(coding.cptCodes) ? coding.cptCodes : [];
      const hasIcd = icdCodes.length > 0;
      const hasCpt = cptCodes.length > 0;
      const hasAny = hasIcd || hasCpt;
      const dosYmd = normalizeDateToYMD(coding.dateOfService || row.date_of_service);

      const item = {
        encounterId: String(row.id),
        patientId: String(row.patient_id),
        patientName: String(row.patient_name || "").trim() || "Unknown patient",
        mrn: row.mrn == null ? null : String(row.mrn),
        dateOfService: dosYmd,
        dateOfServiceDisplay: dosYmd ? formatDateForDisplay(dosYmd) : null,
        locationName: row.location_name || null,
        noteStatus: coding.noteStatus || null,
        isFinalized: Boolean(coding.isFinalized),
        sessionStatus: coding.session?.status || null,
        hasSession: Boolean(coding.session),
        icdCodes,
        cptCodes,
        hasIcd,
        hasCpt,
        hasAny,
        empty: !hasAny,
      };

      if (requireFinalNote && !item.isFinalized) {
        results.failed.push({
          encounterId: item.encounterId,
          patientName: item.patientName,
          reason: "no_finalized_note",
          noteStatus: item.noteStatus,
        });
        continue;
      }

      results.retrieved.push(item);
      if (hasIcd) results.withIcd += 1;
      if (hasCpt) results.withCpt += 1;
      if (!hasAny) {
        results.withoutCodes += 1;
        if (!item.hasSession) results.emptySession += 1;
      }
      if (item.isFinalized) results.finalizedNote += 1;
      else results.draftOrMissingNote += 1;
    } catch (err) {
      results.failed.push({
        encounterId: String(encounterId),
        reason: err.message || "retrieval_failed",
        status: err.status || 500,
      });
    }
  }

  const message = formatBulkMedicalCodesResult(results, {
    codeFilter,
    view,
    requireFinalNote,
  });

  return {
    ok: results.failed.length === 0 || results.retrieved.length > 0,
    via: "bulk_sequential_read",
    readOnly: true,
    view,
    codeFilter,
    ...results,
    message,
  };
}

function formatBulkMedicalCodesResult(results, { codeFilter, view, requireFinalNote }) {
  const showIcd =
    codeFilter === CODE_FILTER.ALL || codeFilter === CODE_FILTER.ICD;
  const showCpt =
    codeFilter === CODE_FILTER.ALL || codeFilter === CODE_FILTER.CPT;

  const lines = [
    "BULK MEDICAL CODES — RESULT (read-only)",
    `Total encounters requested: ${results.totalRequested}`,
    `Successfully retrieved: ${results.retrieved.length}`,
    `With ICD codes: ${results.withIcd}`,
    `With CPT/HCPCS codes: ${results.withCpt}`,
    `Without saved codes: ${results.withoutCodes}`,
    `Failed retrievals: ${results.failed.length}`,
    `Finalized clinical notes: ${results.finalizedNote}`,
    `Draft / missing clinical notes: ${results.draftOrMissingNote}`,
    requireFinalNote
      ? "Scoped to encounters with a finalized clinical note when required."
      : null,
    "Codes are from encounter coding tables — not extracted from note text, not AMA search.",
    "No chart update was performed.",
    "",
  ].filter((x) => x != null);

  let rows = results.retrieved;
  if (view === VIEW.MISSING_ICD) {
    rows = results.retrieved.filter((r) => !r.hasIcd);
    lines.push(`Encounters missing ICD codes: ${rows.length}`, "");
  } else if (view === VIEW.MISSING_CPT) {
    rows = results.retrieved.filter((r) => !r.hasCpt);
    lines.push(`Encounters missing CPT/HCPCS codes: ${rows.length}`, "");
  } else if (view === VIEW.MISSING_ANY) {
    rows = results.retrieved.filter((r) => !r.hasAny);
    lines.push(`Encounters without any saved codes: ${rows.length}`, "");
  } else if (view === VIEW.COVERAGE) {
    lines.push("COVERAGE SUMMARY");
    lines.push(
      `ICD only: ${results.retrieved.filter((r) => r.hasIcd && !r.hasCpt).length}`,
    );
    lines.push(
      `CPT only: ${results.retrieved.filter((r) => r.hasCpt && !r.hasIcd).length}`,
    );
    lines.push(
      `Both ICD + CPT: ${results.retrieved.filter((r) => r.hasIcd && r.hasCpt).length}`,
    );
    lines.push(
      `Neither: ${results.retrieved.filter((r) => !r.hasAny).length}`,
    );
    lines.push("");
  } else if (view === VIEW.FREQUENCY) {
    const freq = new Map();
    for (const r of results.retrieved) {
      if (showIcd) {
        for (const row of r.icdCodes) {
          const k = codeKey(row, "icd");
          if (!k) continue;
          const prev = freq.get(`ICD:${k}`) || {
            kind: "ICD",
            code: k,
            count: 0,
            desc: pickDescription(row),
          };
          prev.count += 1;
          freq.set(`ICD:${k}`, prev);
        }
      }
      if (showCpt) {
        for (const row of r.cptCodes) {
          const k = codeKey(row, "cpt");
          if (!k) continue;
          const prev = freq.get(`CPT:${k}`) || {
            kind: "CPT/HCPCS",
            code: k,
            count: 0,
            desc: pickDescription(row),
          };
          prev.count += 1;
          freq.set(`CPT:${k}`, prev);
        }
      }
    }
    const top = [...freq.values()]
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
      .slice(0, 15);
    lines.push("MOST FREQUENT SAVED CODES");
    if (!top.length) {
      lines.push("(none)");
    } else {
      top.forEach((t, i) => {
        lines.push(
          `${i + 1}. [${t.kind}] ${t.code} — ${t.desc || "—"} (n=${t.count})`,
        );
      });
    }
    lines.push("");
  }

  if (view !== VIEW.FREQUENCY) {
    lines.push(
      view === VIEW.LIST || view === VIEW.COVERAGE
        ? "Per-encounter codes:"
        : "Matching encounters:",
    );
    if (!rows.length) {
      lines.push("(none)");
    } else {
      rows.forEach((r, i) => {
        const dos = r.dateOfServiceDisplay || r.dateOfService || "—";
        const noteBit = r.isFinalized
          ? `Final note${r.noteStatus ? ` (${r.noteStatus})` : ""}`
          : r.noteStatus
            ? `Note: ${r.noteStatus} (not Final)`
            : "No clinical note";
        lines.push(
          `${i + 1}. Patient: ${r.patientName} | MRN: ${r.mrn || "—"} | DOS: ${dos} | ${noteBit}`,
        );
        lines.push(`   Encounter ID: ${r.encounterId}`);
        if (view === VIEW.LIST || view === VIEW.COVERAGE) {
          if (showIcd) {
            lines.push("   ICD-10:");
            formatIcdLines(r.icdCodes).forEach((l) => lines.push(`      ${l}`));
          }
          if (showCpt) {
            lines.push("   CPT/HCPCS:");
            formatCptLines(r.cptCodes).forEach((l) => lines.push(`      ${l}`));
          }
        } else if (!r.hasAny) {
          lines.push("   Saved codes: (none)");
        } else if (view === VIEW.MISSING_ICD && r.hasCpt) {
          lines.push(`   Has CPT/HCPCS (${r.cptCodes.length}); ICD missing`);
        } else if (view === VIEW.MISSING_CPT && r.hasIcd) {
          lines.push(`   Has ICD (${r.icdCodes.length}); CPT/HCPCS missing`);
        }
      });
    }
  }

  if (results.failed.length) {
    lines.push("", "Failed / skipped:");
    results.failed.forEach((f, i) => {
      lines.push(
        `${i + 1}. ${f.patientName || f.encounterId} — ${f.reason}`,
      );
    });
  }

  return lines.join("\n").trim();
}

async function runBulkMedicalCodes(
  pool,
  clinicalContext,
  {
    prompt,
    collectionRef = null,
    sessionEpoch = null,
    authToken = null,
    intent = null,
  } = {},
) {
  const detected = intent || detectBulkMedicalCodesIntent(prompt);
  if (!detected) {
    return { ok: false, message: null, collectionRef: null };
  }

  const resolved = await resolveBulkMedicalCodesTargets({
    pool,
    clinicalContext,
    prompt,
    collectionRef,
    sessionEpoch,
    intent: detected,
  });

  if (!resolved.ok && resolved.reason === "batch_limit") {
    return {
      ok: false,
      message: resolved.message,
      collectionRef: resolved.collection || null,
    };
  }

  if (!resolved.ok) {
    return {
      ok: false,
      message:
        resolved.message ||
        "Unable to resolve encounters for medical-code retrieval. No chart update was performed.",
      collectionRef: resolved.collection || null,
    };
  }

  if (resolved.empty || !resolved.encounterIds?.length) {
    return {
      ok: true,
      message:
        resolved.message ||
        [
          "No matching encounters found for medical-code retrieval.",
          "No chart update was performed.",
        ].join("\n"),
      collectionRef: resolved.collection || null,
      readOnly: true,
    };
  }

  const refreshNote = resolved.needsRefresh
    ? [
        "Previous worklist collection was missing or expired.",
        "Retrieved a fresh authorized worklist for this read.",
        "",
      ].join("\n")
    : "";

  const result = await retrieveBulkMedicalCodes(pool, clinicalContext, {
    encounterIds: resolved.encounterIds,
    codeFilter: detected.codeFilter,
    requireFinalNote: detected.requireFinalNote,
    view: detected.view,
    authToken,
  });

  return {
    ok: result.ok,
    message: `${refreshNote}${result.message}`,
    collectionRef: resolved.collection || null,
    readOnly: true,
    result,
  };
}

module.exports = {
  METHOD_NAME,
  BULK_CODES_MAX,
  VIEW,
  detectBulkMedicalCodesIntent,
  resolveBulkMedicalCodesTargets,
  retrieveBulkMedicalCodes,
  formatBulkMedicalCodesResult,
  runBulkMedicalCodes,
};
