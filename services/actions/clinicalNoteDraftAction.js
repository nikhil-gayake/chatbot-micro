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

/**
 * Detect generate/save/update clinical note draft write intents.
 * Plain "prepare a note" / summarize-only must NOT match.
 */
function detectSaveClinicalNoteDraftIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  const hasNote = /\b(note|soap|progress\s+note|consult(?:ation)?\s+note|h\s*&\s*p|clinical\s+note)\b/.test(
    lower,
  );
  if (!hasNote) return null;

  const wantsPersist =
    /\b(save|update|persist|overwrite|write\s+back|commit)\b/.test(lower) ||
    /\bsave\s+or\s+update\b/.test(lower) ||
    /\bwithout\s+sign(?:ing)?\b/.test(lower);

  if (!wantsPersist) return null;

  // Status / signing-only questions are not this method
  if (
    /\b(sign|unsign|finalize)\b/.test(lower) &&
    !/\b(save|update|generate|draft|prepare|create)\b/.test(lower)
  ) {
    return null;
  }

  // Phase 2.6 / 2.7 — free-prompt note edits use dedicated modify methods.
  // Do not steal Scenario 1 generate+save prompts that mention exam findings.
  if (
    /\b(summarized?\s+notes?|rewrite\s+the\s+summary|summar(?:y|ies)\b)/.test(
      lower,
    )
  ) {
    return null;
  }

  const isDraftGenerateOrSave =
    /\b(generate|create|prepare)\b/.test(lower) ||
    /\b(save|persist)\b/.test(lower) ||
    /\bsave\s+or\s+update\b/.test(lower);

  if (
    !isDraftGenerateOrSave &&
    (/\boriginal\s+notes?\b/.test(lower) ||
      /\bhpi\b/.test(lower) ||
      /\b(examination|physical\s+exam)\s+section\b/.test(lower) ||
      (/\b(assessment|plan|follow[\s-]?up)\s+section\b/.test(lower) &&
        !/\b(save|generate|create|persist)\b/.test(lower)))
  ) {
    return null;
  }

  return { matched: true };
}

function detectNoteType(prompt) {
  const lower = String(prompt || "").toLowerCase();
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
 * Strip instruction boilerplate; keep clinician-supplied clinical text.
 */
function extractClinicalFactsFromPrompt(prompt) {
  const raw = String(prompt || "").trim();
  if (!raw) return "";

  let text = raw
    .replace(
      /^[\s\S]*?\b(?:generate|create|prepare|draft|write|update)\b[\s\S]{0,120}?\bnote\b[^\n]*[:.]?\s*/i,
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
    .trim();

  // If stripping removed everything, fall back to full prompt (LLM still
  // instructed not to invent facts).
  if (text.length < 40) text = raw;
  return text.slice(0, 8000);
}

function formatDosForNotesApi(dos) {
  if (!dos) {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${mm}-${dd}-${d.getFullYear()}`;
  }
  const s = String(dos).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[2]}-${iso[3]}-${iso[1]}`;
  // Already MM-DD-YYYY or similar
  return s.replace(/\//g, "-");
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
  const prompt = `
You are generating a clinical note DRAFT for a clinician chatbot.

OPERATION: ${operation === "update" ? "UPDATE existing draft (merge)" : "CREATE new draft"}
NOTE TYPE: ${noteType}

USER-SUPPLIED CLINICAL FACTS (authoritative for new content — do not contradict):
"""
${facts.slice(0, 6000)}
"""

EXISTING NOTE CONTENT (chart — preserve unrelated information on update):
"""
${existing ? existing.slice(0, 6000) : "(none)"}
"""

STRICT RULES:
1. Do NOT invent diagnoses, vitals, medications, exam findings, labs, or history not present in the user-supplied facts or existing note.
2. Clearly use only provided information. If a typical section has no data, omit it or state "Not provided."
3. Organize into appropriate clinical sections for the note type.
4. On UPDATE: add/merge the new facts into relevant sections; do not remove unrelated existing content.
5. On CREATE: build the note only from user-supplied facts.
6. Do NOT include a PATIENT INFORMATION header, MRN/FIN/DOB block, or separator lines of equals signs — the system prepends that header.
7. Return ONLY the clinical note body (no preamble, no markdown fences, no "here is the note").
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
    extractClinicalFactsFromPrompt(args.hintPrompt || "");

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
