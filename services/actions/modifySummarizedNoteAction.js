// =====================================================
// MODIFY SUMMARIZED NOTE (Phase 2.6 / Scenario 7) — WRITE
// =====================================================
// Free-prompt edit of transcription_sessions.summarized_text for ONE
// authorized Draft encounter. Preview → confirm → PUT /api/notes/:id.
// Never overwrites raw_transcript. Never signs. No bulk.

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
const { runChatEngine } = require("../aiChatEngine");
const { logInfo } = require("../../utils/safeLog");

const METHOD_NAME = "modify_encounter_summarized_note";

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

function summaryContentHash(text) {
  return createHash("sha256")
    .update(String(text || ""), "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * Detect free-prompt summarized-note modification (Scenario 7).
 * Does not match original-note draft save, extract, or bulk intents.
 */
function detectModifySummarizedNoteIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Never steal extract / coding / bulk / sign flows
  if (
    /\b(extract|icd|cpt|hcpcs|mark\s+(as\s+)?seen|sidelist|assign\s+dr)\b/.test(
      lower,
    )
  ) {
    return null;
  }
  if (/\b(sign|unsign|finalize|bulk)\b/.test(lower)) return null;

  // Explicit create/generate draft wins over summarize-tip / Case summary noise
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
    } = require("./clinicalNoteDraftAction");
    if (detectSaveClinicalNoteDraftIntent(prompt)) return null;
  } catch {
    // continue with modify detection
  }

  // Original-note generate+save stays on draft method
  if (
    /\b(generate|create|prepare)\b/.test(lower) &&
    /\b(clinical\s+note|progress\s+note|soap|imc\b[\s\S]{0,40}\bnote|consult(?:ation)?\s+note)\b/.test(
      lower,
    )
  ) {
    return null;
  }

  const modifyVerb =
    /\b(add|update|modify|rewrite|correct|change|edit|revise|clarify|insert|append)\b/.test(
      lower,
    );
  if (!modifyVerb) return null;

  // Explicit summary target only — bare assessment/plan/HPI go to original or clarify
  if (/\boriginal\s+notes?\b/.test(lower) || /\bhpi\b/.test(lower)) {
    return null;
  }
  if (
    /\b(examination|physical\s+exam|ros|review\s+of\s+systems)\b/.test(lower) &&
    !/\b(summarized?\s+notes?|summar(?:y|ies))\b/.test(lower)
  ) {
    return null;
  }

  const summaryTarget =
    /\b(summarized?\s+notes?|summar(?:y|ies)|summarized\s+content)\b/.test(
      lower,
    ) ||
    /\brewrite\s+the\s+summary\b/.test(lower) ||
    (/\bfollow[\s-]?up\s+recommendations?\b/.test(lower) &&
      !/\boriginal\b/.test(lower));

  if (!summaryTarget) return null;

  return {
    matched: true,
    instruction: String(prompt || "").trim(),
  };
}

function extractModificationInstruction(prompt) {
  return String(prompt || "")
    .trim()
    .slice(0, 8000);
}

function computeSimpleDiff(before, after) {
  const beforeLines = String(before || "").split(/\r?\n/);
  const afterLines = String(after || "").split(/\r?\n/);
  const beforeSet = new Set(beforeLines.map((l) => l.trim()).filter(Boolean));
  const afterSet = new Set(afterLines.map((l) => l.trim()).filter(Boolean));
  const added = [...afterSet].filter((l) => !beforeSet.has(l)).slice(0, 12);
  const removed = [...beforeSet].filter((l) => !afterSet.has(l)).slice(0, 12);
  return { added, removed };
}

function detectChangedSections(before, after) {
  const sectionRe =
    /(?:^|\n)\s*((?:assessment(?:\s*\/\s*plan)?|plan|subjective|objective|hpi|medications?|labs?|imaging|follow[\s-]?up|referrals?|disposition|impression)[^\n:]{0,40})\s*:/gi;
  const names = (text) => {
    const found = [];
    let m;
    const re = new RegExp(sectionRe.source, "gi");
    while ((m = re.exec(String(text || ""))) !== null) {
      found.push(m[1].trim());
    }
    return found;
  };
  const beforeSecs = names(before);
  const afterSecs = names(after);
  const changed = [];
  const all = new Set([...beforeSecs, ...afterSecs]);
  for (const name of all) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bodyRe = new RegExp(
      `(?:^|\\n)\\s*${esc}\\s*:([\\s\\S]*?)(?=\\n\\s*[A-Za-z][^\\n]{0,40}:|$)`,
      "i",
    );
    const b = (String(before || "").match(bodyRe) || [])[1] || "";
    const a = (String(after || "").match(bodyRe) || [])[1] || "";
    if (b.trim() !== a.trim()) changed.push(name);
  }
  return changed;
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
      !/\b(documented|provided|stated)\b/i.test(lower))
  ) {
    issues.push(
      "Instruction may request unsupported clinical claims — only documented content should be kept.",
    );
  }
  if (!String(proposedText || "").trim()) {
    issues.push("Proposed summary is empty.");
  }
  return issues;
}

async function assertEncounterEligibleForSummaryModify(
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
      "This encounter has signed notes. Summarized-note modification from chat is blocked.",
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
      "No clinical note found for this encounter. Cannot modify a summarized note.",
    );
  }

  if (isRestrictedNoteStatus(existing.status) || existing.isFinalize) {
    throw new AuthorizationError(
      409,
      `Note status is "${existing.status || "Final/Signed"}". Chat can only modify Draft summarized notes (no Final/Signed bypass).`,
    );
  }

  const status = String(existing.status || "").trim().toLowerCase();
  if (status && status !== "draft") {
    throw new AuthorizationError(
      409,
      `Note status is "${existing.status}". Only Draft summarized notes can be modified from chat.`,
    );
  }

  return { encounter, existing };
}

/**
 * Ask Gemini/Vertex to revise the summarized note per clinician instruction.
 */
async function generateModifiedSummaryText({
  currentSummary,
  instruction,
  clinicalEvidence = "",
} = {}) {
  const summary = String(currentSummary || "").trim();
  const instr = String(instruction || "").trim();
  if (!summary) {
    throw new AuthorizationError(
      400,
      "Summarized note is missing or empty. Provide or regenerate a summary before modifying it.",
    );
  }
  if (!instr) {
    throw new AuthorizationError(
      400,
      "Modification instruction is required.",
    );
  }

  // Test stub — deterministic, no network
  if (typeof global.__CHATBOT_TEST_MODIFY_SUMMARY__ === "function") {
    return global.__CHATBOT_TEST_MODIFY_SUMMARY__({
      currentSummary: summary,
      instruction: instr,
      clinicalEvidence,
    });
  }

  const prompt = `
You are revising an existing clinical SUMMARIZED NOTE for a clinician chatbot.

CLINICIAN MODIFICATION INSTRUCTION (authoritative for the requested change):
"""
${instr.slice(0, 4000)}
"""

CURRENT SUMMARIZED NOTE (preserve unrelated sections and clinical meaning):
"""
${summary.slice(0, 10000)}
"""

OPTIONAL AUTHORIZED CLINICAL EVIDENCE (use only if needed to support the instruction; do not expand beyond this):
"""
${String(clinicalEvidence || "").trim().slice(0, 2000) || "(none)"}
"""

STRICT RULES:
1. Modify ONLY what the instruction requests. Preserve unrelated sections and headings.
2. Do NOT invent symptoms, findings, diagnoses, medications, labs, imaging, or treatment decisions.
3. Do NOT introduce unsupported clinical claims.
4. Preserve existing clinical meaning unless the clinician explicitly corrects it.
5. If the instruction is conflicting or ambiguous, keep the safer existing text and prepend a short line: "NOTE: Ambiguous instruction — please clarify."
6. Prefer a surgical edit of the summary; avoid unnecessarily regenerating the entire note when a section edit suffices.
7. Return ONLY the full revised summarized note text (no preamble, no markdown fences).
`.trim();

  const revised = String((await runChatEngine(prompt)) || "").trim();
  if (!revised) {
    throw new AuthorizationError(
      502,
      "Failed to generate modified summarized note",
    );
  }
  return revised;
}

/**
 * Preview only — no write. Stores base summary hash for stale-preview guard.
 */
async function previewModifySummarizedNote(pool, clinicalContext, args = {}) {
  requireWritablePatientContext(clinicalContext);
  const encounterId = args.encounterId;
  if (!encounterId) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }

  const { encounter, existing } = await assertEncounterEligibleForSummaryModify(
    pool,
    clinicalContext,
    encounterId,
  );

  const currentSummary = String(
    existing.summarizedText || existing.summarizedTextHtml || "",
  ).trim();
  if (!currentSummary) {
    throw new AuthorizationError(
      400,
      "Summarized note is missing or empty for this encounter. Nothing to modify — no chart update was performed.",
    );
  }

  const instruction =
    String(args.instruction || "").trim() ||
    extractModificationInstruction(args.hintPrompt || "");

  let proposedSummary = String(args.proposedSummary || "").trim();
  if (!proposedSummary) {
    proposedSummary = await generateModifiedSummaryText({
      currentSummary,
      instruction,
      clinicalEvidence: args.clinicalEvidence || "",
    });
  }

  const baseHash = summaryContentHash(
    existing.summarizedTextHtml || existing.summarizedText || "",
  );
  const diff = computeSimpleDiff(currentSummary, proposedSummary);
  const changedSections = detectChangedSections(currentSummary, proposedSummary);
  const issues = flagInstructionIssues(instruction, proposedSummary);

  const beforeSnippet =
    currentSummary.length > 800
      ? `${currentSummary.slice(0, 800)}\n…`
      : currentSummary;
  const afterSnippet =
    proposedSummary.length > 800
      ? `${proposedSummary.slice(0, 800)}\n…`
      : proposedSummary;

  const previewText = [
    "I can MODIFY the SUMMARIZED clinical note (Draft only).",
    `Patient ID: ${clinicalContext.patientId}`,
    `Encounter ID: ${encounter.id}`,
    `Date of service: ${encounter.date_of_service || "—"}`,
    `Location: ${encounter.location_name || "—"}`,
    `Note ID: ${existing.noteId}`,
    `Current note status: ${existing.status || "Draft"}`,
    "Write target: summarized note only (raw/original transcript will NOT be changed)",
    "",
    "Requested modifications:",
    instruction.slice(0, 500) + (instruction.length > 500 ? "…" : ""),
    "",
    `Changed sections: ${changedSections.length ? changedSections.join(", ") : "(see before/after)"}`,
    issues.length ? `Warnings: ${issues.join(" ")}` : null,
    "",
    "BEFORE (current summary):",
    "-----",
    beforeSnippet,
    "-----",
    "",
    "AFTER (proposed summary):",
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
    'Reply "confirm" to apply this summarized-note change, or "cancel" to abort.',
    "No chart write has been performed yet.",
  ]
    .filter((x) => x != null)
    .join("\n");

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    noteId: String(existing.noteId),
    id: String(existing.noteId), // PUT /notes/:id
    noteType: existing.noteType || "progress_note",
    specialty: existing.specialty || "General Medicine",
    dos: formatDosForNotesApi(existing.dos || encounter.date_of_service),
    instruction,
    currentSummary,
    proposedSummary,
    baseSummaryHash: baseHash,
    // Preserve original — must be resent on PUT or backend clears it
    rawTranscriptHtml: String(existing.rawTranscriptHtml || existing.rawTranscript || ""),
    rawTranscriptPlain: String(existing.rawTranscript || ""),
    status: "Draft",
    is_finalize: false,
    trigger_summary: false,
    is_autosave: false,
    edited_section: "summary",
    changedSections,
    issues,
  };

  logInfo("modifySummarizedNote.preview", {
    encounterId: String(encounter.id),
    noteId: String(existing.noteId),
    baseSummaryHash: baseHash,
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
 * Mutate args into safe PUT /api/notes/:id body (summary only).
 */
function applySummarizedOnlyBackendArgs(args) {
  const proposed = String(args.proposedSummary || args.summarized_text || "").trim();
  if (!proposed) {
    throw new AuthorizationError(400, "Proposed summarized text is required");
  }
  if (!args.encounterId && !args.encounter_id) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }
  const noteId = args.noteId || args.id;
  if (!noteId) {
    throw new AuthorizationError(400, "Note ID is required for summarized-note update");
  }

  // Strip dangerous overrides
  delete args.is_finalize;
  delete args.trigger_summary;
  delete args.final_note;
  delete args.is_addendum;

  args.id = String(noteId);
  args.noteId = String(noteId);
  args.encounter_id = String(args.encounterId || args.encounter_id);
  args.note_type = args.noteType || args.note_type || "progress_note";
  args.specialty = args.specialty || "General Medicine";
  args.dos = formatDosForNotesApi(args.dos);
  args.transcription_source = "manual";
  args.status = "Draft";
  // CRITICAL: always resend existing original; never blank it
  args.raw_transcript = String(
    args.rawTranscriptHtml ||
      args.raw_transcript ||
      args.rawTranscriptPlain ||
      "",
  );
  args.summarized_text = proposed;
  args.is_finalize = false;
  args.is_autosave = false;
  args.trigger_summary = false;
  args.edited_section = "summary";
  args.is_addendum = false;

  return args;
}

/**
 * Re-authorize + content-hash guard immediately before write.
 */
async function assertSummaryModifyStillValid(
  pool,
  clinicalContext,
  args = {},
) {
  const { encounter, existing } = await assertEncounterEligibleForSummaryModify(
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

  const currentHash = summaryContentHash(
    existing.summarizedTextHtml || existing.summarizedText || "",
  );
  if (
    args.baseSummaryHash &&
    currentHash !== String(args.baseSummaryHash)
  ) {
    throw new AuthorizationError(
      409,
      "Summarized note changed since preview (stale content). Confirm was rejected — refresh and try again. No chart update was performed.",
    );
  }

  // Refresh preserve fields from live note
  args.rawTranscriptHtml = String(
    existing.rawTranscriptHtml || existing.rawTranscript || "",
  );
  args.rawTranscriptPlain = String(existing.rawTranscript || "");
  args.noteType = existing.noteType || args.noteType;
  args.specialty = existing.specialty || args.specialty;
  args.dos = formatDosForNotesApi(existing.dos || encounter.date_of_service);

  return { encounter, existing };
}

/**
 * Offline/unit commit (CHATBOT_WRITE_VIA_BACKEND=0).
 */
async function commitModifySummarizedNoteLocal(
  pool,
  clinicalContext,
  args = {},
) {
  requireWritablePatientContext(clinicalContext);
  await assertSummaryModifyStillValid(pool, clinicalContext, args);
  applySummarizedOnlyBackendArgs(args);

  const noteId = String(args.id);
  const encounterId = String(args.encounterId || args.encounter_id);

  if (pool?.notes instanceof Map) {
    const prev = pool.notes.get(noteId) || {
      noteId,
      encounterId,
      raw_transcript: args.raw_transcript,
      summarized_text: "",
      status: "Draft",
    };
    // Verify we do not wipe original
    const preservedRaw =
      args.raw_transcript || prev.raw_transcript || "";
    pool.notes.set(noteId, {
      ...prev,
      noteId,
      encounterId,
      raw_transcript: preservedRaw,
      summarized_text: args.summarized_text,
      status: "Draft",
      note_type: args.note_type,
      specialty: args.specialty,
      dos: args.dos,
      is_finalize: false,
      edited_section: "summary",
      updated_at: new Date().toISOString(),
    });
  }

  if (typeof pool?.__onNotePut === "function") {
    pool.__onNotePut({
      id: noteId,
      body: {
        encounter_id: encounterId,
        raw_transcript: args.raw_transcript,
        summarized_text: args.summarized_text,
        status: "Draft",
        edited_section: "summary",
        trigger_summary: false,
        is_finalize: false,
      },
    });
  }

  return {
    ok: true,
    via: "local_execute",
    encounterId,
    noteId,
    status: "Draft",
    signed: false,
    message:
      `Updated Draft summarized note for encounter ${encounterId}. ` +
      "Original transcript was preserved. Refresh NoteEditor to view the change.",
    refresh: {
      type: "summarized_note_modified",
      encounterId,
      noteId,
      patientId: String(clinicalContext.patientId),
      status: "Draft",
      editedSection: "summary",
    },
  };
}

module.exports = {
  METHOD_NAME,
  detectModifySummarizedNoteIntent,
  extractModificationInstruction,
  summaryContentHash,
  computeSimpleDiff,
  detectChangedSections,
  flagInstructionIssues,
  assertEncounterEligibleForSummaryModify,
  assertSummaryModifyStillValid,
  generateModifiedSummaryText,
  previewModifySummarizedNote,
  applySummarizedOnlyBackendArgs,
  commitModifySummarizedNoteLocal,
  resolveEncounterTargetForWrite,
};
