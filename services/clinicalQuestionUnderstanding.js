// =====================================================
// CLINICAL QUESTION UNDERSTANDING
// =====================================================
// Deterministic focus routing for grounded chart answers.
// Adapted from the local chatbot demo for TiaMD.

const CLINICAL_FOCUSES = Object.freeze({
  DEMOGRAPHICS: "demographics",
  HPI: "hpi",
  CONSULTATION_NOTES: "consultation_notes",
  ASSESSMENT_PLAN: "assessment_plan",
  MEDICATIONS: "medications",
  ENCOUNTERS: "encounters",
  LAB_ORDERS: "lab_orders",
  LAB_RESULTS: "lab_results",
  APPOINTMENTS: "appointments",
  MEDICAL_HISTORY: "medical_history",
  GENERAL_KNOWLEDGE: "general_knowledge",
});

const ALL_RECORD_SECTIONS = Object.freeze([
  "encounters",
  "clinicalNotes",
  "finalNotes",
  "labOrders",
  "labResults",
  "appointments",
]);

/** Preferred read-only tools for a focus (registry names). */
const FOCUS_TOOL_HINTS = Object.freeze({
  [CLINICAL_FOCUSES.DEMOGRAPHICS]: ["get_patient_clinical_summary"],
  [CLINICAL_FOCUSES.HPI]: [
    "get_latest_progress_note",
    "get_recent_progress_notes",
  ],
  [CLINICAL_FOCUSES.CONSULTATION_NOTES]: [
    "get_clinical_note",
    "search_clinical_notes_keyword",
    "get_latest_progress_note",
    "get_recent_progress_notes",
  ],
  [CLINICAL_FOCUSES.ASSESSMENT_PLAN]: [
    "search_clinical_notes_keyword",
    "get_documented_diagnoses",
    "get_latest_progress_note",
  ],
  [CLINICAL_FOCUSES.MEDICATIONS]: [
    "get_documented_medications",
    "get_latest_progress_note",
  ],
  [CLINICAL_FOCUSES.ENCOUNTERS]: ["get_patient_encounters"],
  [CLINICAL_FOCUSES.LAB_ORDERS]: ["get_patient_clinical_summary"],
  [CLINICAL_FOCUSES.LAB_RESULTS]: [
    "get_latest_progress_note",
    "get_patient_clinical_summary",
  ],
  [CLINICAL_FOCUSES.APPOINTMENTS]: ["get_patient_encounters"],
  [CLINICAL_FOCUSES.MEDICAL_HISTORY]: [
    "search_clinical_notes_keyword",
    "get_patient_clinical_summary",
    "get_documented_diagnoses",
    "get_documented_medications",
    "get_recent_progress_notes",
    "get_patient_encounters",
  ],
  [CLINICAL_FOCUSES.GENERAL_KNOWLEDGE]: [],
});

function normalizeQuery(query) {
  return String(query || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Questions that must stay on the clinical path even if they also mention
 * age, name, sex, or MRN.
 */
const DEMOGRAPHIC_CLINICAL_BLOCK = /\b(diabetes|diabetic|medication|medications|\bmeds\b|diagnosis|diagnoses|diagnosed|history|encounter|encounters|visit|visits|note|notes|\blabs?\b|headache|pain|allerg(?:y|ies)|symptoms?|blood pressure|\ba1c\b|glucose|summarize|summary|assessment|\bhpi\b|prescription|dosage?|condition|disease|cancer|hypertension|complaint|problem|treatment|procedure|surgery|vitals?|chart|timeline|trend|chief)\b/i;

const DEMOGRAPHIC_LEAD = "(?:please |kindly )?(?:can you |could you |would you )?(?:please )?(?:tell me |give me |show me |provide me |provide )?";
const DEMOGRAPHIC_WHO = "(?:the |this |current )?(?:patient(?:'s)?|their|his|her)";

const DEMOGRAPHIC_ASKS = Object.freeze([
  {
    field: "age",
    label: "age",
    re: new RegExp(`^${DEMOGRAPHIC_LEAD}how old is (?:the |this )?(?:patient|he|she|they)$`, "i"),
  },
  {
    field: "age",
    label: "age",
    re: new RegExp(`^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?${DEMOGRAPHIC_WHO} age$`, "i"),
  },
  {
    field: "dob",
    label: "date of birth",
    re: new RegExp(
      `^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?${DEMOGRAPHIC_WHO} (?:dob|date of birth|birth date|birthday)$`,
      "i",
    ),
  },
  {
    field: "name",
    label: "name",
    re: new RegExp(`^${DEMOGRAPHIC_LEAD}what(?: is|'s) the (?:full )?name of (?:the |this )?patient$`, "i"),
  },
  {
    field: "name",
    label: "name",
    re: new RegExp(`^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?${DEMOGRAPHIC_WHO} (?:full )?name$`, "i"),
  },
  {
    field: "sex",
    label: "gender",
    re: new RegExp(`^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?${DEMOGRAPHIC_WHO} gender$`, "i"),
  },
  {
    field: "sex",
    label: "sex",
    re: new RegExp(`^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?${DEMOGRAPHIC_WHO} sex$`, "i"),
  },
  {
    field: "mrn",
    label: "MRN",
    re: new RegExp(
      `^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?${DEMOGRAPHIC_WHO} (?:mrn|medical record number|record number)$`,
      "i",
    ),
  },
  {
    field: "mrn",
    label: "MRN",
    re: new RegExp(
      `^${DEMOGRAPHIC_LEAD}(?:the )?(?:mrn|medical record number|record number)(?: for ${DEMOGRAPHIC_WHO})?$`,
      "i",
    ),
  },
  {
    // "Give me MRN for Matthew Clark" — answers from authorized context after
    // named bind; the name itself is not read from conversation text.
    field: "mrn",
    label: "MRN",
    re: new RegExp(
      `^${DEMOGRAPHIC_LEAD}(?:the )?(?:mrn|medical record number|record number) for [a-z][a-z'\\-]+(?:\\s+[a-z][a-z'\\-]+)?,?\\s*[a-z][a-z'\\-]+$`,
      "i",
    ),
  },
  {
    field: "dob",
    label: "date of birth",
    re: new RegExp(
      `^${DEMOGRAPHIC_LEAD}(?:the )?(?:dob|date of birth|birth date)(?: for ${DEMOGRAPHIC_WHO})?$`,
      "i",
    ),
  },
  {
    field: "name",
    label: "name",
    re: new RegExp(
      `^${DEMOGRAPHIC_LEAD}(?:what(?: is|'s) )?the name of the currently selected patient$`,
      "i",
    ),
  },
]);

/**
 * Recognize a single supported demographic question.
 * Returns null for clinical, multi-part, or unrelated questions.
 * Patient selection is enforced by the caller; this function only classifies text.
 *
 * @param {string} prompt
 * @returns {{ field: "age"|"dob"|"name"|"sex"|"mrn", label: string }|null}
 */
function detectDemographicQuestion(prompt) {
  const q = String(prompt || "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!q || q.length > 180) return null;
  if (DEMOGRAPHIC_CLINICAL_BLOCK.test(q)) return null;
  if (/\band\b/.test(q)) return null;

  for (const ask of DEMOGRAPHIC_ASKS) {
    if (ask.re.test(q)) {
      return { field: ask.field, label: ask.label };
    }
  }
  return null;
}

function sectionsForFocus(focus) {
  switch (focus) {
    case CLINICAL_FOCUSES.DEMOGRAPHICS:
      return [];
    case CLINICAL_FOCUSES.HPI:
    case CLINICAL_FOCUSES.CONSULTATION_NOTES:
    case CLINICAL_FOCUSES.ASSESSMENT_PLAN:
    case CLINICAL_FOCUSES.MEDICATIONS:
      return ["clinicalNotes", "finalNotes"];
    case CLINICAL_FOCUSES.ENCOUNTERS:
      return ["encounters", "clinicalNotes"];
    case CLINICAL_FOCUSES.LAB_ORDERS:
      return ["labOrders", "labResults"];
    case CLINICAL_FOCUSES.LAB_RESULTS:
      return ["labResults", "labOrders"];
    case CLINICAL_FOCUSES.APPOINTMENTS:
      return ["appointments", "encounters"];
    case CLINICAL_FOCUSES.MEDICAL_HISTORY:
      return [
        "encounters",
        "clinicalNotes",
        "finalNotes",
        "labOrders",
        "labResults",
        "appointments",
      ];
    case CLINICAL_FOCUSES.GENERAL_KNOWLEDGE:
    default:
      return [];
  }
}

function sourceGuidanceForFocus(focus) {
  switch (focus) {
    case CLINICAL_FOCUSES.DEMOGRAPHICS:
      return "Answer from patient demographics only. Do not invent MRN/DOB/name.";
    case CLINICAL_FOCUSES.HPI:
      return "Answer HPI only from retrieved progress-note transcripts/summaries. Do not invent HPI.";
    case CLINICAL_FOCUSES.CONSULTATION_NOTES:
      return "Retrieve the stored clinical note via get_clinical_note (supports IMC / consult / SOAP / progress types). Distinguish originalTranscript from generatedSummary. Never invent ROS or exam findings.";
    case CLINICAL_FOCUSES.ASSESSMENT_PLAN:
      return "Extract Assessment/Plan only from retrieved note text. If absent, say it is not available.";
    case CLINICAL_FOCUSES.MEDICATIONS:
      return "List medications only if documented in retrieved notes. Do not invent drug names or doses.";
    case CLINICAL_FOCUSES.ENCOUNTERS:
      return "Use structured encounter records (IDs, dates, types, statuses). Do not invent visits.";
    case CLINICAL_FOCUSES.LAB_ORDERS:
      return "Use retrieved lab-order context only. If empty, say no lab orders were retrieved.";
    case CLINICAL_FOCUSES.LAB_RESULTS:
      return "Use retrieved lab results / note mentions only. Do not fabricate values.";
    case CLINICAL_FOCUSES.APPOINTMENTS:
      return "Use encounter/appointment-related retrieved records only.";
    case CLINICAL_FOCUSES.MEDICAL_HISTORY:
      return "Summarize only from retrieved encounters/notes. Cite note/encounter IDs and dates when available.";
    case CLINICAL_FOCUSES.GENERAL_KNOWLEDGE:
      return "No chart dump. Answer with general medical education only. Do not invent a patient chart.";
    default:
      return "Use only retrieved clinical records. Never fabricate missing chart data.";
  }
}

/**
 * Understand what clinical information the clinician is asking for.
 *
 * @param {string} query
 * @param {{ hasSelectedPatient?: boolean }} [options]
 */
function understandClinicalQuestion(query, options = {}) {
  const q = normalizeQuery(query);
  const hasSelectedPatient = Boolean(options.hasSelectedPatient);
  const focuses = [];

  const push = (focus) => {
    if (!focuses.includes(focus)) focuses.push(focus);
  };

  if (/\b(what\s+is|define|definition|explain)\b/.test(q) && !hasSelectedPatient) {
    if (
      !/\b(this\s+patient|patient'|mrn|encounter|note|hpi|lab|appointment)\b/.test(
        q,
      )
    ) {
      push(CLINICAL_FOCUSES.GENERAL_KNOWLEDGE);
    }
  }

  if (/\b(mrn|date of birth|\bdob\b|demographics|full name|patient name)\b/.test(q)) {
    push(CLINICAL_FOCUSES.DEMOGRAPHICS);
  }
  if (/\bhpi\b|history of present illness|present illness\b/.test(q)) {
    push(CLINICAL_FOCUSES.HPI);
  }
  if (/\bassessment\b|\band plan\b|\ba\/p\b|\bplan of care\b/.test(q)) {
    push(CLINICAL_FOCUSES.ASSESSMENT_PLAN);
  }
  if (/\bmedication|medications|\bmeds\b|\brx\b|\bdrug[s]?\b/.test(q)) {
    push(CLINICAL_FOCUSES.MEDICATIONS);
  }
  if (
    /\bconsultation note|consult note|clinical note|soap note|raw transcript|summarized note|transcription|progress note|\bimc\b.{0,40}\bnote\b/.test(
      q,
    )
  ) {
    push(CLINICAL_FOCUSES.CONSULTATION_NOTES);
  }
  if (/\blab results?\b|\blabs?\b|\bcbc\b|\bcmp\b/.test(q)) {
    if (/\border/.test(q)) push(CLINICAL_FOCUSES.LAB_ORDERS);
    else push(CLINICAL_FOCUSES.LAB_RESULTS);
  }
  if (/\blab orders?\b/.test(q)) {
    push(CLINICAL_FOCUSES.LAB_ORDERS);
  }
  if (/\bappointment|schedule|scheduled visit\b/.test(q)) {
    push(CLINICAL_FOCUSES.APPOINTMENTS);
  }
  if (
    /\bencounter|latest visit|previous visit|prior visit|visit history|encounter list\b/.test(
      q,
    )
  ) {
    push(CLINICAL_FOCUSES.ENCOUNTERS);
  }
  if (
    /\bmedical history|patient history|summarize .{0,40}history|clinical history\b/.test(
      q,
    ) ||
    (/\bsummarize\b/.test(q) && /\bpatient\b/.test(q))
  ) {
    push(CLINICAL_FOCUSES.MEDICAL_HISTORY);
  }

  if (
    !focuses.length &&
    /\b(note|notes|consultation)\b/.test(q) &&
    hasSelectedPatient
  ) {
    push(CLINICAL_FOCUSES.CONSULTATION_NOTES);
  }

  if (!focuses.length) {
    if (!hasSelectedPatient) {
      push(CLINICAL_FOCUSES.GENERAL_KNOWLEDGE);
    } else if (
      /\b(what is|define|explain)\b/.test(q) &&
      !/\b(patient|mrn|encounter|note|lab|medication|meds|visit)\b/.test(q)
    ) {
      push(CLINICAL_FOCUSES.GENERAL_KNOWLEDGE);
    } else {
      push(CLINICAL_FOCUSES.MEDICAL_HISTORY);
    }
  }

  const primaryFocus = focuses[0];
  const sectionSet = new Set();
  for (const focus of focuses) {
    for (const section of sectionsForFocus(focus)) {
      sectionSet.add(section);
    }
  }

  const sectionsToInclude = ALL_RECORD_SECTIONS.filter((s) =>
    sectionSet.has(s),
  );
  const preferredTools = [...(FOCUS_TOOL_HINTS[primaryFocus] || [])];
  if (process.env.CLINICAL_VECTOR_ENABLED === "true" &&
      [CLINICAL_FOCUSES.MEDICAL_HISTORY, CLINICAL_FOCUSES.CONSULTATION_NOTES]
        .includes(primaryFocus)) {
    // Keep keyword ahead of hybrid so raw-transcript denials/history are not
    // skipped when summary hybrid returns empty.
    const keywordIdx = preferredTools.indexOf("search_clinical_notes_keyword");
    if (keywordIdx >= 0) {
      preferredTools.splice(keywordIdx + 1, 0, "search_clinical_summaries_hybrid");
    } else {
      preferredTools.unshift("search_clinical_summaries_hybrid");
    }
  }

  return {
    primaryFocus,
    focuses,
    sectionsToInclude,
    preferredTools,
    sourceGuidance: sourceGuidanceForFocus(primaryFocus),
    isGeneralKnowledge: primaryFocus === CLINICAL_FOCUSES.GENERAL_KNOWLEDGE,
    requiresPatientChart: primaryFocus !== CLINICAL_FOCUSES.GENERAL_KNOWLEDGE,
    query: String(query || "").trim(),
  };
}

module.exports = {
  CLINICAL_FOCUSES,
  ALL_RECORD_SECTIONS,
  FOCUS_TOOL_HINTS,
  understandClinicalQuestion,
  detectDemographicQuestion,
  sectionsForFocus,
  sourceGuidanceForFocus,
};
