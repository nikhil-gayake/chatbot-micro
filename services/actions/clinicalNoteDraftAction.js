// =====================================================
// SAVE / UPDATE CLINICAL NOTE DRAFT (chatbot → backend)
// =====================================================
// Generate draft in chat, preview, confirm, then POST /notes
// as unsigned Draft only. Never signs or finalizes.

const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const {
  loadAuthorizedEncounter,
} = require("./encounterSeenAction");
const {
  getMainClinicalNoteForEncounter,
} = require("../clinicalNoteSourceService");
const { runChatEngine } = require("../aiChatEngine");
const { logInfo } = require("../../utils/safeLog");
const { formatDateForDisplay } = require("../../utils/patientUtils");
const {
  readAuthorizedPatientDemographics,
} = require("../../utils/patientFetch");

const METHOD_NAME = "save_encounter_clinical_note_draft";

const RESTRICTED_NOTE_STATUSES = new Set([
  "final",
  "signed",
  "complete",
  "completed",
]);

/** Same separator block LandingNoteEditor / NoteEditor use */
const PATIENT_INFO_SEPARATOR =
  "============================================================";

const PATIENT_HEADER_DETECT_RE = /PATIENT\s+INFORMATION/i;

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function escapeHtmlText(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDobMmDdYyyy(dob) {
  const ymd = formatDateForDisplay(dob);
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd || "";
  return `${m[2]}/${m[3]}/${m[1]}`;
}

function formatPatientDisplayName(patient = {}) {
  if (patient.name) return String(patient.name).trim();
  if (patient.patient_name) return String(patient.patient_name).trim();
  if (patient.patientName) return String(patient.patientName).trim();
  const first = String(patient.first_name || patient.firstName || "").trim();
  const last = String(patient.last_name || patient.lastName || "").trim();
  if (last && first) return `${last}, ${first}`;
  return last || first || "Unknown";
}

/**
 * Build the default PATIENT INFORMATION block (matches LandingNoteEditor.buildPatientHeader).
 */
function buildPatientHeaderHtml(fields = {}) {
  const patientName = escapeHtmlText(formatPatientDisplayName(fields));
  const mrn = escapeHtmlText(fields.mrn || fields.MRN || "");
  const fin = escapeHtmlText(fields.fin || fields.FIN || "");
  const dob = escapeHtmlText(
    fields.dobDisplay || formatDobMmDdYyyy(fields.dob || fields.converted_dob),
  );

  return [
    `<p>${PATIENT_INFO_SEPARATOR}</p>`,
    `<p>PATIENT INFORMATION</p>`,
    `<p>${PATIENT_INFO_SEPARATOR}</p>`,
    `<p>Patient Name : ${patientName}</p>`,
    `<p>MRN : ${mrn}</p>`,
    `<p>FIN : ${fin}</p>`,
    `<p>DOB : ${dob}</p>`,
    `<p>${PATIENT_INFO_SEPARATOR}</p>`,
    `<p>&nbsp;</p>`,
    `<p><br></p>`,
  ].join("");
}

function looksLikeHtml(text = "") {
  return /<\/?[a-z][\s\S]*>/i.test(String(text || ""));
}

/** Convert plain LLM draft lines into Quill-friendly HTML paragraphs. */
function plainTextToNoteHtml(text = "") {
  const raw = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return "";
  if (looksLikeHtml(raw)) return raw;

  return raw
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtmlText(line)}</p>`)
    .join("");
}

/**
 * Strip a PATIENT INFORMATION header block from draft text/HTML so we don't duplicate it.
 */
function stripPatientHeader(content = "") {
  const text = String(content || "");
  if (!text || !PATIENT_HEADER_DETECT_RE.test(text)) return text;

  // HTML path: remove separator + PATIENT INFORMATION + fields through closing separator
  const htmlBlockRe =
    /(?:<p>\s*)?=+\s*(?:<\/p>\s*)?(?:<p>\s*)?PATIENT\s+INFORMATION(?:\s*<\/p>)?(?:<p>\s*)?=+\s*(?:<\/p>)?[\s\S]*?(?:<p>\s*)?=+\s*(?:<\/p>)?/i;
  let cleaned = text.replace(htmlBlockRe, "");

  // Plain-text path
  const plainBlockRe =
    /=+\s*\n?\s*PATIENT\s+INFORMATION\s*\n?\s*=+[\s\S]*?=+(?:\s*\n)?/i;
  cleaned = cleaned.replace(plainBlockRe, "");

  return cleaned.replace(/^(?:\s|<p><br\s*\/?><\/p>|<p>&nbsp;<\/p>)+/i, "").trim();
}

/**
 * Extract the existing PATIENT INFORMATION HTML block (including trailing blank paragraphs).
 */
function extractPatientHeaderHtml(existing = "") {
  const text = String(existing || "");
  if (!text || !PATIENT_HEADER_DETECT_RE.test(text)) return "";

  const htmlBlockRe =
    /((?:<p>\s*)?=+\s*(?:<\/p>\s*)?(?:<p>\s*)?PATIENT\s+INFORMATION(?:\s*<\/p>)?(?:<p>\s*)?=+\s*(?:<\/p>)?[\s\S]*?(?:<p>\s*)?=+\s*(?:<\/p>)?(?:\s*<p>(?:&nbsp;|<br\s*\/?>)?<\/p>)*)/i;
  const m = text.match(htmlBlockRe);
  if (m?.[1]) return m[1].trim();

  // Plain → wrap into HTML header fields best-effort
  const plainBlockRe =
    /(=+\s*\n?\s*PATIENT\s+INFORMATION\s*\n?\s*=+[\s\S]*?=+)/i;
  const pm = text.match(plainBlockRe);
  if (!pm?.[1]) return "";
  return plainTextToNoteHtml(pm[1]) + `<p>&nbsp;</p><p><br></p>`;
}

/**
 * Resolve demographics for the header (patient row + encounter MRN/FIN).
 */
async function resolvePatientHeaderFields(
  pool,
  clinicalContext,
  encounter = {},
  existing = null,
) {
  let patient = null;
  try {
    patient = await readAuthorizedPatientDemographics(pool, clinicalContext, {
      recheckOwnership: false,
    });
  } catch {
    patient = null;
  }

  // Encounter FIN/MRN — prefer dedicated query; fall back to known fields
  let encounterMrn = existing?.mrn || encounter?.mrn || "";
  let encounterFin = encounter?.fin || "";
  if (pool?.execute && clinicalContext?.patientId && encounter?.id) {
    try {
      const [rows] = await pool.execute(
        `
          SELECT e.mrn, e.fin
          FROM public.encounters e
          INNER JOIN public.locations l ON l.id = e.location_id
          WHERE e.id = ?
            AND e.patient_id = ?
            AND l.practice_id = ?
          LIMIT 1
        `,
        [
          encounter.id,
          clinicalContext.patientId,
          clinicalContext.practiceId,
        ],
      );
      if (rows?.[0]) {
        encounterMrn = rows[0].mrn || encounterMrn;
        encounterFin = rows[0].fin || encounterFin;
      }
    } catch {
      // memory pools / offline tests may not stub this query
    }
  }

  return {
    first_name: patient?.first_name || "",
    last_name: patient?.last_name || "",
    dob: patient?.dob || "",
    mrn: encounterMrn || patient?.mrn || "",
    fin: encounterFin || "",
  };
}

/**
 * Ensure chatbot draft content is saved UNDER the default patient header
 * (same shape NoteEditor / LandingNoteEditor expect).
 */
function ensureDraftUnderPatientHeader({
  draftText,
  existingNoteHtml = "",
  patientFields = {},
} = {}) {
  const bodyHtml = plainTextToNoteHtml(stripPatientHeader(draftText));
  if (!bodyHtml) {
    // Still persist a header-only shell when facts somehow empty after strip
    const existingHeader = extractPatientHeaderHtml(existingNoteHtml);
    return existingHeader || buildPatientHeaderHtml(patientFields);
  }

  const existingHeader = extractPatientHeaderHtml(existingNoteHtml);
  const header = existingHeader || buildPatientHeaderHtml(patientFields);
  return `${header}${bodyHtml}`;
}

/** Named note types used to detect create/generate draft writes. */
const CREATEABLE_NOTE_TYPE_RE =
  /\b(imc\b[\s\S]{0,40}\b(?:consult(?:ation)?\s+)?note|consult(?:ation)?\s+note|progress\s+note|clinical\s+note|soap\s+note|h\s*&\s*p|history\s+and\s+physical|discharge\s+(?:summary|note)|note)\b/i;

/**
 * Explicit note-generation verbs (create / generate / prepare / convert).
 * Includes common typos (Genreate / Genereate) so Global Chat paste+command
 * never falls through to practice worklist / bulk review.
 */
const CREATE_NOTE_VERB_RE =
  /\b(create|generate|genreate|genereate|generat|prepare|convert|draft|write)\b/i;

/** Verb tokens reused in multi-pattern create detection (keep in sync with RE). */
const CREATE_NOTE_VERB_ALT =
  "create|generate|genreate|genereate|generat|prepare|convert|draft|write";

/**
 * Detect generate/save/update clinical note draft write intents.
 * IMC Consult / consultation-note generation is handled by
 * save_encounter_sticky_note (detectSaveStickyNoteIntent) — not this method.
 * Progress / SOAP / generic clinical note drafts still match here.
 * Bare "summarize the note" / retrieval-only must NOT match.
 */
function detectSaveClinicalNoteDraftIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Sticky Note create is a separate method — never steal those prompts
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("./stickyNoteSaveAction");
    if (detectSaveStickyNoteIntent(prompt)?.matched) return null;
  } catch {
    // sticky detector optional during partial loads
  }

  const hasNote = CREATEABLE_NOTE_TYPE_RE.test(lower);
  if (!hasNote) return null;

  // Explicit persist / unsigned-save language
  const wantsPersist =
    /\b(save|update|persist|overwrite|write\s+back|commit)\b/.test(lower) ||
    /\bsave\s+or\s+update\b/.test(lower) ||
    /\bwithout\s+sign(?:ing)?\b/.test(lower);

  // Create/generate/prepare/convert may be at START or END of a large paste
  // (clinicians often paste vitals/H&P first, then "Create a IMC Consult Note").
  const instructionHead = lower.slice(0, 500);
  const instructionTail = lower.slice(-500);
  const createCommandLines = lower
    .split(/\n/)
    .filter(
      (line) =>
        CREATE_NOTE_VERB_RE.test(line) && CREATEABLE_NOTE_TYPE_RE.test(line),
    )
    .slice(0, 8)
    .join("\n");
  const instructionFocus = `${instructionHead}\n${instructionTail}\n${createCommandLines}`;

  const namedNoteTarget =
    /\b(imc\b[\s\S]{0,40}\bnote|consult(?:ation)?\s+note|progress\s+note|clinical\s+note|soap\s+note)\b/;

  const createThenNoteRe = new RegExp(
    `\\b(?:${CREATE_NOTE_VERB_ALT})\\b[\\s\\S]{0,100}\\b(imc\\b[\\s\\S]{0,40}\\bnote|consult(?:ation)?\\s+note|progress\\s+note|clinical\\s+note|soap\\s+note)\\b`,
  );
  const noteThenCreateRe = new RegExp(
    `\\b(imc\\b[\\s\\S]{0,40}\\bnote|consult(?:ation)?\\s+note|progress\\s+note|clinical\\s+note|soap\\s+note)\\b[\\s\\S]{0,60}\\b(?:${CREATE_NOTE_VERB_ALT}|create|generate|prepare|convert)\\b`,
  );

  const wantsCreateDraft =
    (CREATE_NOTE_VERB_RE.test(instructionFocus) &&
      CREATEABLE_NOTE_TYPE_RE.test(instructionFocus)) ||
    createThenNoteRe.test(lower) ||
    noteThenCreateRe.test(lower) ||
    // "Convert this into an IMC consult note" / "… using this information"
    (/\bconvert\b[\s\S]{0,40}\binto\b/.test(lower) &&
      namedNoteTarget.test(lower)) ||
    // "Summarize this clinical document into an IMC Consult Note"
    (/\bsummarize\b[\s\S]{0,100}\binto\b/.test(lower) &&
      namedNoteTarget.test(lower)) ||
    (/\b(using this information|from the above|from the pasted|from (?:the )?details above|from the (?:above|pasted|supplied) (?:text|document|information))\b/.test(
      lower,
    ) &&
      namedNoteTarget.test(lower) &&
      (CREATE_NOTE_VERB_RE.test(lower) || /\bsummarize\b/.test(lower)));

  if (!wantsPersist && !wantsCreateDraft) return null;

  // Status / signing-only questions are not this method
  if (
    /\b(sign|unsign|finalize)\b/.test(lower) &&
    !CREATE_NOTE_VERB_RE.test(lower) &&
    !/\b(save|update|draft|prepare)\b/.test(lower)
  ) {
    return null;
  }

  // Phase 2.6 / 2.7 — free-prompt note edits use dedicated modify methods.
  // IMPORTANT: clinical pastes often include section headers like
  // "Case summary:" / "Assessment" — those must NOT cancel an explicit
  // create/generate command (e.g. trailing "Create a IMC Consult Note").
  if (
    !wantsCreateDraft &&
    !wantsPersist &&
    /\b(summarized?\s+notes?|rewrite\s+the\s+summary)\b/.test(lower)
  ) {
    return null;
  }

  // Retrieval-only ("provide / give me the note") is not create/save
  if (
    /\b(provide|give|show|display|fetch|retrieve|open)\b/.test(instructionFocus) &&
    !CREATE_NOTE_VERB_RE.test(instructionFocus) &&
    !/\b(save|update|prepare|draft|summarize)\b/.test(instructionFocus)
  ) {
    return null;
  }

  const isDraftGenerateOrSave =
    CREATE_NOTE_VERB_RE.test(lower) ||
    /\b(save|persist|summarize)\b/.test(lower) ||
    /\bsave\s+or\s+update\b/.test(lower);

  if (
    !isDraftGenerateOrSave &&
    (/\boriginal\s+notes?\b/.test(lower) ||
      /\bhpi\b/.test(lower) ||
      /\b(examination|physical\s+exam)\s+section\b/.test(lower) ||
      (/\b(assessment|plan|follow[\s-]?up)\s+section\b/.test(lower) &&
        !/\b(save|generate|genreate|create|persist|prepare|convert|summarize)\b/.test(
          lower,
        )))
  ) {
    return null;
  }

  return { matched: true };
}

/**
 * Normalize pasted DOB tokens (MM/DD/YYYY, YYYY-MM-DD, etc.) to YYYY-MM-DD.
 * Used only for authorized practice patient lookup — never as encounter IDs.
 */
function normalizePastedDobToYmd(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (us) {
    const mm = String(us[1]).padStart(2, "0");
    const dd = String(us[2]).padStart(2, "0");
    return `${us[3]}-${mm}-${dd}`;
  }
  const euro = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2})$/);
  if (euro) {
    // Ambiguous 2-digit year — skip rather than guess
    return null;
  }
  return null;
}

/**
 * Build a practice-scoped patient search query from pasted clinical identity
 * hints. Never treats CSN / Visit number as TiaMD encounter or patient IDs.
 */
function buildPatientLookupQueryFromClinicalHints(hints) {
  if (!hints) return null;
  const query = {};
  if (hints.mrn) query.mrn = String(hints.mrn).trim();
  if (hints.fullName) query.name = String(hints.fullName).trim();
  const dobYmd = normalizePastedDobToYmd(hints.dob);
  if (dobYmd) query.dob = dobYmd;
  if (!query.mrn && !query.name && !query.dob) return null;
  return query;
}

/**
 * True when a prior user turn looks like pasted raw clinical source text
 * (not a short command). Used to recover facts when the create command is
 * alone on the follow-up turn.
 */
function looksLikeRawClinicalPaste(text) {
  const raw = String(text || "").trim();
  if (raw.length < 120) return false;
  if (detectSaveClinicalNoteDraftIntent(raw) && raw.length < 280) return false;
  const lower = raw.toLowerCase();
  const markers = [
    /\bchief\s+complaint\b/,
    /\bhpi\b/,
    /\bhistory\s+of\s+present\s+illness\b/,
    /\bphysical\s+exam/,
    /\bvitals?\b/,
    /\bmedications?\b/,
    /\bassessment\b/,
    /\brecommendations?\b/,
    /\bros\b/,
    /\breview\s+of\s+systems\b/,
    /\blabs?\b/,
    /\bimaging\b/,
    /\bnihss\b/,
    /\bcase\s+summary\b/,
    /\bflowsheets?\b/,
  ];
  let hits = 0;
  for (const re of markers) {
    if (re.test(lower)) hits += 1;
  }
  return hits >= 2 || (hits >= 1 && raw.length >= 400);
}

function detectNoteType(prompt) {
  const lower = String(prompt || "").toLowerCase();
  if (/\bimc\b/.test(lower) && /\bprogress\b/.test(lower)) {
    return "imc_progress_note";
  }
  if (/\bimc\b/.test(lower) && /\b(consult|note)\b/.test(lower)) {
    return "imc_consult_note";
  }
  if (lower.includes("progress note")) return "progress_note";
  if (lower.includes("soap")) return "soap";
  if (
    lower.includes("h&p") ||
    lower.includes("history and physical") ||
    lower.includes("history & physical")
  ) {
    return "history_physical";
  }
  if (lower.includes("consult")) return "consultation_note";
  if (lower.includes("discharge")) return "discharge_summary";
  return "progress_note";
}

/**
 * Strip instruction boilerplate / chat chrome; keep clinician-supplied clinical text.
 */
function extractClinicalFactsFromPrompt(prompt) {
  const raw = String(prompt || "").trim();
  if (!raw) return "";

  let text = raw
    // Drop exported chat chrome / ready-message tips if pasted into the composer
    .replace(
      /^[\s\S]*?\nYou:\s*/i,
      (m) => (m.length < raw.length * 0.5 ? "" : m),
    )
    .replace(
      /^.*\bTry:\s*encounter list\b[^\n]*\n+/im,
      "",
    )
    .replace(
      /\n(?:Create|Generate|Genreate|Genereate|Generat|Prepare|Convert|Draft|Write|Summarize)\b[^\n]{0,160}\b(?:IMC\b[^\n]{0,40})?(?:consult(?:ation)?\s+)?note[^\n]*$/i,
      "",
    )
    .replace(
      /^(?:Create|Generate|Genreate|Genereate|Generat|Prepare|Convert|Draft|Write|Summarize)\b[^\n]{0,160}\b(?:IMC\b[^\n]{0,40})?(?:consult(?:ation)?\s+)?note[^\n]*[:.]?\s*/i,
      "",
    )
    .replace(
      /^[\s\S]*?\b(?:generate|genreate|genereate|generat|create|prepare|draft|write|update|convert|summarize)\b[\s\S]{0,120}?\bnote\b[^\n]*[:.]?\s*/i,
      "",
    )
    .replace(
      /\b(?:save|update|persist)\b[\s\S]{0,80}?\b(?:note|encounter)\b[^\n]*/gi,
      "",
    )
    .replace(/\bdo\s+not\s+sign\b[^\n]*/gi, "")
    .replace(/\bwithout\s+signing\b[^\n]*/gi, "")
    .replace(
      /\borganize\s+it\s+into\s+appropriate\s+clinical\s+sections[^\n]*/gi,
      "",
    )
    .replace(
      /\bdo\s+not\s+add\s+clinical\s+facts\s+that\s+were\s+not\s+provided[^\n]*/gi,
      "",
    )
    .replace(
      /\bupdate\s+the\s+existing\s+clinical\s+note[\s\S]{0,200}?:/gi,
      "",
    )
    .replace(
      /\b(?:using this information|from the above details|from the pasted)\b[^\n]*/gi,
      "",
    )
    .trim();

  // If stripping removed everything, fall back to full prompt (LLM still
  // instructed not to invent facts).
  if (text.length < 40) text = raw;
  return text.slice(0, 12000);
}

/**
 * Collect authoritative clinical source text from the current prompt and
 * same-session prior user turns (never assistant tips / other patients'
 * unrelated chat chrome alone).
 */
function collectClinicalFactsFromPromptAndHistory(prompt, history = []) {
  const current = String(prompt || "").trim();
  let facts = extractClinicalFactsFromPrompt(current);
  if (facts && facts.length >= 80 && looksLikeRawClinicalPaste(facts)) {
    return facts;
  }
  if (facts && facts.length >= 200) return facts;

  if (!Array.isArray(history) || !history.length) return facts || "";

  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (!turn || turn.role !== "user") continue;
    const prev = String(turn.content || "").trim();
    if (!prev || prev === current) continue;

    // Prefer prior create+paste turns, else large clinical pastes
    if (detectSaveClinicalNoteDraftIntent(prev) || looksLikeRawClinicalPaste(prev)) {
      const priorFacts = extractClinicalFactsFromPrompt(prev);
      if (priorFacts && priorFacts.length >= 40) {
        // If current turn also had short facts, keep prior as source of truth
        if (!facts || facts.length < 80 || priorFacts.length > facts.length) {
          return priorFacts;
        }
      }
    }
  }
  return facts || "";
}

/**
 * StickyNoteModal / notes API expect MM-DD-YYYY (dashes).
 * node-pg often returns DATE as a JS Date — String(date) is NOT ISO and
 * must not be sent to sticky-note (breaks main-note DOS match + summary job).
 */
function formatDosForNotesApi(dos) {
  const pad = (n) => String(n).padStart(2, "0");
  const fromDate = (d) => {
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
    // Use UTC date parts for DATE-only values (pg midnight UTC).
    return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${d.getUTCFullYear()}`;
  };

  if (dos instanceof Date) {
    const formatted = fromDate(dos);
    if (formatted) return formatted;
  }

  if (!dos) {
    const d = new Date();
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${d.getFullYear()}`;
  }

  const s = String(dos).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[2]}-${iso[3]}-${iso[1]}`;

  const mdy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (mdy) {
    return `${pad(Number(mdy[1]))}-${pad(Number(mdy[2]))}-${mdy[3]}`;
  }

  const parsed = new Date(s);
  const fromParsed = fromDate(parsed);
  if (fromParsed) return fromParsed;

  // Last resort: slash → dash (already MM-DD-YYYY-like)
  return s.replace(/\//g, "-");
}

function normalizeIdentityToken(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\b(dr|mr|mrs|ms|miss|md|do|np|pa)\b\.?/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract patient-identity hints from clinician-pasted clinical content.
 * Used only to BLOCK mismatched chart writes — never to switch context.
 * Prefer labeled Patient Name / MRN / DOB. Also catch high-confidence
 * "Name is a N-year-old …" introductions in case summaries.
 */
function extractIdentityHintsFromClinicalText(text) {
  const raw = String(text || "");
  if (!raw.trim()) return null;

  const hints = {
    fullName: null,
    mrn: null,
    dob: null,
    age: null,
    gender: null,
  };

  const mrnMatch = raw.match(
    /\b(?:mrn|medical\s*record\s*(?:number|#)?)\s*[:#-]?\s*([A-Za-z0-9\-]+)/i,
  );
  if (mrnMatch) hints.mrn = String(mrnMatch[1] || "").trim();

  const dobMatch = raw.match(
    /\b(?:dob|date\s*of\s*birth)\s*[:\-]?\s*([0-9]{1,4}[\/\-][0-9]{1,2}[\/\-][0-9]{1,4})/i,
  );
  if (dobMatch) hints.dob = String(dobMatch[1] || "").trim();

  const ageLabeled = raw.match(/\bage\s*[:\-]?\s*(\d{1,3})\b/i);
  if (ageLabeled) {
    const age = Number(ageLabeled[1]);
    if (Number.isFinite(age) && age > 0 && age < 130) hints.age = age;
  }

  const genderLabeled = raw.match(
    /\b(?:sex|gender)\s*[:\-]?\s*(male|female|m|f|man|woman)\b/i,
  );
  if (genderLabeled) {
    const g = String(genderLabeled[1] || "").toLowerCase();
    hints.gender =
      g === "m" || g === "male" || g === "man"
        ? "Male"
        : g === "f" || g === "female" || g === "woman"
          ? "Female"
          : null;
  }

  const nameMatch =
    raw.match(/\bpatient\s*name\s*[:\-]\s*([^\n\r]+)/i) ||
    raw.match(/(?:^|\n)\s*name\s*[:\-]\s*([^\n\r]+)/i);

  if (nameMatch) {
    let name = String(nameMatch[1] || "").trim();
    name = name
      .split(/\b(?:MRN|DOB|Age|Sex|Gender|FIN|Date\s*of\s*Birth)\b/i)[0]
      .replace(/[|;].*$/, "")
      .replace(/\s+/g, " ")
      .replace(/^[\s,:.\-]+|[\s,:.\-]+$/g, "")
      .trim();
    // Ignore non-name leftovers
    if (name && /[A-Za-z]{2,}/.test(name) && name.split(/\s+/).length <= 6) {
      hints.fullName = name;
    }
  }

  // High-confidence clinical intro: "Ronald C Oster is a 79-year-old male…"
  // or after "Case summary:" — never used to switch patients, only to block.
  const intro = raw.match(
    /(?:^|\n)\s*(?:case\s+summary\s*[:\-]?\s*)?([A-Z][a-z]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z]+)+)\s+is\s+an?\s+(\d{1,3})[\s-]*year[\s-]*old(?:\s+(male|female|man|woman|boy|girl))?\b/m,
  );
  if (intro) {
    if (!hints.fullName) {
      const name = String(intro[1] || "")
        .replace(/\s+/g, " ")
        .trim();
      if (
        name &&
        name.split(/\s+/).length >= 2 &&
        name.split(/\s+/).length <= 5 &&
        !/^(chief|patient|history|physical|assessment|review|case)\b/i.test(name)
      ) {
        hints.fullName = name;
      }
    }
    if (hints.age == null && intro[2]) {
      const age = Number(intro[2]);
      if (Number.isFinite(age) && age > 0 && age < 130) hints.age = age;
    }
    if (!hints.gender && intro[3]) {
      const g = String(intro[3]).toLowerCase();
      hints.gender =
        g === "male" || g === "man" || g === "boy"
          ? "Male"
          : g === "female" || g === "woman" || g === "girl"
            ? "Female"
            : null;
    }
  }

  if (!hints.fullName && !hints.mrn && !hints.dob && hints.age == null) {
    return null;
  }
  return hints;
}

/**
 * Structured identity-mismatch card for the Tia chatbot UI.
 * Selected patient/encounter come from trusted session context only.
 * Document fields are unverified extracts — never treated as chart truth.
 */
function buildPatientIdentityMismatchCard({
  identity = null,
  encounter = null,
} = {}) {
  const active = identity?.active || {};
  const hints = identity?.hints || {};
  const selectedName =
    `${active.lastName || ""}${
      active.lastName && active.firstName ? ", " : ""
    }${active.firstName || ""}`.trim() || null;

  const selectedPatient = {
    name: selectedName,
    mrn: active.mrn || null,
    dob: active.dob || null,
    encounterDos:
      encounter?.date_of_service || encounter?.dateOfService || null,
    location: encounter?.location_name || encounter?.locationName || null,
    verified: true,
    badge: "TiaMD Selected Patient",
  };

  const documentPatient = {
    unverified: true,
    badge: "Unverified Document Information",
  };
  if (hints.fullName) documentPatient.name = String(hints.fullName).trim();
  if (hints.mrn) documentPatient.mrn = String(hints.mrn).trim();
  if (hints.dob) documentPatient.dob = String(hints.dob).trim();
  if (hints.age != null && Number.isFinite(Number(hints.age))) {
    documentPatient.age = Number(hints.age);
  }
  if (hints.gender) documentPatient.gender = String(hints.gender).trim();

  const hasDocumentIdentity = Boolean(
    documentPatient.name ||
      documentPatient.mrn ||
      documentPatient.dob ||
      documentPatient.age != null,
  );

  const description = hasDocumentIdentity
    ? "The supplied clinical document appears to identify a different patient than the currently selected encounter."
    : "Unable to verify the patient identity from the supplied clinical text. Please review the document and selected encounter before continuing.";

  return {
    code: "PATIENT_IDENTITY_MISMATCH",
    title: "Patient Identity Mismatch",
    verificationRequired: true,
    description,
    selectedPatient,
    documentPatient: hasDocumentIdentity ? documentPatient : null,
    conflict: {
      selectedLabel: selectedName || "Selected patient",
      documentLabel:
        documentPatient.name ||
        (documentPatient.mrn ? `MRN ${documentPatient.mrn}` : null) ||
        "Document patient",
    },
    safetyStatus: [
      "Sticky Note was not created.",
      "No clinical note was modified.",
      "Selected patient was not changed.",
      "Encounter context was not changed.",
    ],
    actionBlocked: true,
    actions: [
      { id: "change_selected_patient", label: "Change Selected Patient" },
      { id: "review_clinical_text", label: "Review Clinical Text" },
    ],
    message:
      identity?.message ||
      "Patient identity mismatch detected. No chart write was performed.",
  };
}

function encodeIdentityMismatchMarker(card) {
  if (!card || typeof card !== "object") return "";
  try {
    return `<<CHATBOT_IDENTITY_MISMATCH:${JSON.stringify(card)}>>`;
  } catch {
    return "";
  }
}

function namesLikelySame(activeFirst, activeLast, hintedFullName) {
  const hinted = normalizeIdentityToken(hintedFullName);
  const first = normalizeIdentityToken(activeFirst);
  const last = normalizeIdentityToken(activeLast);
  if (!hinted) return true;
  if (!first && !last) return true;

  const commaForm = String(hintedFullName || "").includes(",");
  const tokens = hinted.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;

  // Single token → treat as last-name-only hint
  if (tokens.length === 1) {
    return !last || tokens[0] === last;
  }

  if (commaForm) {
    const hLast = tokens[0];
    const hFirst = tokens[1] || "";
    if (last && hLast && last !== hLast) return false;
    if (
      first &&
      hFirst &&
      first !== hFirst &&
      !first.startsWith(hFirst) &&
      !hFirst.startsWith(first)
    ) {
      return false;
    }
    return true;
  }

  const hintedLast = tokens[tokens.length - 1];
  const hintedFirst = tokens[0];

  if (last && hintedLast && last !== hintedLast) return false;
  if (
    first &&
    hintedFirst &&
    first !== hintedFirst &&
    !first.startsWith(hintedFirst) &&
    !hintedFirst.startsWith(first)
  ) {
    return false;
  }
  return true;
}

/**
 * Compare pasted clinical identity vs authorized active patient.
 * @returns {{ ok: true } | { ok: false, message: string, hints: object, active: object }}
 */
function evaluateClinicalIdentityMatch(activePatient, clinicalText) {
  const hints = extractIdentityHintsFromClinicalText(clinicalText);
  if (!hints) return { ok: true, hints: null };

  const active = {
    firstName: activePatient?.first_name || activePatient?.firstName || "",
    lastName: activePatient?.last_name || activePatient?.lastName || "",
    mrn: activePatient?.mrn || "",
    dob: activePatient?.dob || "",
  };
  const activeLabel =
    `${active.lastName}${active.lastName && active.firstName ? ", " : ""}${active.firstName}`.trim() ||
    "the selected patient";

  if (hints.mrn && active.mrn) {
    const a = String(active.mrn).replace(/\s+/g, "").toLowerCase();
    const h = String(hints.mrn).replace(/\s+/g, "").toLowerCase();
    if (a && h && a !== h) {
      return {
        ok: false,
        hints,
        active,
        message:
          `Identity mismatch: the supplied clinical content references MRN ${hints.mrn}, ` +
          `but the selected patient is ${activeLabel} (MRN ${active.mrn}). ` +
          `I did not create a note. Verify the correct patient/encounter and try again.`,
      };
    }
  }

  if (hints.fullName && !namesLikelySame(active.firstName, active.lastName, hints.fullName)) {
    return {
      ok: false,
      hints,
      active,
      message:
        `Identity mismatch: the supplied clinical content appears to identify ` +
        `"${hints.fullName}", but the selected patient is ${activeLabel}. ` +
        `I did not create a note or change the selected patient. ` +
        `Please verify the intended patient and encounter, then retry.`,
    };
  }

  return { ok: true, hints, active };
}

async function assertClinicalContentMatchesActivePatient(
  pool,
  clinicalContext,
  clinicalText,
) {
  const demographics = await readAuthorizedPatientDemographics(
    pool,
    clinicalContext,
  );
  const verdict = evaluateClinicalIdentityMatch(demographics, clinicalText);
  return {
    ...verdict,
    activePatientId: clinicalContext?.patientId || null,
  };
}

function isRestrictedNoteStatus(status) {
  const s = String(status || "")
    .trim()
    .toLowerCase();
  return RESTRICTED_NOTE_STATUSES.has(s);
}

/**
 * Resolve encounter for WRITES only.
 * Never falls back to "latest encounter".
 */
function resolveEncounterTargetForWrite({
  prompt,
  history = [],
  clinicalContext = null,
  encounters = [],
} = {}) {
  const {
    extractUuids,
    extractDates,
    matchEncounterByDate,
    encounterIdsFromHistory,
  } = require("./encounterTargetResolver");

  const text = String(prompt || "");
  const promptUuids = extractUuids(text);
  if (promptUuids.length === 1) {
    return { encounterId: promptUuids[0], reason: "explicit_uuid" };
  }
  if (promptUuids.length > 1) {
    return { encounterId: null, reason: "ambiguous_uuid" };
  }

  // Explicit calendar date and/or "today" (practice timezone) — prefer over
  // a sticky UI encounter so "sign today … note" targets today's visit.
  const promptDates = extractDates(text);
  if (/\btoday\b/i.test(text)) {
    try {
      const { clinicTodayYmd } = require("../practiceWorklistService");
      const today = clinicTodayYmd();
      if (today && !promptDates.includes(today)) {
        promptDates.unshift(today);
      }
    } catch {
      // keep ISO dates only if timezone helper unavailable
    }
  }
  if (promptDates.length && encounters.length) {
    const sameDay = encounters.filter(
      (e) =>
        String(e.dateOfService || e.date_of_service || "").slice(0, 10) ===
        String(promptDates[0]).slice(0, 10),
    );
    if (sameDay.length === 1 && sameDay[0]?.encounterId) {
      return {
        encounterId: sameDay[0].encounterId,
        reason: "prompt_date_unique",
      };
    }
    if (sameDay.length > 1) {
      return { encounterId: null, reason: "ambiguous_date" };
    }
    if (sameDay.length === 0 && /\btoday\b/i.test(text)) {
      return { encounterId: null, reason: "no_encounter_on_date" };
    }
  }

  if (clinicalContext?.encounterId) {
    return {
      encounterId: String(clinicalContext.encounterId),
      reason: "context_encounter",
    };
  }

  const listed = encounterIdsFromHistory(history);
  if (listed.length === 1) {
    return { encounterId: listed[0], reason: "single_listed_encounter" };
  }

  if (encounters.length === 1 && encounters[0]?.encounterId) {
    return {
      encounterId: encounters[0].encounterId,
      reason: "sole_patient_encounter",
    };
  }

  return { encounterId: null, reason: "unresolved" };
}

async function assertEncounterEligibleForDraftWrite(
  pool,
  clinicalContext,
  encounterId,
) {
  requireWritablePatientContext(clinicalContext);
  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  if (encounter.is_signed_notes === true) {
    throw new AuthorizationError(
      409,
      "This encounter has signed notes and cannot be modified from chat as a draft.",
    );
  }

  const existing = await getMainClinicalNoteForEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  if (existing && isRestrictedNoteStatus(existing.status)) {
    throw new AuthorizationError(
      409,
      `Existing note status is "${existing.status}". Chat can only save unsigned Draft notes.`,
    );
  }

  return { encounter, existing };
}

async function generateClinicalNoteDraftText({
  clinicalFacts,
  existingNoteText = "",
  noteType = "progress_note",
  operation = "create",
} = {}) {
  const facts = String(clinicalFacts || "").trim();
  if (!facts) {
    throw new AuthorizationError(
      400,
      "No clinical facts were provided to generate a note draft.",
    );
  }

  const existing = String(existingNoteText || "").trim();
  const isImcConsult =
    /imc/i.test(String(noteType || "")) && /consult/i.test(String(noteType || ""));
  const structureGuide = isImcConsult
    ? `
IMC CONSULT NOTE STRUCTURE (include each heading; write "Not provided." when the source text lacks that section):
1. Chief Complaint
2. History of Present Illness
3. Relevant Medical and Surgical History
4. Current Medications
5. Review of Systems
6. Physical Examination
7. Vitals
8. Laboratory and Imaging Results
9. Assessment
10. Plan and Recommendations
`.trim()
    : `
Organize into appropriate clinical sections for NOTE TYPE "${noteType}".
If a typical section has no data in the source, omit it or state "Not provided."
`.trim();

  const prompt = `
You are generating a clinical note DRAFT for a clinician chatbot.

OPERATION: ${operation === "update" ? "UPDATE existing draft (merge)" : "CREATE new draft"}
NOTE TYPE: ${noteType}

USER-SUPPLIED CLINICAL FACTS (authoritative for new content — do not contradict):
"""
${facts.slice(0, 10000)}
"""

EXISTING NOTE CONTENT (chart — preserve unrelated information on update):
"""
${existing ? existing.slice(0, 6000) : "(none)"}
"""

${structureGuide}

STRICT RULES:
1. Do NOT invent diagnoses, vitals, medications, exam findings, labs, ROS negatives, or history not present in the user-supplied facts or existing note.
2. Summarize repetitive content, but preserve clinically important findings, dates, medication names/doses, and investigation values.
3. Do not convert an undocumented examination into a normal exam.
4. Do not assume ROS is negative unless documented.
5. Preserve clinical uncertainty and contradictory findings; do not silently resolve them.
6. Do not introduce new diagnoses or treatment recommendations beyond what the source supports.
7. On UPDATE: add/merge the new facts into relevant sections; do not remove unrelated existing content.
8. On CREATE: build the note only from user-supplied facts.
9. Produce a complete, readable clinical note body — not a short bullet summary only.
10. Do NOT include a PATIENT INFORMATION header, MRN/FIN/DOB block, or separator lines of equals signs — the system prepends that header.
11. Return ONLY the clinical note body (no preamble, no markdown fences, no "here is the note").
`.trim();

  const draft = String((await runChatEngine(prompt)) || "").trim();
  if (!draft) {
    throw new AuthorizationError(502, "Failed to generate clinical note draft");
  }
  return draft;
}

/**
 * Preview (no write). Generates draft if not already in args.
 */
async function previewClinicalNoteDraftSave(pool, clinicalContext, args = {}) {
  requireWritablePatientContext(clinicalContext);
  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const { encounter, existing } = await assertEncounterEligibleForDraftWrite(
    pool,
    clinicalContext,
    encounterId,
  );

  const operation = existing?.noteId ? "update" : "create";
  const noteType = args.noteType || existing?.noteType || detectNoteType(args.hintPrompt || "");
  const clinicalFacts =
    String(args.clinicalFacts || "").trim() ||
    collectClinicalFactsFromPromptAndHistory(
      args.hintPrompt || "",
      args.history || [],
    );

  // Never attach another patient's pasted content to the selected chart
  const identity = await assertClinicalContentMatchesActivePatient(
    pool,
    clinicalContext,
    `${clinicalFacts}\n${args.hintPrompt || ""}\n${args.draftText || ""}`,
  );
  if (!identity.ok) {
    logInfo("clinicalNoteDraft.identity_mismatch", {
      activePatientId: clinicalContext.patientId,
      encounterId: String(encounterId),
      hintedName: identity.hints?.fullName || null,
      hintedMrn: identity.hints?.mrn || null,
    });
    const identityMismatchCard = buildPatientIdentityMismatchCard({
      identity,
      encounter,
    });
    return {
      ok: true,
      noop: true,
      encounterId: String(encounterId),
      previewText: identity.message,
      payload: null,
      identityMismatch: true,
      identityMismatchCard,
    };
  }

  let draftText = String(args.draftText || "").trim();
  if (!draftText) {
    draftText = await generateClinicalNoteDraftText({
      clinicalFacts,
      // Prefer HTML so the model can see the existing patient header when updating
      existingNoteText:
        existing?.rawTranscriptHtml || existing?.rawTranscript || "",
      noteType,
      operation,
    });
  }

  // Always place clinical body under the default PATIENT INFORMATION header
  // (matches LandingNoteEditor / NoteEditor default content).
  const patientFields = await resolvePatientHeaderFields(
    pool,
    clinicalContext,
    encounter,
    existing,
  );
  draftText = ensureDraftUnderPatientHeader({
    draftText,
    existingNoteHtml:
      existing?.rawTranscriptHtml || existing?.rawTranscript || "",
    patientFields,
  });

  const dos = formatDosForNotesApi(
    existing?.dos || encounter.date_of_service || args.dos,
  );
  const specialty =
    args.specialty || existing?.specialty || "General Medicine";

  const previewSnippet =
    draftText.length > 1200 ? `${draftText.slice(0, 1200)}\n…` : draftText;

  const previewText = [
    operation === "update"
      ? "I can UPDATE the existing clinical note as an UNSIGNED DRAFT."
      : "I can CREATE a new clinical note as an UNSIGNED DRAFT.",
    `Patient ID: ${clinicalContext.patientId}`,
    `Encounter ID: ${encounter.id}`,
    `Date of service: ${encounter.date_of_service || dos || "—"}`,
    `Location: ${encounter.location_name || "—"}`,
    existing?.noteId ? `Existing note ID: ${existing.noteId}` : "Existing note: none",
    `Operation: ${operation === "update" ? "Update existing draft" : "Create draft"}`,
    `Status after save: Draft (unsigned) — will NOT sign or finalize`,
    `Note type: ${noteType}`,
    "",
    "Draft content to save:",
    "-----",
    previewSnippet,
    "-----",
    "",
    'Reply "confirm" to save this draft, or "cancel" to abort.',
    "No chart write has been performed yet.",
  ].join("\n");

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    noteId: existing?.noteId || null,
    operation,
    noteType,
    specialty,
    dos,
    clinicalFacts,
    draftText,
    // Forced draft-only flags (never trust LLM for these)
    status: "Draft",
    is_finalize: false,
    trigger_summary: false,
    is_autosave: false,
  };

  logInfo("clinicalNoteDraft.preview", {
    operation,
    encounterId: String(encounter.id),
    hasExisting: Boolean(existing?.noteId),
  });

  return {
    ok: true,
    noop: false,
    encounterId: String(encounter.id),
    previewText,
    payload,
    operation,
    noteId: existing?.noteId || null,
  };
}

/**
 * If draftText is missing the PATIENT INFORMATION header, prepend it
 * (covers execute paths that skip preview generation).
 */
async function attachPatientHeaderToDraftArgs(pool, clinicalContext, args = {}) {
  let draftText = String(args.draftText || "").trim();
  if (!draftText) return args;

  // Preview already finalized with header
  if (
    PATIENT_HEADER_DETECT_RE.test(draftText) &&
    /Patient\s+Name\s*:/i.test(draftText)
  ) {
    args.draftText = draftText;
    return args;
  }

  let existing = null;
  let encounter = { id: args.encounterId };
  try {
    existing = await getMainClinicalNoteForEncounter(
      pool,
      clinicalContext,
      args.encounterId,
    );
  } catch {
    existing = null;
  }
  try {
    encounter = await loadAuthorizedEncounter(
      pool,
      clinicalContext,
      args.encounterId,
    );
  } catch {
    encounter = { id: args.encounterId };
  }

  const patientFields = await resolvePatientHeaderFields(
    pool,
    clinicalContext,
    encounter,
    existing,
  );
  args.draftText = ensureDraftUnderPatientHeader({
    draftText,
    existingNoteHtml:
      existing?.rawTranscriptHtml || existing?.rawTranscript || "",
    patientFields,
  });
  return args;
}

/**
 * Mutate args in-place into a safe POST /notes body (draft only).
 * Called from beforeBackendExecute — same object reference as execute payload.
 */
function applyDraftOnlyBackendArgs(args) {
  const draftText = String(args.draftText || "").trim();
  if (!draftText) {
    throw new AuthorizationError(400, "Draft text is required to save");
  }
  if (!args.encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  // Strip any LLM-supplied dangerous overrides
  delete args.is_finalize;
  delete args.trigger_summary;
  delete args.final_note;
  delete args.summarized_text;

  args.encounter_id = String(args.encounterId);
  args.note_type = args.noteType || args.note_type || "progress_note";
  args.specialty = args.specialty || "General Medicine";
  args.dos = formatDosForNotesApi(args.dos);
  args.transcription_source = "manual";
  args.status = "Draft";
  args.raw_transcript = draftText;
  args.is_finalize = false;
  args.is_autosave = false;
  args.trigger_summary = false;
  args.edited_section = "original";

  return args;
}

/**
 * Offline/unit-test commit path (CHATBOT_WRITE_VIA_BACKEND=0).
 * Simulates persistence into a notes map when pool.notes is present.
 */
async function commitClinicalNoteDraftLocal(pool, clinicalContext, args = {}) {
  requireWritablePatientContext(clinicalContext);
  const { encounter, existing } = await assertEncounterEligibleForDraftWrite(
    pool,
    clinicalContext,
    args.encounterId,
  );

  await attachPatientHeaderToDraftArgs(pool, clinicalContext, args);
  applyDraftOnlyBackendArgs(args);
  const operation = existing?.noteId ? "update" : "create";
  const noteId = existing?.noteId || `note-${encounter.id}`;

  if (pool?.notes instanceof Map) {
    const prev = pool.notes.get(noteId) || {
      noteId,
      encounterId: String(encounter.id),
      raw_transcript: "",
      status: "Draft",
    };
    pool.notes.set(noteId, {
      ...prev,
      noteId,
      encounterId: String(encounter.id),
      raw_transcript: args.raw_transcript,
      status: "Draft",
      note_type: args.note_type,
      specialty: args.specialty,
      dos: args.dos,
      is_finalize: false,
      updated_at: new Date().toISOString(),
    });
  }

  return {
    ok: true,
    via: "local_execute",
    operation,
    encounterId: String(encounter.id),
    noteId: String(noteId),
    status: "Draft",
    signed: false,
    message:
      operation === "update"
        ? `Updated unsigned draft note for encounter ${encounter.date_of_service || encounter.id}. NoteEditor will show the draft after refresh.`
        : `Created unsigned draft note for encounter ${encounter.date_of_service || encounter.id}. NoteEditor will show the draft after refresh.`,
    refresh: {
      type: "clinical_note_draft_saved",
      encounterId: String(encounter.id),
      noteId: String(noteId),
      patientId: String(clinicalContext.patientId),
      status: "Draft",
    },
  };
}

module.exports = {
  METHOD_NAME,
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  extractClinicalFactsFromPrompt,
  collectClinicalFactsFromPromptAndHistory,
  looksLikeRawClinicalPaste,
  extractIdentityHintsFromClinicalText,
  buildPatientIdentityMismatchCard,
  encodeIdentityMismatchMarker,
  normalizePastedDobToYmd,
  buildPatientLookupQueryFromClinicalHints,
  evaluateClinicalIdentityMatch,
  assertClinicalContentMatchesActivePatient,
  formatDosForNotesApi,
  isRestrictedNoteStatus,
  resolveEncounterTargetForWrite,
  assertEncounterEligibleForDraftWrite,
  generateClinicalNoteDraftText,
  previewClinicalNoteDraftSave,
  applyDraftOnlyBackendArgs,
  attachPatientHeaderToDraftArgs,
  buildPatientHeaderHtml,
  ensureDraftUnderPatientHeader,
  stripPatientHeader,
  commitClinicalNoteDraftLocal,
};
