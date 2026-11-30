// =====================================================
// CLINICAL FACT READER (Phase 3 — note-sourced facts)
// =====================================================
// Deterministic extraction of medications / diagnoses from
// authorized progress-note evidence. Never invents facts.
// When structured catalog tables are unavailable, note text
// with resolvable source IDs is the retrieval path.

const {
  AuthorizationError,
} = require("./authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("./clinicalContextService");
const {
  listProgressNotes,
  clampLimit,
  DEFAULT_LIST_LIMIT,
} = require("./progressNoteService");
const { noteReject, noteRetrieval } = require("./evidenceDiagnostics");

const DEFAULT_NOTE_SCAN = 5;
const MAX_NOTE_SCAN = 10;
const MAX_ITEMS = 40;

const MEDICATION_SECTION_RE =
  /(?:^|\n)\s*(?:current\s+)?(?:medications?|meds|home\s+medications?|medication\s+list)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:assessment|plan|allergies|hpi|history of present|physical exam|ros|review of systems|vitals|labs|imaging|a\/p)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const DIAGNOSIS_SECTION_RE =
  /(?:^|\n)\s*(?:assessment(?:\s*\/\s*plan)?|diagnoses?|active\s+diagnoses?|problem\s+list|impression)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:plan\b|medications?|meds|allergies|hpi|physical exam|ros|vitals|labs|imaging)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const LAB_SECTION_RE =
  /(?:^|\n)\s*(?:labs?(?:\s+and\s+studies)?|laboratory(?:\s+tests?)?|lab\s+results?|diagnostic\s+studies)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:assessment|plan|medications?|meds|allergies|hpi|imaging|procedures?|referrals?|follow[\s-]?up)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const IMAGING_SECTION_RE =
  /(?:^|\n)\s*(?:imaging|radiology|x[\s-]?rays?|ct(?:\s+scan)?|mri|ultrasound|studies)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:assessment|plan|medications?|meds|allergies|hpi|labs?|procedures?|referrals?|follow[\s-]?up)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const PROCEDURE_SECTION_RE =
  /(?:^|\n)\s*(?:procedures?|interventions?|operations?)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:assessment|plan|medications?|meds|allergies|hpi|labs?|imaging|referrals?|follow[\s-]?up)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const REFERRAL_SECTION_RE =
  /(?:^|\n)\s*(?:referrals?|consults?|consultations?)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:assessment|plan|medications?|meds|allergies|hpi|labs?|imaging|procedures?|follow[\s-]?up)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const FOLLOWUP_SECTION_RE =
  /(?:^|\n)\s*(?:follow[\s-]?ups?|follow[\s-]?up\s+recommendations?|return\s+precautions?|disposition)\s*[:\-]?\s*\n([\s\S]*?)(?=\n\s*(?:assessment|plan|medications?|meds|allergies|hpi|labs?|imaging|procedures?|referrals?)\b|\n\s*#{1,3}\s|\n\s*[A-Z][A-Z\s]{3,}:\s*\n|$)/i;

const CATEGORY = Object.freeze({
  MEDICATIONS: "medications",
  LABORATORY: "laboratory",
  IMAGING: "imaging",
  DIAGNOSES: "diagnoses",
  PROCEDURES: "procedures",
  REFERRALS: "referrals",
  FOLLOW_UP: "follow_up",
});

const ALL_CATEGORIES = Object.freeze(Object.values(CATEGORY));

const SECTION_META = Object.freeze({
  [CATEGORY.MEDICATIONS]: {
    re: MEDICATION_SECTION_RE,
    section: "Medications",
    filter: looksLikeMedicationLine,
  },
  [CATEGORY.DIAGNOSES]: {
    re: DIAGNOSIS_SECTION_RE,
    section: "Assessment/Diagnoses",
    filter: looksLikeDiagnosisLine,
  },
  [CATEGORY.LABORATORY]: {
    re: LAB_SECTION_RE,
    section: "Laboratory",
    filter: looksLikeClinicalLine,
  },
  [CATEGORY.IMAGING]: {
    re: IMAGING_SECTION_RE,
    section: "Imaging",
    filter: looksLikeClinicalLine,
  },
  [CATEGORY.PROCEDURES]: {
    re: PROCEDURE_SECTION_RE,
    section: "Procedures",
    filter: looksLikeClinicalLine,
  },
  [CATEGORY.REFERRALS]: {
    re: REFERRAL_SECTION_RE,
    section: "Referrals",
    filter: looksLikeClinicalLine,
  },
  [CATEGORY.FOLLOW_UP]: {
    re: FOLLOWUP_SECTION_RE,
    section: "Follow-up",
    filter: looksLikeClinicalLine,
  },
});

function requireReadablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function noteTextChannels(evidence) {
  const parts = [];
  if (evidence?.generatedSummary) parts.push(String(evidence.generatedSummary));
  if (evidence?.originalTranscript) parts.push(String(evidence.originalTranscript));
  return parts.join("\n");
}

function cleanLine(line) {
  return String(line || "")
    .replace(/^[\s\-•*\d.)]+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function looksLikeMedicationLine(line) {
  const t = cleanLine(line);
  if (!t || t.length < 3 || t.length > 200) return false;
  if (/^(none|n\/a|not documented|no medications)/i.test(t)) return false;
  // Require a drug-like token (letters) — reject pure narrative sentences
  if (!/[A-Za-z]{3,}/.test(t)) return false;
  if (/\b(patient|presents|denies|reports that)\b/i.test(t) && t.split(" ").length > 12) {
    return false;
  }
  return true;
}

function looksLikeDiagnosisLine(line) {
  const t = cleanLine(line);
  if (!t || t.length < 3 || t.length > 220) return false;
  if (/^(none|n\/a|not documented|no active)/i.test(t)) return false;
  if (/^(continue|start|stop|increase|decrease|follow)\b/i.test(t)) return false;
  return /[A-Za-z]{3,}/.test(t);
}

function looksLikeClinicalLine(line) {
  const t = cleanLine(line);
  if (!t || t.length < 3 || t.length > 280) return false;
  if (/^(none|n\/a|not documented|no (labs|imaging|procedures|referrals|follow))/i.test(t)) {
    return false;
  }
  return /[A-Za-z]{3,}/.test(t);
}

function parseMedicationAttributes(line) {
  const text = cleanLine(line);
  const strength =
    text.match(/\b(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|units?|iu)\b(?:\s*\/\s*\d+\s*ml)?)/i)?.[1] ||
    null;
  const frequency =
    text.match(
      /\b(once\s+daily|twice\s+daily|three\s+times\s+daily|qid|tid|bid|qd|qhs|q\d+h|daily|nightly|prn|as\s+needed|every\s+\d+\s+hours?)\b/i,
    )?.[1] || null;
  let name = text;
  if (strength) name = name.replace(strength, " ");
  if (frequency) name = name.replace(new RegExp(frequency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), " ");
  name = name
    .replace(/\b(po|iv|im|sc|subq|oral|topical)\b/gi, " ")
    .replace(/[–—-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name || name.length < 2) name = text.split(/\s+/).slice(0, 3).join(" ");

  let status = "mentioned";
  if (/\b(continue|current|active|taking|home\s+med)\b/i.test(text)) {
    status = "currently_active";
  } else if (/\b(start|started|prescribe|prescribed|ordered|order|initiate)\b/i.test(text)) {
    status = "prescribed_or_ordered";
  } else if (/\b(stop|stopped|discontinue|dc'?d|hold)\b/i.test(text)) {
    status = "discontinued_or_held";
  }

  const instructions =
    text.match(/\b((?:take|with|for|as directed)[^.;]*)/i)?.[1]?.trim() || null;

  return {
    name,
    strength: strength || null,
    frequency: frequency || null,
    instructions,
    status,
  };
}

function classifyLabStatus(line) {
  const t = cleanLine(line);
  if (/\b(result|results?|shows?|showed|was|were|=|:)\b/i.test(t) && /\d/.test(t)) {
    return "result_recorded";
  }
  if (/\b(ordered|order|will\s+order|send|draw)\b/i.test(t)) return "ordered";
  if (/\b(plan|consider|recommend|check|obtain)\b/i.test(t)) return "mentioned_in_plan";
  return "mentioned";
}

function classifyImagingStatus(line) {
  const t = cleanLine(line);
  if (/\b(completed|performed|done|showed|demonstrated|revealed)\b/i.test(t)) {
    return "completed";
  }
  if (/\b(ordered|order|scheduled)\b/i.test(t)) return "ordered";
  if (/\b(recommend(?:ed|ation)?|consider|suggest(?:ed)?|would\s+benefit)\b/i.test(t)) {
    return "recommended";
  }
  return "mentioned";
}

function parseGenericItem(line, category) {
  const text = cleanLine(line);
  const base = {
    name: text,
    strength: null,
    frequency: null,
    instructions: null,
    status: "mentioned",
    evidence: text,
  };
  if (category === CATEGORY.MEDICATIONS) {
    return { ...base, ...parseMedicationAttributes(text), evidence: text };
  }
  if (category === CATEGORY.LABORATORY) {
    return { ...base, status: classifyLabStatus(text) };
  }
  if (category === CATEGORY.IMAGING) {
    return { ...base, status: classifyImagingStatus(text) };
  }
  if (category === CATEGORY.DIAGNOSES) {
    let status = "mentioned";
    if (/\b(confirmed|diagnosed|known|history of|h\/o)\b/i.test(text)) {
      status = "documented_diagnosis";
    } else if (/\b(possible|probable|suspect|rule\s+out|r\/o|vs\.?)\b/i.test(text)) {
      status = "ambiguous_or_differential";
    }
    return { ...base, status };
  }
  if (category === CATEGORY.PROCEDURES) {
    let status = "mentioned";
    if (/\b(performed|completed|done)\b/i.test(text)) status = "performed";
    else if (/\b(planned|scheduled|will)\b/i.test(text)) status = "planned";
    return { ...base, status };
  }
  if (category === CATEGORY.REFERRALS) {
    let status = "mentioned";
    if (/\b(referred|referral\s+placed|consult\s+placed)\b/i.test(text)) {
      status = "referral_placed";
    } else if (/\b(recommend|consider|suggest)\b/i.test(text)) {
      status = "recommended";
    }
    return { ...base, status };
  }
  if (category === CATEGORY.FOLLOW_UP) {
    return { ...base, status: "follow_up_recommendation" };
  }
  return base;
}

/**
 * Deterministic structured extraction from a single note/summary text.
 * Never invents attributes that are not present in the line.
 */
function extractStructuredFactsFromText(text, categories = ALL_CATEGORIES) {
  const cats = (categories || ALL_CATEGORIES).filter((c) => SECTION_META[c]);
  const findings = [];
  const byCategory = {};

  for (const cat of cats) {
    byCategory[cat] = [];
    const meta = SECTION_META[cat];
    const lines = extractSectionItems(text, meta.re, meta.filter);
    for (const line of lines) {
      const parsed = parseGenericItem(line, cat);
      const item = {
        category: cat,
        name: parsed.name,
        strength: parsed.strength,
        frequency: parsed.frequency,
        instructions: parsed.instructions,
        status: parsed.status,
        noteSection: meta.section,
        evidence: parsed.evidence || line,
      };
      findings.push(item);
      byCategory[cat].push(item);
    }
  }

  return {
    findings,
    byCategory,
    counts: Object.fromEntries(
      cats.map((c) => [c, (byCategory[c] || []).length]),
    ),
  };
}

function extractSectionItems(text, sectionRe, lineFilter) {
  const match = String(text || "").match(sectionRe);
  if (!match) {
    noteReject("no_section");
    return [];
  }

  const body = match[1] || "";
  const items = [];
  for (const raw of body.split(/\n+/)) {
    const line = cleanLine(raw);
    if (!line) continue;
    // Stop if we hit another section header mid-body
    if (/^(assessment|plan|medications?|allergies|hpi|vitals|labs)\b/i.test(line) && line.endsWith(":")) {
      break;
    }
    if (!lineFilter(line)) {
      noteReject("line_filtered");
      continue;
    }
    items.push(line);
    if (items.length >= MAX_ITEMS) {
      noteReject("item_limit");
      break;
    }
  }
  return items;
}

function sourceRefFromEvidence(evidence) {
  return {
    evidenceId: evidence.evidenceId || null,
    noteId: evidence.noteId || null,
    encounterId: evidence.encounterId || null,
    dateOfService: evidence.dateOfService || null,
    noteStatus: evidence.noteStatus || null,
    sourceType: evidence.sourceType || null,
  };
}

/**
 * Extract medication lines from recent authorized progress notes.
 * @returns {Promise<{ found: boolean, items: object[], scannedNotes: number, message?: string }>}
 */
async function getDocumentedMedications(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);

  const limit = clampLimit(
    options.noteLimit != null ? options.noteLimit : DEFAULT_NOTE_SCAN,
    DEFAULT_NOTE_SCAN,
  );
  const notes = await listProgressNotes(pool, clinicalContext, {
    limit: Math.min(limit, MAX_NOTE_SCAN),
    signedOnly: Boolean(options.signedOnly),
  });

  const items = [];
  const seen = new Set();

  for (const evidence of notes) {
    const text = noteTextChannels(evidence);
    const lines = extractSectionItems(
      text,
      MEDICATION_SECTION_RE,
      looksLikeMedicationLine,
    );
    for (const line of lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) {
        noteReject("duplicate_line");
        continue;
      }
      seen.add(key);
      items.push({
        text: line,
        factType: "medication",
        ...sourceRefFromEvidence(evidence),
      });
      if (items.length >= MAX_ITEMS) break;
    }
    if (items.length >= MAX_ITEMS) break;
  }

  const payload = {
    found: items.length > 0,
    scannedNotes: notes.length,
    count: items.length,
    items,
    message:
      items.length === 0
        ? notes.length === 0
          ? "No eligible progress notes were retrieved for this patient."
          : "No medication section was found in the retrieved progress notes."
        : undefined,
  };
  noteRetrieval({ method: "note_section", candidates: notes.length, accepted: items.length });
  return payload;
}

/**
 * Extract diagnosis / assessment lines from recent authorized progress notes.
 */
async function getDocumentedDiagnoses(pool, clinicalContext, options = {}) {
  requireReadablePatientContext(clinicalContext);

  const limit = clampLimit(
    options.noteLimit != null ? options.noteLimit : DEFAULT_NOTE_SCAN,
    DEFAULT_NOTE_SCAN,
  );
  const notes = await listProgressNotes(pool, clinicalContext, {
    limit: Math.min(limit, MAX_NOTE_SCAN),
    signedOnly: Boolean(options.signedOnly),
  });

  const items = [];
  const seen = new Set();

  for (const evidence of notes) {
    const text = noteTextChannels(evidence);
    const lines = extractSectionItems(
      text,
      DIAGNOSIS_SECTION_RE,
      looksLikeDiagnosisLine,
    );
    for (const line of lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) {
        noteReject("duplicate_line");
        continue;
      }
      seen.add(key);
      items.push({
        text: line,
        factType: "diagnosis",
        ...sourceRefFromEvidence(evidence),
      });
      if (items.length >= MAX_ITEMS) break;
    }
    if (items.length >= MAX_ITEMS) break;
  }

  const payload = {
    found: items.length > 0,
    scannedNotes: notes.length,
    count: items.length,
    items,
    message:
      items.length === 0
        ? notes.length === 0
          ? "No eligible progress notes were retrieved for this patient."
          : "No assessment/diagnosis section was found in the retrieved progress notes."
        : undefined,
  };
  noteRetrieval({ method: "note_section", candidates: notes.length, accepted: items.length });
  return payload;
}

module.exports = {
  DEFAULT_NOTE_SCAN,
  MAX_NOTE_SCAN,
  CATEGORY,
  ALL_CATEGORIES,
  MEDICATION_SECTION_RE,
  DIAGNOSIS_SECTION_RE,
  LAB_SECTION_RE,
  IMAGING_SECTION_RE,
  PROCEDURE_SECTION_RE,
  REFERRAL_SECTION_RE,
  FOLLOWUP_SECTION_RE,
  extractSectionItems,
  extractStructuredFactsFromText,
  parseMedicationAttributes,
  classifyLabStatus,
  classifyImagingStatus,
  looksLikeMedicationLine,
  looksLikeDiagnosisLine,
  looksLikeClinicalLine,
  getDocumentedMedications,
  getDocumentedDiagnoses,
  noteTextChannels,
};
