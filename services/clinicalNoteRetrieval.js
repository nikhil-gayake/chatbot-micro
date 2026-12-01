// =====================================================
// CLINICAL NOTE RETRIEVAL (read-only, grounded)
// =====================================================
// Distinguishes RETRIEVE stored notes vs GENERATE new drafts.
// Never fabricates ROS / exam / assessment content.

const { logInfo } = require("../utils/safeLog");
const {
  listClinicalNotes,
  getLatestClinicalNote,
  ELIGIBLE_STATUSES,
} = require("./progressNoteService");
const {
  getMainClinicalNoteForEncounter,
  stripHtmlToPlain,
} = require("./clinicalNoteSourceService");

/** Stored note_type values used by NoteEditor / StickyNoteModal for IMC. */
const IMC_CONSULT_NOTE_TYPES = Object.freeze([
  "imc_consult_note",
  "imc_stroke_consultation_note",
  "imc_encephalopathy_consult_note",
  "imc_fall_evaluation_consult_note",
  "imc_headache_consult_note",
  "imc_neuromuscular_disease_consult_note",
  "imc_seizure_consult_note",
  "imc_spinalcord_diseases_consult_note",
]);

const IMC_PROGRESS_NOTE_TYPES = Object.freeze(["imc_progress_note"]);

const CONSULTATION_NOTE_TYPES = Object.freeze([
  "consultation_note",
  ...IMC_CONSULT_NOTE_TYPES,
]);

function normalizePrompt(prompt) {
  return String(prompt || "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when the clinician is asking to VIEW/RETRIEVE a stored note,
 * not to generate/draft/save a new one.
 */
function detectNoteRetrievalRequest(prompt) {
  const q = normalizePrompt(prompt);
  if (!q) return false;

  // Explicit generation / persist → not retrieval
  if (
    /\b(generate|create|prepare|draft|write|compose|save|update|persist|overwrite|sign|finalize)\b/.test(
      q,
    )
  ) {
    // "write back" / "generate and save" stay generation
    if (/\b(note|soap|consult|progress|h\s*&\s*p|discharge)\b/.test(q)) {
      return false;
    }
  }

  const asksForNote =
    /\b(clinical\s+note|progress\s+note|consult(?:ation)?\s+note|soap\s+note|original\s+note|summarized\s+note|imc\b.{0,40}\bnote|note\s+type|h\s*&\s*p|discharge\s+(?:summary|note))\b/.test(
      q,
    ) ||
    (/\bnotes?\b/.test(q) &&
      /\b(provide|give|show|get|display|fetch|pull|open|retrieve|what(?:'s| is)|latest)\b/.test(
        q,
      ));

  if (!asksForNote) return false;

  // Summarize this encounter's note → leave to summarize method / CLINICAL_QA
  if (
    /\bsummarize\b/.test(q) &&
    !/\b(show|give|provide|get|display)\b.{0,20}\bsummar/.test(q)
  ) {
    return false;
  }

  return true;
}

/**
 * Map free-text request → stored note_type filters.
 * @returns {{
 *   label: string,
 *   noteTypes: string[]|null,
 *   anyNoteType: boolean,
 *   preferOriginal: boolean,
 *   preferSummary: boolean,
 * }}
 */
function resolveRequestedNoteFilter(prompt) {
  const q = normalizePrompt(prompt);

  const preferOriginal = /\boriginal\b/.test(q);
  const preferSummary =
    /\b(summarized|summary)\b/.test(q) && !preferOriginal;

  if (/\bimc\b/.test(q) && /\bprogress\b/.test(q)) {
    return {
      label: "IMC progress note",
      noteTypes: [...IMC_PROGRESS_NOTE_TYPES],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  if (/\bimc\b/.test(q)) {
    return {
      label: "IMC consult note",
      noteTypes: [...IMC_CONSULT_NOTE_TYPES],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  if (/\b(consult(?:ation)?\s+note|consult\s+note)\b/.test(q)) {
    return {
      label: "consultation note",
      noteTypes: [...CONSULTATION_NOTE_TYPES],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  if (/\bsoap\b/.test(q)) {
    return {
      label: "SOAP note",
      noteTypes: ["soap"],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  if (/\bprogress\s+note\b/.test(q)) {
    return {
      label: "progress note",
      noteTypes: ["progress_note", "imc_progress_note"],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  if (
    /\b(history\s+and\s+physical|history\s*&\s*physical|h\s*&\s*p)\b/.test(q)
  ) {
    return {
      label: "history & physical note",
      noteTypes: ["history_physical"],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  if (/\bdischarge\s+(summary|note)\b/.test(q)) {
    return {
      label: "discharge summary",
      noteTypes: ["discharge_summary"],
      anyNoteType: false,
      preferOriginal,
      preferSummary,
    };
  }

  // Generic clinical note / original note → any non-sticky type
  return {
    label: "clinical note",
    noteTypes: null,
    anyNoteType: true,
    preferOriginal: preferOriginal || !preferSummary,
    preferSummary,
  };
}

function stripHtmlChannel(value) {
  return stripHtmlToPlain(value || "");
}

function formatEvidenceNote(ev, { preferOriginal, preferSummary }) {
  const original = stripHtmlChannel(ev.originalTranscript);
  const summary = stripHtmlChannel(ev.generatedSummary);
  const parts = [];

  parts.push(`Note ID: ${ev.noteId || "—"}`);
  parts.push(`Note type: ${ev.noteType || "—"}`);
  parts.push(`Status: ${ev.noteStatus || "—"}`);
  parts.push(`Date of service: ${ev.dateOfService || "—"}`);
  parts.push(`Updated: ${ev.updatedAt || "—"}`);
  parts.push(`Encounter ID: ${ev.encounterId || "—"}`);
  if (ev.specialty) parts.push(`Specialty: ${ev.specialty}`);

  // Default: original saved note content (read-only). Summary only if asked or
  // original channel is empty — never rewrite clinical text.
  if (preferSummary && summary) {
    parts.push("");
    parts.push("--- Generated summary (AI, stored) ---");
    parts.push(summary);
    if (original) {
      parts.push("");
      parts.push("--- Original note content (saved) ---");
      parts.push(original);
    }
  } else if (original) {
    parts.push("");
    parts.push("--- Original note content (saved) ---");
    parts.push(original);
  } else if (summary) {
    parts.push("");
    parts.push(
      "--- Generated summary (AI, stored) — original transcript unavailable ---",
    );
    parts.push(summary);
  } else {
    parts.push("");
    parts.push(
      "(Note record found but both original and summary content are empty.)",
    );
  }

  return parts.join("\n");
}

function formatNoteListing(notes) {
  return notes
    .map((n, i) => {
      const preview = stripHtmlChannel(
        n.originalTranscript || n.generatedSummary || "",
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      return (
        `${i + 1}. type=${n.noteType || "—"} status=${n.noteStatus || "—"} ` +
        `dos=${n.dateOfService || "—"} updated=${n.updatedAt || "—"} ` +
        `noteId=${n.noteId || "—"}` +
        (preview ? `\n   preview: ${preview}…` : "")
      );
    })
    .join("\n");
}

function notFoundMessage(filter, encounterId) {
  if (!encounterId) {
    return (
      "No encounter is selected. Select an encounter for this patient, " +
      "then ask for the clinical note again."
    );
  }
  if (filter.anyNoteType) {
    return "No saved clinical note was found for the selected encounter.";
  }
  return (
    `No matching saved ${filter.label} was found for the selected encounter. ` +
    `I did not generate a new note.`
  );
}

/**
 * Retrieve stored clinical note(s) for the authorized patient + selected
 * encounter and format a grounded chat response (no LLM invention).
 */
async function retrieveClinicalNotesForPrompt({
  pool,
  clinicalContext,
  prompt,
  includeDraft = true,
} = {}) {
  const filter = resolveRequestedNoteFilter(prompt);
  const encounterId = clinicalContext?.encounterId
    ? String(clinicalContext.encounterId)
    : null;

  // Encounter is the primary lookup context for saved-note retrieval.
  if (!encounterId) {
    logInfo("clinicalNote.retrieval", {
      patientId: clinicalContext?.patientId || null,
      encounterId: null,
      label: filter.label,
      found: 0,
      reason: "no_selected_encounter",
    });
    return {
      ok: false,
      found: false,
      message: notFoundMessage(filter, null),
      filter,
      notes: [],
    };
  }

  const listOpts = {
    includeDraft: Boolean(includeDraft),
    statuses: includeDraft
      ? [...ELIGIBLE_STATUSES, "Draft"]
      : ELIGIBLE_STATUSES,
    noteTypes: filter.noteTypes,
    anyNoteType: filter.anyNoteType,
    encounterId,
    limit: 10,
  };

  let notes = await listClinicalNotes(pool, clinicalContext, listOpts);

  // Fallback only within the same encounter — NoteEditor main-note reader.
  // Never widens to another encounter.
  if (!notes.length && filter.anyNoteType) {
    const main = await getMainClinicalNoteForEncounter(
      pool,
      clinicalContext,
      encounterId,
    );
    if (main?.noteId) {
      notes = [
        {
          noteId: main.noteId,
          encounterId: main.encounterId,
          noteType: main.noteType,
          noteStatus: main.status,
          dateOfService: main.dos,
          specialty: main.specialty,
          updatedAt: null,
          originalTranscript: main.rawTranscriptHtml || main.rawTranscript,
          generatedSummary: main.summarizedTextHtml || main.summarizedText,
          originalDeleted: !main.rawTranscript,
          summaryDeleted: !main.summarizedText,
        },
      ];
    }
  }

  logInfo("clinicalNote.retrieval", {
    patientId: clinicalContext?.patientId || null,
    encounterId,
    label: filter.label,
    noteTypes: filter.noteTypes,
    anyNoteType: filter.anyNoteType,
    found: notes.length,
    noteIds: notes.slice(0, 5).map((n) => n.noteId),
  });

  if (!notes.length) {
    return {
      ok: false,
      found: false,
      message: notFoundMessage(filter, encounterId),
      filter,
      notes: [],
    };
  }

  const wantsLatest = /\blatest\b/.test(normalizePrompt(prompt));

  // Explicit "latest" with multiples → return most recent stored note only
  if (wantsLatest) {
    const chosen = notes[0];
    return {
      ok: true,
      found: true,
      message:
        `Saved ${filter.label} for the selected encounter ` +
        `(retrieved from database, not AI-generated):\n\n` +
        formatEvidenceNote(chosen, filter),
      filter,
      notes: [chosen],
    };
  }

  // Exactly one match → return original saved content
  if (notes.length === 1) {
    return {
      ok: true,
      found: true,
      message:
        `Saved ${filter.label} for the selected encounter ` +
        `(retrieved from database, not AI-generated):\n\n` +
        formatEvidenceNote(notes[0], filter),
      filter,
      notes,
    };
  }

  // Multiple notes on this encounter — do not auto-select; ask which one
  const listing = formatNoteListing(notes);
  return {
    ok: true,
    found: true,
    multiple: true,
    message:
      `Found ${notes.length} saved notes for the selected encounter. ` +
      `Which one do you want?\n\n${listing}\n\n` +
      `Reply with a note type (e.g. "IMC consult note" or "progress note") or say "latest".`,
    filter,
    notes,
  };
}

/**
 * Convenience: latest matching note only (for tools).
 */
async function getLatestMatchingClinicalNote(
  pool,
  clinicalContext,
  filter,
  options = {},
) {
  return getLatestClinicalNote(pool, clinicalContext, {
    includeDraft: options.includeDraft !== false,
    statuses:
      options.includeDraft === false
        ? ELIGIBLE_STATUSES
        : [...ELIGIBLE_STATUSES, "Draft"],
    noteTypes: filter?.noteTypes || null,
    anyNoteType: Boolean(filter?.anyNoteType),
    encounterId: options.encounterId || clinicalContext?.encounterId || null,
    limit: 1,
  });
}

module.exports = {
  IMC_CONSULT_NOTE_TYPES,
  IMC_PROGRESS_NOTE_TYPES,
  CONSULTATION_NOTE_TYPES,
  detectNoteRetrievalRequest,
  resolveRequestedNoteFilter,
  retrieveClinicalNotesForPrompt,
  getLatestMatchingClinicalNote,
  formatEvidenceNote,
};
