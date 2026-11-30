// =====================================================
// MODIFY ORIGINAL NOTE (Phase 2.7 / Scenario 2) — WRITE
// =====================================================
// Free-prompt edit of transcription_sessions.raw_transcript for ONE
// authorized Draft encounter. Preview → confirm → PUT /api/notes/:id.
// Never writes summarized_text. Never signs. No bulk.

const { createHash } = require("crypto");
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
const {
  formatDosForNotesApi,
  isRestrictedNoteStatus,
  resolveEncounterTargetForWrite,
} = require("./clinicalNoteDraftAction");
const {
  computeSimpleDiff,
  detectChangedSections,
} = require("./modifySummarizedNoteAction");
const { runChatEngine } = require("../aiChatEngine");
const { logInfo } = require("../../utils/safeLog");

const METHOD_NAME = "modify_encounter_original_note";

const CLARIFY_NOTE_TARGET =
  'Which note should I modify — the Original Note or the Summarized Note? For example: "update the assessment in the original note" or "update the assessment in the summarized note." No chart update was performed.';

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function originalContentHash(text) {
  return createHash("sha256")
    .update(String(text || ""), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function extractModificationInstruction(prompt) {
  return String(prompt || "")
    .trim()
    .slice(0, 8000);
}

function hasModifyVerb(lower) {
  return /\b(add|update|modify|rewrite|correct|change|edit|revise|clarify|insert|append)\b/.test(
    lower,
  );
}

function isSummaryTarget(lower) {
  return (
    /\b(summarized?\s+notes?|summar(?:y|ies)|summarized\s+content)\b/.test(
      lower,
    ) || /\brewrite\s+the\s+summary\b/.test(lower)
  );
}

function isOriginalTarget(lower) {
  return (
    /\boriginal\s+notes?\b/.test(lower) ||
    /\boriginal\s+clinical\s+notes?\b/.test(lower) ||
    /\braw\s+(transcript|note)\b/.test(lower) ||
    /\b\bhpi\b/.test(lower) ||
    /\bhistory\s+of\s+present\s+illness\b/.test(lower) ||
    /\b(examination|physical\s+exam|exam\s+section)\b/.test(lower) ||
    /\breview\s+of\s+systems\b/.test(lower) ||
    /\bros\b/.test(lower)
  );
}

/**
 * Assessment/plan edit without original vs summary → ask clinician.
 */
function detectAmbiguousNoteModifyTarget(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || !hasModifyVerb(lower)) return null;
  if (isOriginalTarget(lower) || isSummaryTarget(lower)) return null;
  if (
    /\b(generate|create|prepare)\b/.test(lower) &&
    /\b(clinical\s+note|progress\s+note|soap)\b/.test(lower)
  ) {
    return null;
  }
  if (
    /\b(extract|icd|cpt|sign|unsign|finalize|bulk|mark\s+(as\s+)?seen)\b/.test(
      lower,
    )
  ) {
    return null;
  }

  const sectionish =
    /\b(assessment|plan|impression|subjective|objective)\b/.test(lower) ||
    /\b(assessment|plan)\s+section\b/.test(lower) ||
    /\bcorrect\s+(an\s+)?existing\s+assessment\b/.test(lower);

  if (!sectionish) return null;

  return {
    ambiguous: true,
    clarification: CLARIFY_NOTE_TARGET,
  };
}

/**
 * Detect free-prompt Original Note modification (Scenario 2).
 */
function detectModifyOriginalNoteIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  if (
    /\b(extract|icd|cpt|hcpcs|mark\s+(as\s+)?seen|sidelist|assign\s+dr)\b/.test(
      lower,
    )
  ) {
    return null;
  }
  if (/\b(sign|unsign|finalize|bulk)\b/.test(lower)) return null;

  // Scenario 1 — generate/create new note from facts
  if (
    /\b(generate|create|prepare)\b/.test(lower) &&
    /\b(clinical\s+note|progress\s+note|soap|new\s+note)\b/.test(lower)
  ) {
    return null;
  }
  if (
    /\b(save|persist)\b/.test(lower) &&
    /\b(clinical\s+note|progress\s+note|draft)\b/.test(lower) &&
    !isOriginalTarget(lower)
  ) {
    return null;
  }

  // Explicit summary → Phase 2.6
  if (isSummaryTarget(lower) && !isOriginalTarget(lower)) return null;

  if (!hasModifyVerb(lower)) return null;

  // Ambiguous assessment/plan without target — do not claim original
  if (detectAmbiguousNoteModifyTarget(prompt)) return null;

  if (!isOriginalTarget(lower)) {
    // "Add these findings without removing existing documentation" + note context
    if (
      /\b(without\s+removing|preserve\s+existing|existing\s+documentation)\b/.test(
        lower,
      ) &&
      /\b(findings?|information|symptoms?|documentation)\b/.test(lower) &&
      !isSummaryTarget(lower)
    ) {
      // Prefer original when preservation language + clinical add, no summary
      return {
        matched: true,
        instruction: String(prompt || "").trim(),
      };
    }
    return null;
  }

  return {
    matched: true,
    instruction: String(prompt || "").trim(),
  };
}

function flagInstructionIssues(instruction, proposedText) {
  const issues = [];
  const lower = String(instruction || "").toLowerCase();
  if (
    /\b(but also|however|instead|don't|do not|remove).{0,40}\b(add|include|keep)\b/i.test(
      instruction,
    ) ||
    /\b(add|include).{0,40}\b(but|however|except|without)\b/i.test(instruction)
  ) {
    issues.push(
      "Instruction appears conflicting or ambiguous — review the proposed text carefully.",
    );
  }
  if (
    /\b(invent|make up|fabricate|assume)\b/i.test(lower) ||
    (/\b(new diagnosis|new finding)\b/i.test(lower) &&
      !/\b(documented|provided|stated|these)\b/i.test(lower))
  ) {
    issues.push(
      "Instruction may request unsupported clinical claims — only documented content should be kept.",
    );
  }
  if (!String(proposedText || "").trim()) {
    issues.push("Proposed original note is empty.");
  }
  return issues;
}

function listUnchangedSections(before, after, changed) {
  const sectionRe =
    /(?:^|\n)\s*((?:assessment(?:\s*\/\s*plan)?|plan|subjective|objective|hpi|history of present illness|medications?|labs?|imaging|follow[\s-]?up|referrals?|disposition|impression|examination|physical exam|ros|review of systems)[^\n:]{0,40})\s*:/gi;
  const found = [];
  let m;
  const re = new RegExp(sectionRe.source, "gi");
  const text = String(before || "");
  while ((m = re.exec(text)) !== null) {
    found.push(m[1].trim());
  }
  const changedLower = new Set((changed || []).map((c) => c.toLowerCase()));
  return [...new Set(found)].filter((n) => !changedLower.has(n.toLowerCase()));
}

async function assertEncounterEligibleForOriginalModify(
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
      "This encounter has signed notes. Original-note modification from chat is blocked.",
    );
  }

  const visitComplete =
    String(encounter.visit_status || "")
      .trim()
      .toLowerCase() === "complete" ||
    String(encounter.visit_status || "")
      .trim()
      .toLowerCase() === "completed";
  if (visitComplete) {
    throw new AuthorizationError(
      409,
      "This encounter is Complete. Original-note modification from chat is blocked.",
    );
  }

  const existing = await getMainClinicalNoteForEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  if (!existing?.noteId) {
    throw new AuthorizationError(
      404,
      "No clinical note found for this encounter (missing note ID). Cannot modify the original note.",
    );
  }

  if (isRestrictedNoteStatus(existing.status) || existing.isFinalize) {
    throw new AuthorizationError(
      409,
      `Note status is "${existing.status || "Final/Signed"}". Chat can only modify Draft original notes (no Final/Signed bypass).`,
    );
  }

  const status = String(existing.status || "").trim().toLowerCase();
  if (status && status !== "draft") {
    throw new AuthorizationError(
      409,
      `Note status is "${existing.status}". Only Draft original notes can be modified from chat.`,
    );
  }

  return { encounter, existing };
}

async function generateModifiedOriginalText({
  currentOriginal,
  instruction,
  clinicalEvidence = "",
} = {}) {
  const original = String(currentOriginal || "").trim();
  const instr = String(instruction || "").trim();
  if (!original) {
    throw new AuthorizationError(
      400,
      "Original note is missing or empty. Nothing to modify — no chart update was performed.",
    );
  }
  if (!instr) {
    throw new AuthorizationError(400, "Modification instruction is required.");
  }

  if (typeof global.__CHATBOT_TEST_MODIFY_ORIGINAL__ === "function") {
    return global.__CHATBOT_TEST_MODIFY_ORIGINAL__({
      currentOriginal: original,
      instruction: instr,
      clinicalEvidence,
    });
  }

  const prompt = `
You are revising an existing clinical ORIGINAL NOTE (raw transcript / NoteEditor Original pane) for a clinician chatbot.

CLINICIAN MODIFICATION INSTRUCTION (authoritative for the requested change):
"""
${instr.slice(0, 4000)}
"""

CURRENT ORIGINAL NOTE (preserve unrelated sections, headings, and documented facts):
"""
${original.slice(0, 12000)}
"""

OPTIONAL AUTHORIZED CLINICAL EVIDENCE (use only if needed; do not expand beyond this):
"""
${String(clinicalEvidence || "").trim().slice(0, 2000) || "(none)"}
"""

STRICT RULES:
1. Modify ONLY what the instruction requests. Preserve unrelated sections and formatting/headings.
2. Do NOT invent symptoms, findings, diagnoses, medications, labs, imaging, or treatment decisions.
3. Do NOT introduce unsupported clinical claims.
4. Preserve existing documented facts unless the clinician explicitly corrects them.
5. If the instruction is conflicting or ambiguous, keep the safer existing text and prepend: "NOTE: Ambiguous instruction — please clarify."
6. Prefer a surgical edit; avoid unnecessarily regenerating the entire document.
7. Return ONLY the full revised ORIGINAL note text (no preamble, no markdown fences).
8. Do NOT produce or alter a summarized note — original content only.
`.trim();

  const revised = String((await runChatEngine(prompt)) || "").trim();
  if (!revised) {
    throw new AuthorizationError(
      502,
      "Failed to generate modified original note",
    );
  }
  return revised;
}

async function previewModifyOriginalNote(pool, clinicalContext, args = {}) {
  requireWritablePatientContext(clinicalContext);
  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const { encounter, existing } = await assertEncounterEligibleForOriginalModify(
    pool,
    clinicalContext,
    encounterId,
  );

  const currentOriginal = String(
    existing.rawTranscript || existing.rawTranscriptHtml || "",
  ).trim();
  if (!currentOriginal) {
    throw new AuthorizationError(
      400,
      "Original note is missing or empty for this encounter. Nothing to modify — no chart update was performed.",
    );
  }

  const instruction =
    String(args.instruction || "").trim() ||
    extractModificationInstruction(args.hintPrompt || "");

  let proposedOriginal = String(args.proposedOriginal || "").trim();
  if (!proposedOriginal) {
    proposedOriginal = await generateModifiedOriginalText({
      currentOriginal,
      instruction,
      clinicalEvidence: args.clinicalEvidence || "",
    });
  }

  if (!proposedOriginal.trim()) {
    throw new AuthorizationError(
      400,
      "Proposed original note is empty — refusing write that would clear raw_transcript.",
    );
  }

  const baseHash = originalContentHash(
    existing.rawTranscriptHtml || existing.rawTranscript || "",
  );
  const diff = computeSimpleDiff(currentOriginal, proposedOriginal);
  const changedSections = detectChangedSections(
    currentOriginal,
    proposedOriginal,
  );
  const unchangedSections = listUnchangedSections(
    currentOriginal,
    proposedOriginal,
    changedSections,
  );
  const issues = flagInstructionIssues(instruction, proposedOriginal);

  // Snapshot existing summary for local proof it stays unchanged
  const existingSummarySnapshot = String(
    existing.summarizedText || existing.summarizedTextHtml || "",
  );

  const beforeSnippet =
    currentOriginal.length > 800
      ? `${currentOriginal.slice(0, 800)}\n…`
      : currentOriginal;
  const afterSnippet =
    proposedOriginal.length > 800
      ? `${proposedOriginal.slice(0, 800)}\n…`
      : proposedOriginal;

  const previewText = [
    "I can MODIFY the ORIGINAL clinical note (Draft only).",
    `Patient ID: ${clinicalContext.patientId}`,
    `Encounter ID: ${encounter.id}`,
    `Date of service: ${encounter.date_of_service || "—"}`,
    `Location: ${encounter.location_name || "—"}`,
    `Note ID: ${existing.noteId}`,
    `Current note status: ${existing.status || "Draft"}`,
    "Write target: ORIGINAL note only (summarized note will NOT be changed)",
    "",
    "Requested modifications:",
    instruction.slice(0, 500) + (instruction.length > 500 ? "…" : ""),
    "",
    `Changed sections: ${changedSections.length ? changedSections.join(", ") : "(see before/after)"}`,
    `Unchanged sections: ${unchangedSections.length ? unchangedSections.join(", ") : "(none detected / free-text)"}`,
    issues.length ? `Warnings: ${issues.join(" ")}` : null,
    "",
    "BEFORE (current original):",
    "-----",
    beforeSnippet,
    "-----",
    "",
    "AFTER (proposed original):",
    "-----",
    afterSnippet,
    "-----",
    "",
    diff.added.length
      ? `Added/changed lines (sample): ${diff.added.slice(0, 5).join(" | ")}`
      : "Added/changed lines: (none detected)",
    diff.removed.length
      ? `Removed lines (sample): ${diff.removed.slice(0, 5).join(" | ")}`
      : null,
    "",
    'Reply "confirm" to apply this original-note change, or "cancel" to abort.',
    "No chart write has been performed yet.",
  ]
    .filter((x) => x != null)
    .join("\n");

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    noteId: String(existing.noteId),
    id: String(existing.noteId),
    noteType: existing.noteType || "progress_note",
    specialty: existing.specialty || "General Medicine",
    dos: formatDosForNotesApi(existing.dos || encounter.date_of_service),
    instruction,
    currentOriginal,
    proposedOriginal,
    baseOriginalHash: baseHash,
    existingSummarySnapshot,
    status: "Draft",
    is_finalize: false,
    trigger_summary: false,
    is_autosave: false,
    edited_section: "original",
    changedSections,
    unchangedSections,
    issues,
  };

  logInfo("modifyOriginalNote.preview", {
    encounterId: String(encounter.id),
    noteId: String(existing.noteId),
    baseOriginalHash: baseHash,
  });

  return {
    ok: true,
    noop: false,
    encounterId: String(encounter.id),
    noteId: String(existing.noteId),
    previewText,
    payload,
  };
}

/**
 * Safe PUT body: original only. Never send summarized_text.
 */
function applyOriginalOnlyBackendArgs(args) {
  const proposed = String(
    args.proposedOriginal || args.raw_transcript || "",
  ).trim();
  if (!proposed) {
    throw new AuthorizationError(
      400,
      "Proposed original note text is required — refusing empty raw_transcript",
    );
  }
  if (!args.encounterId && !args.encounter_id) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }
  const noteId = args.noteId || args.id;
  if (!noteId) {
    throw new AuthorizationError(
      400,
      "Note ID is required for original-note update (PUT /notes/:id)",
    );
  }

  delete args.is_finalize;
  delete args.trigger_summary;
  delete args.final_note;
  delete args.is_addendum;
  // CRITICAL: never send summarized_text (omitted → backend keeps existing)
  delete args.summarized_text;
  delete args.proposedSummary;

  args.id = String(noteId);
  args.noteId = String(noteId);
  args.encounter_id = String(args.encounterId || args.encounter_id);
  args.note_type = args.noteType || args.note_type || "progress_note";
  args.specialty = args.specialty || "General Medicine";
  args.dos = formatDosForNotesApi(args.dos);
  args.transcription_source = "manual";
  args.status = "Draft";
  args.raw_transcript = proposed;
  args.is_finalize = false;
  args.is_autosave = false;
  args.trigger_summary = false;
  args.edited_section = "original";
  args.is_addendum = false;

  return args;
}

async function assertOriginalModifyStillValid(
  pool,
  clinicalContext,
  args = {},
) {
  const { encounter, existing } = await assertEncounterEligibleForOriginalModify(
    pool,
    clinicalContext,
    args.encounterId,
  );

  if (String(existing.noteId) !== String(args.noteId || args.id)) {
    throw new AuthorizationError(
      409,
      "Note identity changed since preview. Confirm was rejected — no chart update was performed.",
    );
  }

  const currentHash = originalContentHash(
    existing.rawTranscriptHtml || existing.rawTranscript || "",
  );
  if (
    args.baseOriginalHash &&
    currentHash !== String(args.baseOriginalHash)
  ) {
    throw new AuthorizationError(
      409,
      "Original note changed since preview (stale content). Confirm was rejected — refresh and try again. No chart update was performed.",
    );
  }

  args.noteType = existing.noteType || args.noteType;
  args.specialty = existing.specialty || args.specialty;
  args.dos = formatDosForNotesApi(existing.dos || encounter.date_of_service);
  args.existingSummarySnapshot = String(
    existing.summarizedText || existing.summarizedTextHtml || "",
  );

  return { encounter, existing };
}

async function commitModifyOriginalNoteLocal(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  const { existing } = await assertOriginalModifyStillValid(
    pool,
    clinicalContext,
    args,
  );
  applyOriginalOnlyBackendArgs(args);

  if (!String(args.raw_transcript || "").trim()) {
    throw new AuthorizationError(
      400,
      "Missing raw_transcript — refusing write that would clear the original note",
    );
  }
  if (Object.prototype.hasOwnProperty.call(args, "summarized_text")) {
    throw new AuthorizationError(
      500,
      "Internal error: summarized_text must not be sent on original-only modify",
    );
  }

  const noteId = String(args.id);
  const encounterId = String(args.encounterId || args.encounter_id);
  const preservedSummary =
    args.existingSummarySnapshot != null
      ? String(args.existingSummarySnapshot)
      : String(existing.summarizedText || "");

  if (pool?.notes instanceof Map) {
    const prev = pool.notes.get(noteId) || {
      noteId,
      encounterId,
      raw_transcript: "",
      summarized_text: preservedSummary,
      status: "Draft",
    };
    pool.notes.set(noteId, {
      ...prev,
      noteId,
      encounterId,
      raw_transcript: args.raw_transcript,
      // Preserve summary — do not touch
      summarized_text:
        prev.summarized_text != null ? prev.summarized_text : preservedSummary,
      status: "Draft",
      note_type: args.note_type,
      specialty: args.specialty,
      dos: args.dos,
      is_finalize: false,
      edited_section: "original",
      updated_at: new Date().toISOString(),
    });
  }

  if (typeof pool?.__onNotePut === "function") {
    const body = {
      encounter_id: encounterId,
      raw_transcript: args.raw_transcript,
      status: "Draft",
      edited_section: "original",
      trigger_summary: false,
      is_finalize: false,
      // summarized_text intentionally omitted
    };
    pool.__onNotePut({ id: noteId, body });
  }

  return {
    ok: true,
    via: "local_execute",
    encounterId,
    noteId,
    status: "Draft",
    signed: false,
    summarizedTextUnchanged: true,
    message:
      `Updated Draft original note for encounter ${encounterId}. ` +
      "Summarized note was not modified. Refresh NoteEditor to view the Original Note.",
    refresh: {
      type: "original_note_modified",
      encounterId,
      noteId,
      patientId: String(clinicalContext.patientId),
      status: "Draft",
      editedSection: "original",
    },
  };
}

module.exports = {
  METHOD_NAME,
  CLARIFY_NOTE_TARGET,
  detectModifyOriginalNoteIntent,
  detectAmbiguousNoteModifyTarget,
  extractModificationInstruction,
  originalContentHash,
  flagInstructionIssues,
  assertEncounterEligibleForOriginalModify,
  assertOriginalModifyStillValid,
  generateModifiedOriginalText,
  previewModifyOriginalNote,
  applyOriginalOnlyBackendArgs,
  commitModifyOriginalNoteLocal,
  resolveEncounterTargetForWrite,
};
