// =====================================================
// CLINICAL SUMMARY EXTRACTION (Phase 2.5) — READ-ONLY
// =====================================================
// Extract medications, labs, imaging, diagnoses, procedures,
// referrals, and follow-up from authorized summarized notes.
// Reuses clinicalNoteSourceService + clinicalFactReader.
// Direct summary retrieval for exhaustive extraction.
// Never writes chart / orders / prescriptions. Never invents facts.

const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
  hasAuthorizedPracticeScope,
} = require("../clinicalContextService");
const {
  getMainClinicalNoteForEncounter,
} = require("../clinicalNoteSourceService");
const {
  CATEGORY,
  ALL_CATEGORIES,
  extractStructuredFactsFromText,
  getDocumentedMedications,
  getDocumentedDiagnoses,
} = require("../clinicalFactReader");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");
const {
  loadAuthorizedEncounterInPractice,
  patientContextForEncounter,
} = require("./bulkMarkSeenAction");
const {
  resolveEncounterTargetForWrite,
} = require("./clinicalNoteDraftAction");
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
const { isFinalizedNote } = require("./encounterMedicalCodesAction");

const METHOD_NAME = "extract_clinical_facts_from_summaries";
const BULK_METHOD_NAME = "bulk_extract_clinical_facts_from_summaries";

const BULK_EXTRACT_MAX =
  Number(process.env.CHATBOT_BULK_EXTRACT_MAX) ||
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
  return clampLimit(n, BULK_EXTRACT_MAX);
}

function isChartWriteIntent(lower) {
  return (
    /\b(order|prescribe|start|add|remove|save|update|modify|sign|bill|send\s+for\s+billing)\b/.test(
      lower,
    ) &&
    /\b(medication|med|lab|imaging|prescription|order|diagnosis|note)\b/.test(
      lower,
    ) &&
    !/\b(extract|show|list|find|mention|compare|what|which|display)\b/.test(
      lower,
    )
  );
}

function isCodingExtractionIntent(lower) {
  return (
    /\b(icd|cpt|hcpcs|medical\s+codes?|coding\s+session)\b/.test(lower) &&
    !/\b(medications?|labs?|imaging|referral|follow[\s-]?up)\b/.test(lower)
  );
}

function parseCategories(lower) {
  const cats = [];
  if (/\b(medications?|meds|drug|drugs|rx)\b/.test(lower)) {
    cats.push(CATEGORY.MEDICATIONS);
  }
  if (/\b(labs?|laboratory|lab\s+tests?|lab\s+results?)\b/.test(lower)) {
    cats.push(CATEGORY.LABORATORY);
  }
  if (/\b(imaging|radiology|x[\s-]?ray|ct|mri|ultrasound)\b/.test(lower)) {
    cats.push(CATEGORY.IMAGING);
  }
  if (/\b(diagnos[ei]s|diagnoses|assessment|problem\s+list|impression)\b/.test(lower)) {
    cats.push(CATEGORY.DIAGNOSES);
  }
  if (/\b(procedures?|interventions?)\b/.test(lower)) {
    cats.push(CATEGORY.PROCEDURES);
  }
  if (/\b(referrals?|consults?|consultations?)\b/.test(lower)) {
    cats.push(CATEGORY.REFERRALS);
  }
  if (/\b(follow[\s-]?ups?|return\s+precautions?|disposition)\b/.test(lower)) {
    cats.push(CATEGORY.FOLLOW_UP);
  }
  if (
    /\b(all\s+(available\s+)?clinical\s+information|all\s+clinical\s+facts|everything|full\s+extract)\b/.test(
      lower,
    ) ||
    (/\bextract\b/.test(lower) &&
      /\b(clinical\s+information|clinical\s+facts|from\s+(the\s+)?(summar|note))/i.test(
        lower,
      ) &&
      cats.length === 0)
  ) {
    return [...ALL_CATEGORIES];
  }
  if (cats.length === 0 && /\b(extract|show|list|find|compare)\b/.test(lower)) {
    // Generic clinical extract language without category → all
    if (
      /\b(summarized?\s+notes?|summar(?:y|ies)|clinical\s+information|clinical\s+facts)\b/.test(
        lower,
      )
    ) {
      return [...ALL_CATEGORIES];
    }
  }
  return cats.length ? [...new Set(cats)] : [];
}

function mentionsExtractionLanguage(lower) {
  const hasCategory = parseCategories(lower).length > 0;
  const extractVerb =
    /\b(extract|show|list|find|pull|display|what|which)\b/.test(lower) ||
    /\bmentioned\b/.test(lower) ||
    /\bcompare\b/.test(lower);
  const noteOrSummary =
    /\b(summarized?\s+notes?|summar(?:y|ies)|notes?|documentation|encounters?)\b/.test(
      lower,
    ) ||
    /\b(medications?|meds|labs?|imaging|diagnos|procedures?|referrals?|follow[\s-]?up)\b/.test(
      lower,
    );
  return extractVerb && noteOrSummary && (hasCategory || /\bclinical\s+information\b/.test(lower) || /\bextract\b/.test(lower));
}

/**
 * Patient-bound (single or patient-scoped) extraction intent.
 */
function detectClinicalSummaryExtractionIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  // IMC / clinical note CREATE from pasted text must never become summarized-
  // note extraction — pastes often contain "medications", "labs", "what", "show".
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("./stickyNoteSaveAction");
    if (detectSaveStickyNoteIntent(prompt)?.matched) return null;
  } catch {
    /* continue if sticky detector unavailable */
  }
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
    } = require("./clinicalNoteDraftAction");
    if (detectSaveClinicalNoteDraftIntent(prompt)) return null;
  } catch {
    /* continue if draft detector unavailable */
  }
  if (isChartWriteIntent(lower)) return null;
  if (isCodingExtractionIntent(lower)) return null;
  if (!mentionsExtractionLanguage(lower)) return null;
  if (hasBulkSignal(lower) && !/\b(this\s+encounter|this\s+patient|this\s+summar)\b/.test(lower)) {
    // Prefer bulk detector when practice multi-encounter language is present
    return null;
  }

  const categories = parseCategories(lower);
  if (!categories.length) return null;

  return {
    action: "extract_summary_facts",
    categories,
    requireFinalNote: /\b(final|signed)\b/.test(lower),
    compare: /\bcompare\b/.test(lower),
    scope: "patient",
  };
}

/**
 * Practice-level bulk extraction intent.
 */
function detectBulkClinicalSummaryExtractionIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("./stickyNoteSaveAction");
    if (detectSaveStickyNoteIntent(prompt)?.matched) return null;
  } catch {
    /* continue if sticky detector unavailable */
  }
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
    } = require("./clinicalNoteDraftAction");
    if (detectSaveClinicalNoteDraftIntent(prompt)) return null;
  } catch {
    /* continue if draft detector unavailable */
  }
  if (isChartWriteIntent(lower)) return null;
  if (isCodingExtractionIntent(lower)) return null;
  if (!mentionsExtractionLanguage(lower)) return null;
  if (!hasBulkSignal(lower)) return null;

  if (
    /\b(this\s+encounter|this\s+patient|the\s+encounter)\b/.test(lower) &&
    !/\b(all|every|today|across|selected|encounters)\b/.test(lower)
  ) {
    return null;
  }

  const categories = parseCategories(lower);
  if (!categories.length) return null;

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
    action: "bulk_extract_summary_facts",
    categories,
    requireFinalNote: /\b(final|signed)\b/.test(lower),
    compare: /\bcompare\b/.test(lower),
    allMatching,
    limit,
    worklistHint,
    scope: "practice",
  };
}

function detectAnyClinicalSummaryExtractionIntent(prompt) {
  return (
    detectBulkClinicalSummaryExtractionIntent(prompt) ||
    detectClinicalSummaryExtractionIntent(prompt)
  );
}

function noteStatusLabel(note) {
  if (!note) return null;
  if (isFinalizedNote(note) || /^(final|signed)$/i.test(String(note.status || ""))) {
    return "Final/Signed";
  }
  if (note.status) return String(note.status);
  return "Unknown";
}

/**
 * Exhaustive extraction from one authorized encounter summary.
 */
async function extractFromSummarizedNote(
  pool,
  clinicalContext,
  {
    encounterId,
    categories = ALL_CATEGORIES,
    requireFinalNote = false,
    encounterMeta = null,
  } = {},
) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized — authentication required");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Patient authorization is required");
  }

  const eid = String(encounterId || "").trim();
  if (!eid) {
    throw new AuthorizationError(400, "Encounter id is required");
  }

  // Re-authorize encounter ↔ patient ↔ practice
  const enc = await loadAuthorizedEncounter(pool, clinicalContext, eid);

  const note = await getMainClinicalNoteForEncounter(
    pool,
    clinicalContext,
    String(enc.id),
  );

  const patientName =
    encounterMeta?.patientName ||
    encounterMeta?.patient_name ||
    "Patient";
  const mrn =
    encounterMeta?.mrn != null
      ? String(encounterMeta.mrn)
      : note?.mrn != null
        ? String(note.mrn)
        : null;
  const dosYmd = normalizeDateToYMD(
    encounterMeta?.dateOfService ||
      encounterMeta?.date_of_service ||
      note?.dos ||
      enc.date_of_service,
  );

  const base = {
    encounterId: String(enc.id),
    patientId: String(enc.patient_id || clinicalContext.patientId),
    patientName,
    mrn,
    dateOfService: dosYmd,
    dateOfServiceDisplay: dosYmd ? formatDateForDisplay(dosYmd) : null,
    noteId: note?.noteId || null,
    noteStatus: noteStatusLabel(note),
    isFinalized: note
      ? Boolean(isFinalizedNote(note) || /^(final|signed)$/i.test(note.status || ""))
      : false,
    findings: [],
    byCategory: {},
    counts: {},
  };

  if (!note) {
    return {
      ...base,
      ok: false,
      reason: "missing_note",
      summaryPresent: false,
      message: "No clinical note found for this encounter.",
    };
  }

  if (requireFinalNote && !base.isFinalized) {
    return {
      ...base,
      ok: false,
      reason: "not_finalized",
      summaryPresent: Boolean(note.summarizedText),
      message: `Clinical note status is ${base.noteStatus || "not Final/Signed"}; finalized summary required.`,
    };
  }

  const summary = String(note.summarizedText || "").trim();
  if (!summary) {
    return {
      ...base,
      ok: true,
      reason: "empty_summary",
      summaryPresent: false,
      emptySummary: true,
      message: "Summarized note is empty or deleted for this encounter.",
      findings: [],
      byCategory: Object.fromEntries(categories.map((c) => [c, []])),
      counts: Object.fromEntries(categories.map((c) => [c, 0])),
    };
  }

  // Prefer test stub / optional LLM; default deterministic section parse
  let extracted = null;
  if (typeof global.__CHATBOT_TEST_SUMMARY_EXTRACT__ === "function") {
    extracted = await global.__CHATBOT_TEST_SUMMARY_EXTRACT__({
      summary,
      categories,
      encounterId: String(enc.id),
    });
  }

  if (!extracted) {
    extracted = extractStructuredFactsFromText(summary, categories);
  }

  // Optional enrichment from clinicalFactReader multi-note helpers for meds/dx
  // when summary section parse yields nothing for those categories (same patient).
  if (
    categories.includes(CATEGORY.MEDICATIONS) &&
    !(extracted.byCategory?.[CATEGORY.MEDICATIONS] || []).length
  ) {
    try {
      const meds = await getDocumentedMedications(pool, clinicalContext, {
        noteLimit: 3,
        signedOnly: requireFinalNote,
      });
      const forEnc = (meds.items || []).filter(
        (i) => String(i.encounterId) === String(enc.id),
      );
      if (forEnc.length) {
        extracted.byCategory = extracted.byCategory || {};
        extracted.byCategory[CATEGORY.MEDICATIONS] = forEnc.map((i) => ({
          category: CATEGORY.MEDICATIONS,
          name: i.text,
          strength: null,
          frequency: null,
          instructions: null,
          status: "mentioned",
          noteSection: "Medications",
          evidence: i.text,
        }));
      }
    } catch {
      // keep summary-only result
    }
  }

  if (
    categories.includes(CATEGORY.DIAGNOSES) &&
    !(extracted.byCategory?.[CATEGORY.DIAGNOSES] || []).length
  ) {
    try {
      const dx = await getDocumentedDiagnoses(pool, clinicalContext, {
        noteLimit: 3,
        signedOnly: requireFinalNote,
      });
      const forEnc = (dx.items || []).filter(
        (i) => String(i.encounterId) === String(enc.id),
      );
      if (forEnc.length) {
        extracted.byCategory = extracted.byCategory || {};
        extracted.byCategory[CATEGORY.DIAGNOSES] = forEnc.map((i) => ({
          category: CATEGORY.DIAGNOSES,
          name: i.text,
          strength: null,
          frequency: null,
          instructions: null,
          status: "mentioned",
          noteSection: "Assessment/Diagnoses",
          evidence: i.text,
        }));
      }
    } catch {
      // keep summary-only result
    }
  }

  const findings = [];
  const byCategory = {};
  const counts = {};
  for (const cat of categories) {
    const items = (extracted.byCategory?.[cat] || []).map((item) => ({
      ...item,
      category: cat,
      encounterId: String(enc.id),
      patientId: base.patientId,
      patientName: base.patientName,
      mrn: base.mrn,
      dateOfService: base.dateOfService,
      noteId: base.noteId,
      noteStatus: base.noteStatus,
      noteSection: item.noteSection || null,
      evidence: item.evidence || item.name || null,
    }));
    byCategory[cat] = items;
    counts[cat] = items.length;
    findings.push(...items);
  }

  return {
    ...base,
    ok: true,
    reason: null,
    summaryPresent: true,
    emptySummary: false,
    findings,
    byCategory,
    counts,
    retrievalMode: "direct_summarized_note",
  };
}

async function resolveBulkExtractionTargets({
  pool,
  clinicalContext,
  prompt,
  collectionRef = null,
  sessionEpoch = null,
  intent = null,
} = {}) {
  const detected =
    intent || detectBulkClinicalSummaryExtractionIntent(prompt);
  if (!detected || detected.scope !== "practice") {
    return { ok: false, reason: "not_bulk_extract", message: null };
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
    filters.limit = BULK_EXTRACT_MAX;
    filters.offset = 0;
  } else if (collection?.encounterIds?.length) {
    return {
      ok: true,
      source: "collection",
      collection,
      encounterIds: collection.encounterIds.slice(0, BULK_EXTRACT_MAX),
      totalMatching: collection.total,
      capped: collection.encounterIds.length > BULK_EXTRACT_MAX,
      intent: detected,
      needsRefresh: false,
      rows: [],
    };
  } else {
    filters.limit = clampLimit(filters.limit || 10, BULK_EXTRACT_MAX);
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
      rows: [],
    };
  }

  if (
    worklist.total > BULK_EXTRACT_MAX &&
    detected.allMatching &&
    !detected.limit
  ) {
    return {
      ok: false,
      reason: "batch_limit",
      totalMatching: worklist.total,
      limit: BULK_EXTRACT_MAX,
      collection: worklist.collectionRef,
      intent: detected,
      message: [
        `Found ${worklist.total} matching encounters, which exceeds the safe bulk limit of ${BULK_EXTRACT_MAX}.`,
        "Please narrow the filters (date, unseen, my encounters) or ask for the first N encounters.",
        "No chart update was performed.",
      ].join("\n"),
    };
  }

  const ids = (worklist.rows || [])
    .map((r) => r.encounterId)
    .filter(Boolean)
    .slice(0, detected.limit || BULK_EXTRACT_MAX);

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
    rows: worklist.rows || [],
  };
}

async function retrieveBulkClinicalExtractions(
  pool,
  clinicalContext,
  {
    encounterIds = [],
    rows = [],
    categories = ALL_CATEGORIES,
    requireFinalNote = false,
  } = {},
) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  const ids = [...new Set((encounterIds || []).map(String).filter(Boolean))];
  if (ids.length > BULK_EXTRACT_MAX) {
    throw new AuthorizationError(
      400,
      `Bulk clinical extraction is limited to ${BULK_EXTRACT_MAX} encounters.`,
    );
  }

  const rowById = new Map(
    (rows || []).map((r) => [String(r.encounterId || r.id), r]),
  );

  const results = {
    totalRequested: ids.length,
    processed: [],
    missingSummary: [],
    failed: [],
    findings: [],
    countsByCategory: Object.fromEntries(categories.map((c) => [c, 0])),
  };

  for (const encounterId of ids) {
    try {
      const row = await loadAuthorizedEncounterInPractice(
        pool,
        clinicalContext,
        encounterId,
      );
      const patientCtx = patientContextForEncounter(clinicalContext, row);
      const meta = rowById.get(String(row.id)) || {
        patientName: row.patient_name,
        mrn: row.mrn,
        dateOfService: row.date_of_service,
      };
      const extracted = await extractFromSummarizedNote(pool, patientCtx, {
        encounterId: String(row.id),
        categories,
        requireFinalNote,
        encounterMeta: {
          patientName: meta.patientName || meta.patient_name || row.patient_name,
          mrn: meta.mrn != null ? meta.mrn : row.mrn,
          dateOfService: meta.dateOfService || meta.date_of_service || row.date_of_service,
        },
      });

      if (extracted.reason === "missing_note" || extracted.emptySummary) {
        results.missingSummary.push(extracted);
      } else if (!extracted.ok) {
        results.failed.push({
          encounterId: extracted.encounterId,
          patientName: extracted.patientName,
          reason: extracted.reason || extracted.message,
        });
      } else {
        results.processed.push(extracted);
        for (const f of extracted.findings || []) {
          results.findings.push(f);
          if (results.countsByCategory[f.category] != null) {
            results.countsByCategory[f.category] += 1;
          }
        }
      }
    } catch (err) {
      results.failed.push({
        encounterId: String(encounterId),
        reason: err.message || "extraction_failed",
        status: err.status || 500,
      });
    }
  }

  return results;
}

function formatCategoryHeading(cat) {
  switch (cat) {
    case CATEGORY.MEDICATIONS:
      return "Medication Findings";
    case CATEGORY.LABORATORY:
      return "Laboratory Findings";
    case CATEGORY.IMAGING:
      return "Imaging Findings";
    case CATEGORY.DIAGNOSES:
      return "Diagnosis Findings";
    case CATEGORY.PROCEDURES:
      return "Procedure Findings";
    case CATEGORY.REFERRALS:
      return "Referral Findings";
    case CATEGORY.FOLLOW_UP:
      return "Follow-up Findings";
    default:
      return cat;
  }
}

function formatFindingLine(f, index) {
  const dos = f.dateOfServiceDisplay || f.dateOfService || "—";
  const lines = [
    `${index}. Patient: ${f.patientName || "—"} | MRN: ${f.mrn || "—"} | DOS: ${dos}`,
    `   Encounter ID: ${f.encounterId}`,
    `   ${f.name || "—"}`,
  ];
  if (f.strength) lines.push(`   Strength/dosage: ${f.strength}`);
  if (f.frequency) lines.push(`   Frequency: ${f.frequency}`);
  if (f.instructions) lines.push(`   Instructions: ${f.instructions}`);
  if (f.status) lines.push(`   Status (as documented): ${f.status}`);
  if (f.noteSection) lines.push(`   Note section: ${f.noteSection}`);
  if (f.evidence) lines.push(`   Evidence: "${f.evidence}"`);
  return lines.join("\n");
}

function formatExtractionResult({
  categories,
  processed = [],
  missingSummary = [],
  failed = [],
  findings = [],
  countsByCategory = {},
  totalRequested,
  compare = false,
}) {
  const lines = [
    "CLINICAL SUMMARY EXTRACTION — RESULT (read-only)",
    `Encounters requested: ${totalRequested != null ? totalRequested : processed.length + missingSummary.length + failed.length}`,
    `Notes successfully processed: ${processed.length}`,
    `Notes with missing/empty summaries: ${missingSummary.length}`,
    `Extraction failures: ${failed.length}`,
    "Source: authorized summarized notes (coding tables / AMA / chart writes not used).",
    "Statuses reflect documentation wording only — not confirmed orders or active med lists.",
    "No chart update was performed.",
    "",
    "Extracted item counts by category:",
  ];

  for (const cat of categories) {
    lines.push(`- ${formatCategoryHeading(cat)}: ${countsByCategory[cat] || 0}`);
  }
  lines.push("");

  if (compare && categories.includes(CATEGORY.MEDICATIONS)) {
    lines.push("Medication comparison across encounters:");
    const byEnc = new Map();
    for (const f of findings.filter((x) => x.category === CATEGORY.MEDICATIONS)) {
      const key = f.encounterId;
      if (!byEnc.has(key)) byEnc.set(key, []);
      byEnc.get(key).push(f);
    }
    if (!byEnc.size) {
      lines.push("(no medication findings to compare)");
    } else {
      let i = 1;
      for (const [, items] of byEnc) {
        const sample = items[0];
        lines.push(
          `${i}. ${sample.patientName} | DOS: ${sample.dateOfServiceDisplay || sample.dateOfService || "—"}`,
        );
        items.forEach((m) => {
          lines.push(
            `   - ${m.name}${m.strength ? ` (${m.strength})` : ""}${m.status ? ` [${m.status}]` : ""}`,
          );
        });
        i += 1;
      }
    }
    lines.push("");
  }

  for (const cat of categories) {
    const catFindings = findings.filter((f) => f.category === cat);
    lines.push(`** ${formatCategoryHeading(cat)} **`);
    if (!catFindings.length) {
      lines.push("(none found in processed summaries)");
    } else {
      catFindings.forEach((f, idx) => {
        lines.push(formatFindingLine(f, idx + 1));
      });
    }
    lines.push("");
  }

  if (missingSummary.length) {
    lines.push("Missing / empty summaries:");
    missingSummary.forEach((m, i) => {
      lines.push(
        `${i + 1}. Patient: ${m.patientName || "—"} | Encounter: ${m.encounterId} — ${m.message || m.reason}`,
      );
    });
    lines.push("");
  }

  if (failed.length) {
    lines.push("Failed / skipped:");
    failed.forEach((f, i) => {
      lines.push(`${i + 1}. ${f.patientName || f.encounterId} — ${f.reason}`);
    });
  }

  return lines.join("\n").trim();
}

async function runPatientClinicalSummaryExtraction(
  pool,
  clinicalContext,
  {
    prompt,
    encounterId = null,
    history = [],
    intent = null,
  } = {},
) {
  const detected = intent || detectClinicalSummaryExtractionIntent(prompt);
  if (!detected) {
    return { ok: false, message: null };
  }

  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Patient authorization is required");
  }

  let eid = encounterId ? String(encounterId) : null;
  if (!eid) {
    let encounters = [];
    try {
      const {
        listPatientEncounters,
      } = require("../encounterService");
      encounters = await listPatientEncounters(pool, clinicalContext, {
        limit: 25,
      });
    } catch {
      encounters = [];
    }
    const resolved = resolveEncounterTargetForWrite({
      clinicalContext,
      prompt: prompt || "",
      history,
      encounters,
    });
    eid = resolved?.encounterId || clinicalContext.encounterId || null;
    if (!eid && resolved?.reason === "ambiguous_date") {
      return {
        ok: false,
        message:
          "Multiple encounters match that date of service. Provide the Encounter ID. No chart update was performed.",
      };
    }
  }
  if (!eid) {
    return {
      ok: false,
      message:
        "Which encounter's summarized note should I extract from? Provide an encounter or select one in context. No chart update was performed.",
    };
  }

  const extracted = await extractFromSummarizedNote(pool, clinicalContext, {
    encounterId: eid,
    categories: detected.categories,
    requireFinalNote: detected.requireFinalNote,
  });

  const processed = extracted.ok && !extracted.emptySummary ? [extracted] : [];
  const missingSummary =
    extracted.emptySummary || extracted.reason === "missing_note"
      ? [extracted]
      : [];
  const failed =
    !extracted.ok &&
    extracted.reason !== "missing_note" &&
    !extracted.emptySummary
      ? [
          {
            encounterId: extracted.encounterId,
            patientName: extracted.patientName,
            reason: extracted.reason || extracted.message,
          },
        ]
      : [];

  const findings = extracted.findings || [];
  const countsByCategory =
    extracted.counts ||
    Object.fromEntries(detected.categories.map((c) => [c, 0]));

  const message = formatExtractionResult({
    categories: detected.categories,
    processed,
    missingSummary,
    failed,
    findings,
    countsByCategory,
    totalRequested: 1,
    compare: detected.compare,
  });

  return {
    ok: true,
    readOnly: true,
    message,
    result: {
      processed,
      missingSummary,
      failed,
      findings,
      countsByCategory,
    },
  };
}

async function runBulkClinicalSummaryExtraction(
  pool,
  clinicalContext,
  {
    prompt,
    collectionRef = null,
    sessionEpoch = null,
    intent = null,
  } = {},
) {
  const detected =
    intent || detectBulkClinicalSummaryExtractionIntent(prompt);
  if (!detected) {
    return { ok: false, message: null, collectionRef: null };
  }

  const resolved = await resolveBulkExtractionTargets({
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
        "Unable to resolve encounters for clinical extraction. No chart update was performed.",
      collectionRef: resolved.collection || null,
    };
  }

  if (resolved.empty || !resolved.encounterIds?.length) {
    return {
      ok: true,
      message:
        resolved.message ||
        [
          "No matching encounters found for clinical summary extraction.",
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

  const bag = await retrieveBulkClinicalExtractions(pool, clinicalContext, {
    encounterIds: resolved.encounterIds,
    rows: resolved.rows,
    categories: detected.categories,
    requireFinalNote: detected.requireFinalNote,
  });

  const message = `${refreshNote}${formatExtractionResult({
    categories: detected.categories,
    ...bag,
    compare: detected.compare,
  })}`;

  return {
    ok: true,
    readOnly: true,
    message,
    collectionRef: resolved.collection || null,
    result: bag,
  };
}

async function runClinicalSummaryExtraction(
  pool,
  clinicalContext,
  opts = {},
) {
  const bulk = detectBulkClinicalSummaryExtractionIntent(opts.prompt || "");
  if (bulk) {
    return runBulkClinicalSummaryExtraction(pool, clinicalContext, {
      ...opts,
      intent: bulk,
    });
  }
  return runPatientClinicalSummaryExtraction(pool, clinicalContext, opts);
}

module.exports = {
  METHOD_NAME,
  BULK_METHOD_NAME,
  BULK_EXTRACT_MAX,
  CATEGORY,
  ALL_CATEGORIES,
  detectClinicalSummaryExtractionIntent,
  detectBulkClinicalSummaryExtractionIntent,
  detectAnyClinicalSummaryExtractionIntent,
  extractFromSummarizedNote,
  resolveBulkExtractionTargets,
  retrieveBulkClinicalExtractions,
  formatExtractionResult,
  runPatientClinicalSummaryExtraction,
  runBulkClinicalSummaryExtraction,
  runClinicalSummaryExtraction,
};
