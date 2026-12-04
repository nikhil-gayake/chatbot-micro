// =====================================================
// Save Pending Sticky Note (Phase 1)
// =====================================================
// Pass clinician-supplied text → ActionGateway preview → confirm →
// POST /api/notes/sticky-note with action=pend (same as StickyNoteModal).
// Sticky API appends text to MAIN raw_transcript and enqueues summary →
// summarized_text. Chat must NOT LLM-rewrite text into raw_transcript.
// Does NOT finalize / addendum / sign.

const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const { loadAuthorizedEncounter } = require("./encounterSeenAction");
const {
  getStickyNoteForEncounter,
  getPatientIdentityForDigest,
} = require("../stickyNoteService");
const {
  getMainClinicalNoteForEncounter,
} = require("../clinicalNoteSourceService");
  const {
  collectClinicalFactsFromPromptAndHistory,
  assertClinicalContentMatchesActivePatient,
  buildPatientIdentityMismatchCard,
  formatDosForNotesApi,
  resolveEncounterTargetForWrite,
} = require("./clinicalNoteDraftAction");
const { readAuthorizedPatientDemographics } = require("../../utils/patientFetch");
const { logInfo } = require("../../utils/safeLog");

const METHOD_NAME = "save_encounter_sticky_note";
/** StickyNoteModal option value — never invent note_type strings. */
const NOTE_TYPE_IMC = "imc_consult_note";
const NOTE_TYPE_IMC_LABEL = "IMC Consult Note";

/** Same catalog as StickyNoteModal NOTE_TYPES (value/label). */
const STICKY_NOTE_TYPES = [
  { value: "attestation", label: "Attestation" },
  { value: "consultation_note", label: "Consultation Note" },
  { value: "discharge_summary", label: "Discharge Summary" },
  { value: "history_physical", label: "History & Physical" },
  { value: "hand_off", label: "Hand Off Note" },
  { value: "op_followup_note", label: "OP Follow Up Note" },
  { value: "progress_note", label: "Progress Note" },
  { value: "procedures", label: "Procedures Note" },
  { value: "soap", label: "SOAP Note" },
  { value: "imc_stroke_consultation_note", label: "IMC Stroke Consult Note" },
  { value: "YCM_note", label: "YSM Consult Note" },
  { value: "imc_consult_note", label: "IMC Consult Note" },
  { value: "imc_progress_note", label: "IMC Progress Note" },
  {
    value: "imc_encephalopathy_consult_note",
    label: "IMC Encephalopathy Consult Note",
  },
  {
    value: "imc_fall_evaluation_consult_note",
    label: "IMC Fall Evaluation Consult Note",
  },
  { value: "imc_headache_consult_note", label: "IMC Headache Consult Note" },
  {
    value: "imc_neuromuscular_disease_consult_note",
    label: "IMC Neuromuscular Disorders Consult Note",
  },
  { value: "imc_seizure_consult_note", label: "IMC Seizure Consult Note" },
  {
    value: "imc_spinalcord_diseases_consult_note",
    label: "IMC Spinal Disorders Consult Note",
  },
];

const CREATE_STICKY_VERB_RE =
  /\b(create|generate|genreate|genereate|generat|add|save|prepare|convert|store|write|draft|organize|organise)\b/i;

function stickyNoteTypeLabel(value) {
  const hit = STICKY_NOTE_TYPES.find((t) => t.value === value);
  return hit?.label || value || "Sticky Note";
}

function stickyNoteTypeAskMessage() {
  const options = STICKY_NOTE_TYPES.map((t) => t.label).join("; ");
  return (
    "Which Sticky Note type should I use? Reply with one of: " +
    `${options}. ` +
    "(Same list as the Sticky Note modal.)"
  );
}

/**
 * Resolve note_type from args or prompt. Never invent unknown values.
 * Returns null when the clinician must choose (like StickyNoteModal).
 */
function resolveStickyNoteType({ args = {}, prompt = "", hit = null } = {}) {
  const raw = String(args.noteType || args.note_type || "")
    .trim()
    .replace(/\s+/g, " ");
  if (raw && raw.toLowerCase() !== "unspecified") {
    const byValue = STICKY_NOTE_TYPES.find(
      (t) => t.value.toLowerCase() === raw.toLowerCase(),
    );
    if (byValue) return byValue.value;
    const byLabel = STICKY_NOTE_TYPES.find(
      (t) => t.label.toLowerCase() === raw.toLowerCase(),
    );
    if (byLabel) return byLabel.value;
    // Allow passthrough of a known-looking slug already used in chart
    if (/^[a-z0-9_]+$/i.test(raw)) return raw;
  }

  const lower = String(prompt || "").toLowerCase();
  // Prefer longer / more specific labels first
  const bySpecificity = [...STICKY_NOTE_TYPES].sort(
    (a, b) => b.label.length - a.label.length,
  );
  for (const t of bySpecificity) {
    const labelRe = new RegExp(
      `\\b${t.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}\\b`,
      "i",
    );
    const valueRe = new RegExp(
      `\\b${t.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
      "i",
    );
    if (labelRe.test(lower) || valueRe.test(lower)) return t.value;
  }

  if (hit?.wantsImc || detectImcConsultGenerateIntent(prompt)) {
    return NOTE_TYPE_IMC;
  }

  return null;
}

/**
 * IMC Consult / consultation-note generation → Pending Sticky workflow.
 * Progress / SOAP / generic clinical-note drafts stay on save_encounter_clinical_note_draft.
 */
function detectImcConsultGenerateIntent(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return false;
  const lower = text.toLowerCase();

  // Retrieval-only must not create
  if (
    /\b(provide|give|show|display|fetch|retrieve|open|what\s+is|read)\b/.test(
      lower,
    ) &&
    !CREATE_STICKY_VERB_RE.test(lower) &&
    !/\bsummarize\b[\s\S]{0,80}\binto\b/.test(lower)
  ) {
    return false;
  }

  // Progress / SOAP / discharge stay on main clinical draft
  if (
    /\b(progress\s+note|soap\s+note|discharge\s+(?:summary|note)|h\s*&\s*p|history\s+and\s+physical)\b/.test(
      lower,
    ) &&
    !/\bconsult(?:ation)?\s+note\b/.test(lower)
  ) {
    return false;
  }
  if (/\bimc\b[\s\S]{0,40}\bprogress\s+note\b/.test(lower)) return false;

  const instructionHead = lower.slice(0, 500);
  const instructionTail = lower.slice(-500);
  const createCommandLines = lower
    .split(/\n/)
    .filter(
      (line) =>
        CREATE_STICKY_VERB_RE.test(line) &&
        (/\bimc\b/.test(line) ||
          /\bconsult(?:ation)?\s+note\b/.test(line) ||
          /\bconsult(?:ation)?\b/.test(line)),
    )
    .slice(0, 8)
    .join("\n");
  const focus = `${instructionHead}\n${instructionTail}\n${createCommandLines}`;

  const imcConsultTarget =
    /\bimc\b[\s\S]{0,80}\bconsult(?:ation)?(?:\s+note)?\b/.test(lower) ||
    (/\bimc\b/.test(lower) &&
      /\bconsult(?:ation)?\s+note\b/.test(lower)) ||
    (/\bimc\b[\s\S]{0,40}\bnote\b/.test(lower) &&
      /\bconsult/.test(lower));

  const consultationNoteTarget =
    /\bconsult(?:ation)?\s+note\b/.test(lower) &&
    !/\bprogress\s+note\b/.test(lower);

  if (!imcConsultTarget && !consultationNoteTarget) return false;

  const wantsGenerate =
    CREATE_STICKY_VERB_RE.test(focus) ||
    (/\bconvert\b[\s\S]{0,40}\binto\b/.test(lower) &&
      (imcConsultTarget || consultationNoteTarget)) ||
    (/\bsummarize\b[\s\S]{0,100}\binto\b/.test(lower) &&
      (imcConsultTarget || consultationNoteTarget)) ||
    (/\b(using this information|from the above|from the pasted|from (?:the )?details above|from the (?:above|pasted|supplied) (?:text|document|information))\b/.test(
      lower,
    ) &&
      (imcConsultTarget || consultationNoteTarget));

  return Boolean(wantsGenerate);
}

function requireWritablePatientContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(
      403,
      "Select an authorized patient before creating a Sticky Note.",
    );
  }
}

/**
 * Detect Pending Sticky Note write intents.
 * - Explicit "sticky note" create/save
 * - IMC Consult / consultation-note generation (uses Sticky API, not draft)
 */
function detectSaveStickyNoteIntent(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  const mentionsSticky =
    /\bsticky\s+notes?\b/.test(lower) ||
    /\bas\s+a\s+sticky\b/.test(lower) ||
    /\bsticky\b/.test(lower);

  // Summarize-only sticky digest is a different method
  if (
    mentionsSticky &&
    /\bsummari[sz]e\b/.test(lower) &&
    !CREATE_STICKY_VERB_RE.test(lower)
  ) {
    return null;
  }

  if (mentionsSticky) {
    const wantsCreateOrSave =
      CREATE_STICKY_VERB_RE.test(lower) || /\bsticky\s+note\b/.test(lower);
    if (!wantsCreateOrSave) return null;

    const wantsFinalize =
      /\b(finalize|finalise|addendum|sign)\b/.test(lower) &&
      /\bsticky\b/.test(lower);

    return {
      matched: true,
      wantsFinalize: Boolean(wantsFinalize),
      wantsImc:
        /\bimc\b/.test(lower) ||
        /\bconsult(?:ation)?\s+note\b/.test(lower),
      viaImcConsult: false,
    };
  }

  // IMC Consult Note generation → Sticky API (not main clinical draft)
  if (detectImcConsultGenerateIntent(text)) {
    return {
      matched: true,
      wantsFinalize: false,
      wantsImc: true,
      viaImcConsult: true,
    };
  }

  return null;
}

async function generateStickyImcConsultText({ clinicalFacts }) {
  const { runChatEngine } = require("../aiChatEngine");
  const facts = String(clinicalFacts || "").trim();
  if (!facts) {
    throw new AuthorizationError(
      400,
      "Provide the clinical text to organize into a Sticky Note.",
    );
  }

  const prompt = `
You are organizing clinician-supplied text into a PENDING Sticky Note (IMC Consult Note) for a medical chart.

USER-SUPPLIED CLINICAL TEXT (authoritative — do not contradict):
"""
${facts.slice(0, 12000)}
"""

Organize into these sections (include each heading; write "Not provided." when the source lacks that section):
1. Chief Complaint
2. History of Present Illness
3. Relevant Medical History
4. Current Medications
5. Allergies
6. Review of Systems
7. Physical Examination
8. Vitals
9. Laboratory and Imaging Results
10. Assessment
11. Plan and Recommendations

STRICT RULES:
1. Do NOT invent diagnoses, vitals, medications, exam findings, labs, ROS negatives, allergies, or history not present in the source.
2. Preserve clinically important findings, medication dosages, and investigation values.
3. Do not convert undocumented findings into normal findings.
4. Preserve uncertainty and contradictory findings; do not silently resolve them.
5. Do not add new diagnoses or treatment recommendations beyond what the source supports.
6. Clearly identify missing information with "Not provided." where needed.
7. Do NOT include a PATIENT INFORMATION header — the sticky API stamps identity separately.
8. Return ONLY the sticky note body (no preamble, no markdown fences).
`.trim();

  const draft = String((await runChatEngine(prompt)) || "").trim();
  if (!draft) {
    throw new AuthorizationError(502, "Failed to generate Sticky Note content");
  }
  return draft;
}

function actorDisplayName(clinicalContext, user = null) {
  const fromUser =
    user?.name ||
    [user?.first_name, user?.last_name].filter(Boolean).join(" ").trim();
  if (fromUser) return fromUser;
  return clinicalContext?.actorName || clinicalContext?.actorId || "Clinician";
}

/**
 * Phase 1 eligibility: mirror StickyNoteModal — refuse when main or sticky is Final.
 * Existing Draft sticky → Pend/Save via PUT (same as StickyNoteModal handleSave).
 */
async function assessStickyPendEligibility(pool, clinicalContext, encounterId) {
  const sticky = await getStickyNoteForEncounter(
    pool,
    clinicalContext,
    encounterId,
  );
  const main = await getMainClinicalNoteForEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  const stickyFinal =
    sticky &&
    String(sticky.status || "")
      .trim()
      .toLowerCase() === "final";
  const mainFinal =
    main &&
    (String(main.status || "")
      .trim()
      .toLowerCase() === "final" ||
      main.is_finalize === true);

  return {
    sticky,
    main,
    stickyFinal: Boolean(stickyFinal),
    mainFinal: Boolean(mainFinal),
    existingStickyDraft: Boolean(sticky?.noteId) && !stickyFinal,
    blockedForPhase1: Boolean(stickyFinal || mainFinal),
  };
}

/**
 * Preview pending sticky create (no write).
 */
async function previewStickyNoteSave(pool, clinicalContext, args = {}) {
  requireWritablePatientContext(clinicalContext);

  const encounterId =
    args.encounterId || clinicalContext.encounterId || null;
  if (!encounterId) {
    throw new AuthorizationError(
      400,
      "Select an encounter before creating a Sticky Note. " +
        "Provide the Encounter ID or a unique DOS, or open an encounter in Tia.",
    );
  }

  const encounter = await loadAuthorizedEncounter(
    pool,
    clinicalContext,
    encounterId,
  );

  const eligibility = await assessStickyPendEligibility(
    pool,
    clinicalContext,
    encounterId,
  );

  if (eligibility.blockedForPhase1) {
    const reason = eligibility.stickyFinal
      ? "The existing Sticky Note for this encounter is Final."
      : "The main clinical note for this encounter is Final.";
    return {
      ok: true,
      noop: true,
      encounterId: String(encounter.id),
      previewText: [
        "I cannot create a Pending Sticky Note from chat for this encounter.",
        reason,
        "The Sticky Note modal requires Addendum mode when the note is finalized.",
        "Addendum / Finalize from chat is not enabled in this phase.",
        "Use the Sticky Note modal in Rounding List / Note Editor for Addendum.",
        "No chart write was performed.",
      ].join("\n"),
      payload: null,
      blockedFinal: true,
    };
  }

  const clinicalFacts =
    String(args.clinicalFacts || "").trim() ||
    collectClinicalFactsFromPromptAndHistory(
      args.hintPrompt || "",
      args.history || [],
    );

  if (!clinicalFacts || clinicalFacts.length < 40) {
    throw new AuthorizationError(
      400,
      "Paste the clinical text to add via Sticky Note " +
        "(it will be appended to the encounter raw / original note), " +
        "then confirm the Sticky Note Pend/Save.",
    );
  }

  const existingStickyId =
    eligibility.existingStickyDraft && eligibility.sticky?.noteId
      ? String(eligibility.sticky.noteId)
      : null;
  const isUpdate = Boolean(existingStickyId);

  const noteType = resolveStickyNoteType({
    args: {
      ...args,
      noteType:
        args.noteType ||
        args.note_type ||
        eligibility.sticky?.note_type ||
        eligibility.sticky?.noteType ||
        null,
    },
    prompt: args.hintPrompt || clinicalFacts,
  });
  if (!noteType) {
    throw new AuthorizationError(400, stickyNoteTypeAskMessage());
  }
  const noteTypeLabel = stickyNoteTypeLabel(noteType);

  const identity = await assertClinicalContentMatchesActivePatient(
    pool,
    clinicalContext,
    `${clinicalFacts}\n${args.hintPrompt || ""}\n${args.stickyText || ""}`,
  );
  if (!identity.ok) {
    logInfo("stickyNoteSave.identity_mismatch", {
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
      encounterId: String(encounter.id),
      previewText: identity.message,
      payload: null,
      identityMismatch: true,
      identityMismatchCard,
    };
  }

  // StickyNoteModal Pend/Save: clinician text → raw_transcript as-is.
  // Create: POST body text. Update: full sticky body (prior + new), like the modal textarea.
  // Backend sticky API appends into MAIN raw_transcript and enqueues summarized_text.
  const priorSticky = String(eligibility.sticky?.stickyText || "").trim();
  let stickyText = String(
    args.raw_transcript || args.stickyText || "",
  ).trim();
  if (!stickyText) {
    stickyText =
      isUpdate && priorSticky
        ? `${priorSticky}\n\n${clinicalFacts}`
        : clinicalFacts;
  }
  if (!stickyText) {
    throw new AuthorizationError(
      400,
      "Sticky Note content is required (paste the clinical text to add).",
    );
  }

  let demographics = null;
  try {
    demographics = await readAuthorizedPatientDemographics(
      pool,
      clinicalContext,
      { recheckOwnership: false },
    );
  } catch {
    demographics = null;
  }
  const identityDigest = await getPatientIdentityForDigest(
    pool,
    clinicalContext,
  );

  const patientName =
    `${demographics?.first_name || ""} ${demographics?.last_name || ""}`.trim() ||
    identityDigest.name ||
    "—";
  const mrn = demographics?.mrn || identityDigest.mrn || encounter.mrn || "—";
  const dob = demographics?.dob || identityDigest.dob || "";
  const dos = formatDosForNotesApi(
    encounter.date_of_service || args.dos || null,
  );
  const author = actorDisplayName(clinicalContext);
  const locationName = encounter.location_name || "";

  const previewSnippet =
    stickyText.length > 1600 ? `${stickyText.slice(0, 1600)}\n…` : stickyText;

  const signedEncounter = encounter.is_signed_notes === true;
  const actionLabel = isUpdate
    ? "Pend/Save existing Sticky Note (action=pend)"
    : "Create Pending Sticky Note (action=pend)";
  const apiLine = isUpdate
    ? `Side effects of PUT /api/notes/sticky-note/${existingStickyId} (Pend/Save) — same as StickyNoteModal:`
    : "Side effects of POST /api/notes/sticky-note (Pend/Save) — same as StickyNoteModal:";
  const previewText = [
    isUpdate
      ? `I can PEND/SAVE the existing Sticky Note (${noteTypeLabel}) for this encounter.`
      : `I can CREATE a PENDING Sticky Note (${noteTypeLabel}) for this encounter.`,
    "This uses the same Sticky Note API as the Sticky Note modal (not the clinical draft API).",
    isUpdate ? `Existing Sticky Note ID: ${existingStickyId}` : null,
    "",
    `Patient: ${patientName}`,
    `MRN: ${mrn}`,
    `Encounter ID: ${encounter.id}`,
    `Date of Service: ${encounter.date_of_service || dos || "—"}`,
    `Location: ${locationName || "—"}`,
    `Note type: ${noteTypeLabel} (${noteType})`,
    `Author: ${author}`,
    `Action: ${actionLabel}`,
    signedEncounter
      ? "Encounter notes_signed=true: Pending Sticky is still allowed when the note is not Final (matches StickyNoteModal)."
      : null,
    "",
    apiLine,
    isUpdate
      ? "• Updates the existing sticky clinical_notes row (status Draft)."
      : "• Creates clinical_notes row with source='sticky_note' (status Draft).",
    "• Stores your text in transcription_sessions.sticky_note_text.",
    "• Appends new sticky content into the MAIN clinical note raw_transcript",
    "  for this encounter/DOS (creates a Draft main note if none exists).",
    "• Enqueues the summary job so summarized_text is generated from raw",
    "  (Summarized column) — same as StickyNoteModal Pend/Save.",
    "• Does NOT set encounters.is_signed_notes.",
    "• Does NOT finalize the sticky or main note (Finalize/Addendum disabled in chat Phase 1).",
    "",
    "Text that will be Pend/Saved to sticky + raw / original:",
    "-----",
    previewSnippet,
    "-----",
    "",
    isUpdate
      ? 'Reply "confirm" to Pend/Save this Sticky Note, or "cancel" to abort.'
      : 'Reply "confirm" to create this Pending Sticky Note, or "cancel" to abort.',
    "No chart write has been performed yet.",
  ]
    .filter((line) => line != null)
    .join("\n");

  const payload = {
    methodName: METHOD_NAME,
    encounterId: String(encounter.id),
    // Backend API body keys (allow-listed by method.backend.body)
    encounter_id: String(encounter.id),
    note_type: noteType,
    noteType,
    specialty: args.specialty || eligibility.sticky?.specialty || "General Medicine",
    dos,
    raw_transcript: stickyText,
    action: "pend",
    is_autosave: false,
    created_by: clinicalContext.actorId || null,
    author,
    // Metadata only — backend ignores these for authorization
    location: locationName,
    practice: String(clinicalContext.practiceId || ""),
    patient_name: patientName,
    patient_mrn: mrn === "—" ? "" : String(mrn),
    patient_fin: "",
    patient_dob: dob ? String(dob) : "",
    // Update path (StickyNoteModal existingNoteId → PUT)
    ...(isUpdate
      ? {
          id: existingStickyId,
          stickyNoteId: existingStickyId,
          operation: "update",
        }
      : { operation: "create" }),
    // Internal (stripped by backend body allow-list)
    stickyText,
    clinicalFacts,
    hintPrompt: args.hintPrompt || "",
  };

  logInfo("stickyNoteSave.preview", {
    encounterId: String(encounter.id),
    patientId: String(clinicalContext.patientId),
    noteType,
    operation: isUpdate ? "update" : "create",
    stickyNoteId: existingStickyId,
    stickyChars: stickyText.length,
  });

  return {
    ok: true,
    noop: false,
    encounterId: String(encounter.id),
    previewText,
    payload,
    existingSticky: isUpdate,
  };
}

/**
 * Mutate args into the POST /notes/sticky-note body before HTTP.
 */
function applyStickyPendBackendArgs(args, clinicalContext) {
  if (!args.encounterId && !args.encounter_id) {
    throw new AuthorizationError(400, "Encounter ID is required");
  }
  const stickyText = String(
    args.raw_transcript || args.clinicalFacts || args.stickyText || "",
  ).trim();
  if (!stickyText) {
    throw new AuthorizationError(400, "Sticky Note content is required");
  }

  const noteType = resolveStickyNoteType({
    args,
    prompt: args.hintPrompt || stickyText,
  });
  if (!noteType) {
    throw new AuthorizationError(400, stickyNoteTypeAskMessage());
  }

  // Force Phase 1 pend only — never trust LLM finalize/addendum.
  // StickyNoteModal Pend/Save: action=pend, is_autosave=false (strict boolean —
  // string "false" is truthy in JS and would SKIP the summary queue).
  args.action = "pend";
  args.is_autosave = false;
  args.encounter_id = String(args.encounterId || args.encounter_id);
  args.encounterId = args.encounter_id;
  args.note_type = noteType;
  args.noteType = noteType;
  args.specialty = args.specialty || "General Medicine";
  args.dos = formatDosForNotesApi(args.dos);
  args.raw_transcript = stickyText;
  args.created_by = clinicalContext.actorId || args.created_by || null;
  if (!args.author) args.author = actorDisplayName(clinicalContext);
  // Ensure JSON body always carries a real boolean (not "false")
  if (args.is_autosave !== false) args.is_autosave = false;

  // StickyNoteModal update path uses PUT /notes/sticky-note/:id
  const stickyNoteId = String(args.id || args.stickyNoteId || "").trim();
  if (stickyNoteId) {
    args.id = stickyNoteId;
    args.stickyNoteId = stickyNoteId;
    args.operation = "update";
  } else {
    args.operation = "create";
    delete args.id;
    delete args.stickyNoteId;
  }

  delete args.stickyText;
  delete args.clinicalFacts;
  delete args.hintPrompt;
  delete args.history;
  delete args.methodName;
  delete args.wantsFinalize;

  return args;
}

module.exports = {
  METHOD_NAME,
  NOTE_TYPE_IMC,
  NOTE_TYPE_IMC_LABEL,
  STICKY_NOTE_TYPES,
  detectSaveStickyNoteIntent,
  detectImcConsultGenerateIntent,
  generateStickyImcConsultText,
  resolveStickyNoteType,
  stickyNoteTypeAskMessage,
  assessStickyPendEligibility,
  previewStickyNoteSave,
  applyStickyPendBackendArgs,
  resolveEncounterTargetForWrite,
};
