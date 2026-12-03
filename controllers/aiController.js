// =====================================================
// AI CONTROLLER
// =====================================================

const db = require("../config/db");
const { randomUUID } = require("crypto");

const {
  createSession,
  getOwnedSession,
  updateOwnedSession,
  savePatientData,
  getPatientData,
} = require("../services/sessionService");

const {
  createChatSession,
  saveOwnedChatMessage,
  updateChatSession,
  compareAndAdvanceContextEpoch,
  getChatSessions,
  getChatSession,
  getOwnedChatMessages,
  deleteChatSession,
  getChatSessionByRedisId,
  reclaimChatSession,
} = require("../services/chatService");

const { AuthorizationError } = require("../services/authorizationService");
const { schedulePatientIndexing } = require("../services/vector/clinicalVectorWorker");
const { schedulePatientBm25Index } = require("../services/bm25/clinicalBm25Indexer");
const answerCache = require("../services/cache/clinicalAnswerCache");

const {
  buildActorContext,
  buildAuthorizedPracticeContext,
  authorizePatientInContext,
  hasAuthorizedPatientScope,
  hasAuthorizedPracticeScope,
  initialEpoch,
  readSessionEpoch,
  readDurableEpoch,
  parseClientEpoch,
  resolvePatientContextTransition,
  resolveRequestEncounterId,
  resolvePatientIdFromPracticeEncounter,
  incrementEpoch,
} = require("../services/clinicalContextService");
const {
  SESSION_CONTEXTS,
  deriveSessionContext,
  readSessionContext,
} = require("../services/sessionContextService");

const aiChatEngine = require("../services/aiChatEngine");
const { buildGeneralAssistantPrompt } = require("../prompts/generalPrompts");

const {
  extractPatientQuery,
  findPatients,
  resolveNamedPatientFromPrompt,
} = require("../utils/patientSearch");
const {
  fetchFullPatientData,
  readAuthorizedPatientDemographics,
  chartMatchesAuthorizedContext,
  reusableDatabaseChart,
} = require("../utils/patientFetch");
const {
  calendarDateYmd,
  formatDemographicAnswer,
  projectDemographicPatient,
} = require("../utils/patientUtils");

const {
  INTENTS,
  classifyIntentForTurn,
  buildWorkflowActionResponse,
  buildPracticeWorkflowResponse,
  buildBulkActionResponse,
  buildExternalToolResponse,
  createIntentResult,
  normalizeDispatchIntent,
  intentRequiresPatient,
  intentAllowsChartTools,
} = require("../router/questionRouter");
const { handleNote } = require("../handlers/noteHandler");
const { handleClinicalQA } = require("../handlers/clinicalHandler");
const { handleDischarge } = require("../handlers/dischargeHandler");
const { handleAnalytics } = require("../handlers/analyticsHandler");
const {
  handleEncounterList,
  NO_PATIENT_MESSAGE,
} = require("../handlers/encounterHandler");

const CREATE_NOTE_NEED_PATIENT_MSG =
  "Please select a patient first before creating a clinical note. " +
  "I will not create a note from pasted clinical content alone.";

/**
 * Global Chat note-generation assist: recover pasted clinical text, extract
 * unverified identity hints, and run authorized practice patient lookup.
 * Never auto-binds patient context / never treats CSN as encounter IDs.
 */
async function buildCreateNoteNeedPatientAssist({
  pool,
  practiceId,
  prompt,
  history = [],
} = {}) {
  const base = {
    message: CREATE_NOTE_NEED_PATIENT_MSG,
    options: null,
    hints: null,
  };
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
      collectClinicalFactsFromPromptAndHistory,
      extractIdentityHintsFromClinicalText,
      buildPatientLookupQueryFromClinicalHints,
    } = require("../services/actions/clinicalNoteDraftAction");
    const { findPatients } = require("../utils/patientSearch");

    if (
      !detectSaveClinicalNoteDraftIntent(prompt) ||
      !pool ||
      !practiceId
    ) {
      return base;
    }

    const facts = collectClinicalFactsFromPromptAndHistory(prompt, history);
    const hints = extractIdentityHintsFromClinicalText(facts || prompt);
    if (!hints) {
      return {
        message:
          "I recognized a request to generate a clinical note from the supplied text. " +
          "Please select the intended patient and encounter in Tia before I create a draft. " +
          "I will not save against an unverified chart.",
        options: null,
        hints: null,
      };
    }

    const identityBits = [];
    if (hints.fullName) identityBits.push(hints.fullName);
    if (hints.dob) identityBits.push(`DOB ${hints.dob}`);
    if (hints.mrn) identityBits.push(`MRN ${hints.mrn}`);
    const identityLabel = identityBits.join(", ");

    const query = buildPatientLookupQueryFromClinicalHints(hints);
    let results = [];
    if (query) {
      try {
        results = await findPatients(pool, query, practiceId);
      } catch {
        results = [];
      }
    }

    if (results.length === 1) {
      return {
        message:
          `I recognized a request to generate an IMC/clinical consult note. ` +
          `The supplied document appears to identify ${identityLabel || "a patient"}. ` +
          `I found a matching patient in your practice, but I will not automatically switch context or save a note. ` +
          `Please select/verify this patient and the intended encounter, then confirm the draft preview.`,
        options: mapPatientSearchOptions(results),
        hints,
      };
    }
    if (results.length > 1) {
      return {
        message:
          `I recognized a request to generate an IMC/clinical consult note. ` +
          `The supplied document appears to identify ${identityLabel || "a patient"}. ` +
          `Multiple practice patients match those identifiers — please select the intended patient and encounter. ` +
          `I will not create a note until you verify the chart.`,
        options: mapPatientSearchOptions(results),
        hints,
      };
    }

    return {
      message:
        `I recognized a request to generate an IMC/clinical consult note` +
        (identityLabel ? ` (document identifies ${identityLabel})` : "") +
        `. I could not verify that patient in your practice from those identifiers alone. ` +
        `Please select the correct patient and encounter in Tia. I will not save against an unverified chart.`,
      options: null,
      hints,
    };
  } catch {
    return base;
  }
}

function isCreateStickyNoteRequest(prompt, classification = null) {
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("../services/actions/stickyNoteSaveAction");
    return Boolean(
      detectSaveStickyNoteIntent(prompt)?.matched ||
        classification?.methodName === "save_encounter_sticky_note",
    );
  } catch {
    return classification?.methodName === "save_encounter_sticky_note";
  }
}

function isCreateClinicalNoteDraftRequest(prompt, classification = null) {
  if (isCreateStickyNoteRequest(prompt, classification)) return false;
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
    } = require("../services/actions/clinicalNoteDraftAction");
    return Boolean(
      detectSaveClinicalNoteDraftIntent(prompt) ||
        classification?.methodName === "save_encounter_clinical_note_draft",
    );
  } catch {
    return (
      classification?.methodName === "save_encounter_clinical_note_draft"
    );
  }
}

function formatEncounterSelectionConfirmation({
  patientLabel = "Patient",
  mrn = null,
  encounterId,
  dos,
  visitStatus = null,
  providerName = null,
} = {}) {
  const lines = [
    `Selected encounter for ${patientLabel}.`,
    "",
    mrn ? `MRN: ${mrn}` : null,
    `DOS: ${dos || "—"}`,
    providerName ? `Provider: ${providerName}` : null,
    visitStatus ? `Status: ${visitStatus}` : null,
    "",
    "Tia is now working with this encounter.",
  ].filter((line) => line != null);
  return lines.join("\n");
}

/**
 * Conversational encounter selection ("select this encounter" / "select this DOS").
 * Updates chatbot session context only — never a clinical chart write.
 */
async function resolveAndBindEncounterSelection({
  pool,
  clinicalContext,
  practiceContext = null,
  prompt,
  history = [],
  collectionRef = null,
  lastResolvedEncounter = null,
}) {
  const {
    detectSelectEncounterIntent,
    resolvePatientEncounterByDos,
    resolveReferencedEncounterCandidate,
    extractUuids,
  } = require("../services/actions/encounterTargetResolver");
  const { listPatientEncounters } = require("../services/encounterService");
  const {
    readAuthorizedPatientDemographics,
  } = require("../utils/patientFetch");
  const {
    loadAuthorizedEncounter,
  } = require("../services/actions/encounterSeenAction");

  const detected = detectSelectEncounterIntent(prompt);
  if (!detected?.matched) {
    return { handled: false };
  }

  if (!pool) {
    return {
      handled: true,
      ok: false,
      message:
        "Encounter selection is temporarily unavailable. No chart update was performed.",
    };
  }

  // Explicit date cue that failed to parse — never list all encounters
  if (detected.dateError) {
    return {
      handled: true,
      ok: false,
      message: `${detected.dateError} No chart update was performed.`,
    };
  }

  // Explicit UUID in the select prompt wins
  const promptUuids = extractUuids(prompt);
  let candidateEncounterId = null;
  let candidatePatientId = clinicalContext?.patientId || null;

  if (promptUuids.length === 1) {
    candidateEncounterId = promptUuids[0];
  } else if (promptUuids.length > 1) {
    return {
      handled: true,
      ok: false,
      message:
        "Multiple Encounter IDs were provided. Please send exactly one Encounter ID to select.",
    };
  } else if (
    (detected.mode === "dos" || detected.mode === "named") &&
    detected.dos
  ) {
    // Named patient + DOS (e.g. "use Madison Hill's encounter from December 1")
    if (detected.mode === "named" || !hasAuthorizedPatientScope(clinicalContext)) {
      try {
        const {
          resolveNamedWorklistTarget,
        } = require("../services/actions/namedWorklistTargetResolver");
        const named = resolveNamedWorklistTarget({
          prompt,
          history,
          collectionRef,
          clinicalContext: practiceContext || clinicalContext,
        });
        if (named.status === "worklist_unique" && named.encounterId) {
          candidateEncounterId = named.encounterId;
          if (named.patientId) candidatePatientId = named.patientId;
        } else if (named.status === "worklist_ambiguous") {
          return {
            handled: true,
            ok: false,
            message:
              "Multiple encounters match that request. Please specify the Encounter ID or a unique DOS. " +
              "I will not guess which visit to use.",
            matches: named.matches || [],
          };
        }
      } catch {
        /* fall through to active-patient DOS bind */
      }
    }

    if (!candidateEncounterId) {
      if (!hasAuthorizedPatientScope(clinicalContext)) {
        return {
          handled: true,
          ok: false,
          message:
            "Please select a patient first, then choose a date of service for that patient's encounter. " +
            "A DOS alone is not a practice-wide encounter selection.",
        };
      }
      let encounters = [];
      try {
        encounters = await listPatientEncounters(pool, clinicalContext, {
          limit: 50,
        });
      } catch (err) {
        return {
          handled: true,
          ok: false,
          message:
            err?.message ||
            "Unable to load this patient's encounters. No chart update was performed.",
        };
      }
      const byDos = resolvePatientEncounterByDos({
        encounters,
        dos: detected.dos,
        patientLabel: "the selected patient",
      });
      if (byDos.status === "unique") {
        candidateEncounterId = byDos.encounterId;
      } else {
        return {
          handled: true,
          ok: false,
          status: byDos.status,
          message: byDos.message,
          matches: byDos.matches || [],
        };
      }
    }
  } else {
    // "select this encounter" / "select this one"
    const ref = resolveReferencedEncounterCandidate({
      history,
      collectionRef,
      lastResolvedEncounter,
      activePatientId: clinicalContext?.patientId || null,
    });
    if (ref.status === "unique") {
      candidateEncounterId = ref.encounterId;
      if (ref.patientId) candidatePatientId = ref.patientId;
    } else if (ref.status === "ambiguous") {
      return {
        handled: true,
        ok: false,
        message:
          "Multiple encounters are available. Please specify the Encounter ID or DOS (YYYY-MM-DD) to select. " +
          "I will not guess which visit to use.",
        matches: ref.matches || [],
      };
    } else {
      return {
        handled: true,
        ok: false,
        message:
          "I do not have a recently resolved encounter to select. " +
          "Ask for this patient's encounters first, or provide the Encounter ID / DOS.",
      };
    }
  }

  if (!candidateEncounterId) {
    return {
      handled: true,
      ok: false,
      message:
        "I could not resolve which encounter to select. Please provide the Encounter ID or a unique DOS.",
    };
  }

  // Authorize: encounter must belong to patient + practice (DB source of truth)
  let bindPatientId = candidatePatientId;
  if (!bindPatientId && practiceContext?.practiceId) {
    try {
      const {
        resolvePatientIdFromPracticeEncounter,
      } = require("../services/clinicalContextService");
      bindPatientId = await resolvePatientIdFromPracticeEncounter(
        pool,
        candidateEncounterId,
        practiceContext.practiceId,
      );
    } catch {
      bindPatientId = null;
    }
  }

  if (!bindPatientId) {
    return {
      handled: true,
      ok: false,
      message:
        "Please select a patient first before selecting an encounter. No chart update was performed.",
    };
  }

  const authBase = hasAuthorizedPatientScope(clinicalContext)
    ? clinicalContext
    : await authorizePatientInContext(
        pool,
        practiceContext || clinicalContext,
        bindPatientId,
        { epoch: clinicalContext?.epoch || null, encounterId: null },
      );

  // Ensure patient matches active context when both present
  if (
    clinicalContext?.patientId &&
    String(clinicalContext.patientId) !== String(bindPatientId)
  ) {
    // Allow switch only when the referenced candidate explicitly names that patient
    // via trusted collection/history — still authorize before bind.
  }

  let encounter;
  try {
    const patientCtx =
      String(authBase.patientId) === String(bindPatientId)
        ? authBase
        : await authorizePatientInContext(
            pool,
            practiceContext || clinicalContext,
            bindPatientId,
            { epoch: authBase.epoch || null, encounterId: null },
          );
    encounter = await loadAuthorizedEncounter(
      pool,
      patientCtx,
      candidateEncounterId,
    );
  } catch (err) {
    return {
      handled: true,
      ok: false,
      message:
        err?.message ||
        "That encounter is not available in your authorized practice scope. No context was changed.",
    };
  }

  const dos =
    encounter?.date_of_service != null
      ? String(encounter.date_of_service).slice(0, 10)
      : null;

  let demographics = null;
  try {
    const patientCtx = await authorizePatientInContext(
      pool,
      practiceContext || clinicalContext,
      bindPatientId,
      { epoch: authBase.epoch || null, encounterId: candidateEncounterId },
    );
    demographics = await readAuthorizedPatientDemographics(pool, patientCtx, {
      recheckOwnership: false,
    });
  } catch {
    demographics = null;
  }

  const patientLabel =
    `${demographics?.first_name || ""} ${demographics?.last_name || ""}`.trim() ||
    "the selected patient";

  return {
    handled: true,
    ok: true,
    encounterId: String(candidateEncounterId),
    patientId: String(bindPatientId),
    dos,
    match: {
      encounterId: String(candidateEncounterId),
      patientId: String(bindPatientId),
      dateOfService: dos,
      visitStatus: encounter?.visit_status || null,
      providerName: encounter?.provider_name || null,
      mrn: demographics?.mrn || encounter?.mrn || null,
    },
    message: formatEncounterSelectionConfirmation({
      patientLabel,
      mrn: demographics?.mrn || encounter?.mrn || null,
      encounterId: String(candidateEncounterId),
      dos,
      visitStatus: encounter?.visit_status || null,
      providerName: encounter?.provider_name || null,
    }),
  };
}

/** @deprecated Use resolveAndBindEncounterSelection */
async function resolveAndBindActivePatientDosSelection(args) {
  return resolveAndBindEncounterSelection(args);
}

/**
 * True when the current short turn looks like an encounter pick (DOS / UUID /
 * patient+DOS) continuing a prior IMC/clinical note create request.
 */
function isPendingStickyNoteEncounterPick(prompt, history = []) {
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("../services/actions/stickyNoteSaveAction");
    const {
      extractDates,
      extractUuids,
    } = require("../services/actions/encounterTargetResolver");
    const {
      extractPatientQueryDeterministic,
      hasPatientSearchCriteria,
    } = require("../utils/patientSearch");

    if (detectSaveStickyNoteIntent(prompt)?.matched) return false;

    const text = String(prompt || "").trim();
    if (!text || text.length > 220) return false;

    const hasDos = extractDates(text).length > 0;
    const hasUuid = extractUuids(text).length === 1;
    const hasNamed =
      hasPatientSearchCriteria(extractPatientQueryDeterministic(text));
    const looksLikePick =
      hasDos ||
      hasUuid ||
      (hasNamed && /\b(dos|encounter|patient)\b/i.test(text));
    if (!looksLikePick) return false;

    const list = Array.isArray(history) ? history.slice(-10) : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const turn = list[i];
      if (!turn) continue;
      const content = String(turn.content || "");
      if (turn.role === "user" && detectSaveStickyNoteIntent(content)?.matched) {
        return true;
      }
      if (
        turn.role === "assistant" &&
        /PENDING Sticky Note|IMC Consult Note|Sticky Note|select an encounter before creating a Sticky|select(?:\/verify)? the intended patient and encounter/i.test(
          content,
        )
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isPendingClinicalNoteDraftEncounterPick(prompt, history = []) {
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
    } = require("../services/actions/clinicalNoteDraftAction");
    const {
      detectSaveStickyNoteIntent,
    } = require("../services/actions/stickyNoteSaveAction");
    const {
      extractDates,
      extractUuids,
    } = require("../services/actions/encounterTargetResolver");
    const {
      extractPatientQueryDeterministic,
      hasPatientSearchCriteria,
    } = require("../utils/patientSearch");

    if (detectSaveClinicalNoteDraftIntent(prompt)) return false;
    // IMC / sticky create follow-ups are handled by sticky pending pick
    if (detectSaveStickyNoteIntent(prompt)?.matched) return false;
    if (isPendingStickyNoteEncounterPick(prompt, history)) return false;

    const text = String(prompt || "").trim();
    if (!text || text.length > 220) return false;

    const hasDos = extractDates(text).length > 0;
    const hasUuid = extractUuids(text).length === 1;
    const hasNamed =
      hasPatientSearchCriteria(extractPatientQueryDeterministic(text));
    const looksLikePick =
      hasDos ||
      hasUuid ||
      (hasNamed && /\b(dos|encounter|patient)\b/i.test(text));
    if (!looksLikePick) return false;

    const list = Array.isArray(history) ? history.slice(-10) : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const turn = list[i];
      if (!turn) continue;
      const content = String(turn.content || "");
      if (
        turn.role === "user" &&
        detectSaveClinicalNoteDraftIntent(content)
      ) {
        return true;
      }
      if (
        turn.role === "assistant" &&
        /create (?:a |the )?clinical note|create the note|unsigned DRAFT|encounter must be selected.*create the note|select(?:\/verify)? the intended patient and encounter/i.test(
          content,
        ) &&
        !/PENDING Sticky Note|Sticky Note/i.test(content)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

const {
  handleSupportedWorkflowAction,
} = require("../handlers/actionHandler");
const {
  handlePracticeWorklist,
} = require("../handlers/practiceWorklistHandler");
const {
  handleBulkMarkSeen,
} = require("../handlers/bulkMarkSeenHandler");
const {
  handleBulkSidelist,
} = require("../handlers/bulkSidelistHandler");
const {
  handleBulkAssignProvider,
} = require("../handlers/bulkAssignProviderHandler");
const {
  handleBulkMedicalCodes,
} = require("../handlers/bulkMedicalCodesHandler");
const {
  handleBulkClinicalSummaryExtraction,
  handleClinicalSummaryExtraction,
} = require("../handlers/clinicalSummaryExtractionHandler");
const {
  isActionConfirmation,
  isActionCancellation,
  detectSeenUnseenIntent,
} = require("../services/actions/encounterTargetResolver");
const {
  resolveNamedWorklistTarget,
  formatAmbiguousWorklistAsk,
} = require("../services/actions/namedWorklistTargetResolver");
const {
  detectBulkMarkSeenIntent,
} = require("../services/actions/bulkMarkSeenAction");
const {
  detectBulkSidelistIntent,
  detectBulkSidelistWriteIntent,
  detectBulkSidelistReviewIntent,
} = require("../services/actions/bulkSidelistAction");
const {
  detectBulkAssignIntent,
  detectBulkAssignProviderIntent,
  detectBulkAssignReviewIntent,
} = require("../services/actions/bulkAssignProviderAction");
const {
  detectBulkMedicalCodesIntent,
} = require("../services/actions/bulkMedicalCodesAction");
const {
  detectBulkClinicalSummaryExtractionIntent,
  detectClinicalSummaryExtractionIntent,
} = require("../services/actions/clinicalSummaryExtractionAction");
const {
  routePromptToApiMethod,
} = require("../services/apiMethods/methodRouter");
require("../services/apiMethods/registerAll");
const {
  createHistoryTurn,
  mapDbMessageToHistoryTurn,
  buildActiveEpochPromptHistory,
} = require("../utils/conversationHistory");
const {
  understandClinicalQuestion,
  detectDemographicQuestion,
} = require("../services/clinicalQuestionUnderstanding");
const {
  shouldRequireClarification,
  buildClarificationMessage,
} = require("../services/clarificationService");
const { logInfo, logError } = require("../utils/safeLog");
const agentMemory = require("../services/memory/gcpAgentMemoryService");

async function scheduleClinicalIndexes(pool, clinicalContext) {
  await schedulePatientIndexing(pool, clinicalContext);
  // BM25 ensure is async: never block chart load on cold indexing.
  try {
    schedulePatientBm25Index(pool, clinicalContext);
  } catch (error) {
    logError("bm25.ensure_index", error);
  }
}

/**
 * Demographics fast path. Call only after authorizePatientInContext has
 * accepted this patient for the practice. One patients-table read, no Gemini.
 */
async function answerDemographicQuestion(pool, clinicalContext, detection) {
  const row = await readAuthorizedPatientDemographics(pool, clinicalContext, {
    recheckOwnership: false,
  });
  logInfo("demographics.fast_path", { field: detection.field });
  return {
    text: formatDemographicAnswer(detection, row, calendarDateYmd()),
    patient: projectDemographicPatient(row),
  };
}

const PATIENT_BOUND_CLARIFICATION =
  "A patient is selected, but I could not load chart context for a clinical answer. " +
  "Please reselect the patient or ask a specific clinical question about their record.";

/**
 * CLINICAL_QA execution (tools when enabled, else full-chart handler).
 */
async function runClinicalQaDispatch({
  patientData,
  history,
  prompt,
  clinicalContext,
  pool,
  expectedEpoch,
  assertContextActive,
  intentLabel = INTENTS.CLINICAL_QA,
  clinicalUnderstanding = null,
  onSummaryEvidence = null,
}) {
  const toolsEnabled = process.env.ENABLE_GEMINI_TOOLS !== "0";
  if (
    toolsEnabled &&
    clinicalContext &&
    hasAuthorizedPatientScope(clinicalContext) &&
    pool
  ) {
    try {
      const { runClinicalQaWithTools } = require("../services/geminiToolLoop");
      return await runClinicalQaWithTools({
        prompt,
        history,
        clinicalContext,
        pool,
        patientData,
        expectedEpoch,
        assertContextActive,
        clinicalUnderstanding,
        onSummaryEvidence,
      });
    } catch (err) {
      logError("tools.clinical_qa.fallback", err, {
        intent: intentLabel,
      });
    }
  }

  if (!patientData) {
    return PATIENT_BOUND_CLARIFICATION;
  }

  return handleClinicalQA({
    patientData,
    history,
    prompt,
    clinicalUnderstanding,
  });
}

// =====================================================
// DISPATCH TO HANDLER (risk-aware)
// =====================================================
// Classification never grants authz and never executes writes.

async function dispatchToHandler({
  patientData,
  history,
  prompt,
  classification,
  clinicalContext = null,
  pool = null,
  expectedEpoch = null,
  assertContextActive = null,
  authToken = null,
  doctorPreferences = {},
  onSummaryEvidence = null,
  collectionRef = null,
  lastResolvedEncounter = null,
  practiceContext = null,
}) {
  if (
    classification?.source === "demographics" &&
    pool &&
    hasAuthorizedPatientScope(clinicalContext)
  ) {
    const detected = detectDemographicQuestion(prompt);
    if (detected) {
      const answer = await readAuthorizedPatientDemographics(pool, clinicalContext);
      return formatDemographicAnswer(detected, answer, calendarDateYmd());
    }
  }

  let intent = normalizeDispatchIntent(
    classification?.intent || INTENTS.CLINICAL_QA,
  );
  let activeClassification = classification;
  const patientBound = hasAuthorizedPatientScope(clinicalContext);
  const practiceBound = hasAuthorizedPracticeScope(clinicalContext);
  const understanding = understandClinicalQuestion(prompt, {
    hasSelectedPatient: patientBound,
  });
  const promptWithPreferences = `${prompt}${agentMemory.preferencesInstruction(doctorPreferences)}`;

  if (classification?.intent === INTENTS.EXTERNAL_TOOL) {
    return buildExternalToolResponse();
  }
  // Confirm/cancel MUST run before bulk/worklist intent routing.
  // Gemini often labels "confirm" as BULK_ACTION from prior-turn context; a
  // valid pending preview always wins over generic bulk classification.
  if (
    pool &&
    (patientBound || practiceBound) &&
    (isActionConfirmation(prompt) || isActionCancellation(prompt))
  ) {
    if (practiceBound && !patientBound) {
      const confirmOpts = {
        pool,
        clinicalContext,
        prompt,
        history,
        contextEpoch: expectedEpoch,
        authToken,
        collectionRef: collectionRef || null,
        sessionEpoch: expectedEpoch,
      };
      const assignConfirm = await handleBulkAssignProvider(confirmOpts);
      if (assignConfirm?.message) return assignConfirm.message;

      const sidelistConfirm = await handleBulkSidelist(confirmOpts);
      if (sidelistConfirm?.message) return sidelistConfirm.message;

      const bulkConfirm = await handleBulkMarkSeen(confirmOpts);
      if (bulkConfirm?.message) return bulkConfirm.message;
    }
    if (patientBound) {
      const actionReply = await handleSupportedWorkflowAction({
        pool,
        clinicalContext,
        prompt,
        history,
        contextEpoch: expectedEpoch,
        authToken,
      });
      if (actionReply) return actionReply;
    }
  }

  // Encounter context selection ("select this encounter" / "select this DOS").
  // Conversational bind only — never ActionGateway / clinical write refuse.
  try {
    const {
      detectSelectEncounterIntent,
      isExplicitPracticeWideDosListPrompt,
    } = require("../services/actions/encounterTargetResolver");
    if (
      detectSelectEncounterIntent(prompt) &&
      !isExplicitPracticeWideDosListPrompt(prompt) &&
      !isCreateClinicalNoteDraftRequest(prompt, classification) &&
      !isPendingClinicalNoteDraftEncounterPick(prompt, history)
    ) {
      const selection = await resolveAndBindEncounterSelection({
        pool,
        clinicalContext,
        practiceContext: practiceContext || clinicalContext,
        prompt,
        history,
        collectionRef,
        lastResolvedEncounter,
      });
      if (selection.handled) {
        if (selection.ok && selection.encounterId) {
          if (typeof onSummaryEvidence === "function") {
            try {
              onSummaryEvidence({
                type: "encounter_selection",
                encounterId: selection.encounterId,
                patientId: selection.patientId || clinicalContext?.patientId || null,
                dos: selection.dos || null,
                match: selection.match || null,
              });
            } catch {
              /* optional */
            }
          }
        }
        return selection.message;
      }
      // Matched selection intent but resolver declined — never write-refuse
      return (
        selection.message ||
        "I could not resolve which encounter to select. Please provide the Encounter ID or a unique DOS. No chart update was performed."
      );
    }
  } catch (err) {
    try {
      const {
        detectSelectEncounterIntent,
      } = require("../services/actions/encounterTargetResolver");
      if (detectSelectEncounterIntent(prompt)) {
        logError("chat.encounter_selection", err);
        return (
          "Encounter selection failed. No chart update was performed. " +
          "Please provide the Encounter ID or a unique DOS."
        );
      }
    } catch {
      /* fall through */
    }
    /* fall through to normal routing */
  }

  // Sticky Note create and clinical note draft must never fall into practice
  // worklist / bulk review — even if Gemini mislabeled the turn.
  if (isCreateStickyNoteRequest(prompt, classification)) {
    if (!hasAuthorizedPatientScope(clinicalContext)) {
      return (
        "I recognized a request to create a Sticky Note. " +
        "Please select the intended patient and encounter in Tia before I create it. " +
        "I will not save a Sticky Note against an unverified chart."
      );
    }
    if (classification) {
      classification.intent = INTENTS.WORKFLOW_ACTION;
      classification.methodName = "save_encounter_sticky_note";
      classification.nextAction = "route_method";
    }
  } else if (isCreateClinicalNoteDraftRequest(prompt, classification)) {
    if (!hasAuthorizedPatientScope(clinicalContext)) {
      const assist = await buildCreateNoteNeedPatientAssist({
        pool,
        practiceId: clinicalContext?.practiceId || null,
        prompt,
        history,
      });
      return assist.message;
    }
    // Patient-bound: continue into WORKFLOW_ACTION / ActionGateway path below
    // by forcing classification onto the draft method.
    if (classification) {
      classification.intent = INTENTS.WORKFLOW_ACTION;
      classification.methodName = "save_encounter_clinical_note_draft";
      classification.nextAction = "route_method";
    }
  } else if (
    classification?.intent === INTENTS.PRACTICE_WORKFLOW ||
    intent === INTENTS.PRACTICE_WORKFLOW
  ) {
    // Phase 1 — practice worklists (read-only, no patient chart)
    if (!practiceBound) {
      return "Practice authorization is required for worklist requests. No patient chart was loaded.";
    }
    const worklist = await handlePracticeWorklist({
      pool,
      clinicalContext,
      prompt,
      history,
      priorCollectionRef: collectionRef || null,
    });
    if (typeof onSummaryEvidence === "function" && worklist?.collectionRef) {
      try {
        onSummaryEvidence({
          type: "practice_worklist_collection",
          collectionRef: worklist.collectionRef,
        });
      } catch {
        // evidence hook is optional
      }
    }
    return (
      worklist?.message ||
      buildPracticeWorkflowResponse(activeClassification)
    );
  }

  // Phase 2.1–2.5 — practice bulk mark-seen, Sidelist, assign, medical codes, summary extract
  const wantsBulkSidelist =
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (detectBulkSidelistWriteIntent(prompt) ||
      detectBulkSidelistReviewIntent(prompt) ||
      classification?.methodName === "bulk_update_encounter_sidelist" ||
      classification?.methodName === "bulk_review_encounter_sidelist");
  const wantsBulkAssign =
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (detectBulkAssignProviderIntent(prompt) ||
      detectBulkAssignReviewIntent(prompt) ||
      classification?.methodName === "bulk_assign_encounter_provider" ||
      classification?.methodName === "bulk_review_assignable_encounters");
  const wantsBulkCodes =
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (detectBulkMedicalCodesIntent(prompt) ||
      classification?.methodName === "bulk_get_encounter_medical_codes");
  const wantsBulkExtract =
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (detectBulkClinicalSummaryExtractionIntent(prompt) ||
      classification?.methodName === "bulk_extract_clinical_facts_from_summaries");
  const wantsBulkSeen =
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (detectBulkMarkSeenIntent(prompt) ||
      classification?.methodName === "bulk_mark_encounters_seen");
  if (
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (classification?.intent === INTENTS.BULK_ACTION ||
      intent === INTENTS.BULK_ACTION ||
      wantsBulkSeen ||
      wantsBulkSidelist ||
      wantsBulkAssign ||
      wantsBulkCodes ||
      wantsBulkExtract)
  ) {
    if (!practiceBound) {
      return "Practice authorization is required for bulk practice actions. No chart update was performed.";
    }

    const emitCollection = (bulk) => {
      if (typeof onSummaryEvidence === "function" && bulk?.collectionRef) {
        try {
          onSummaryEvidence({
            type: "practice_worklist_collection",
            collectionRef: bulk.collectionRef,
          });
        } catch {
          // optional
        }
      }
    };

    const bulkOpts = {
      pool,
      clinicalContext,
      prompt,
      history,
      contextEpoch: expectedEpoch,
      authToken,
      collectionRef,
      sessionEpoch: expectedEpoch,
    };

    // Defense: pending confirm/cancel inside BULK_ACTION misclassification
    if (isActionConfirmation(prompt) || isActionCancellation(prompt)) {
      const assignConfirm = await handleBulkAssignProvider(bulkOpts);
      if (assignConfirm?.message) return assignConfirm.message;
      const sidelistConfirm = await handleBulkSidelist(bulkOpts);
      if (sidelistConfirm?.message) return sidelistConfirm.message;
      const seenConfirm = await handleBulkMarkSeen(bulkOpts);
      if (seenConfirm?.message) return seenConfirm.message;
      return "There is no pending bulk action to confirm or cancel. No chart update was performed.";
    }

    if (wantsBulkSidelist) {
      const bulk = await handleBulkSidelist(bulkOpts);
      emitCollection(bulk);
      if (bulk?.message) return bulk.message;
      return buildBulkActionResponse();
    }

    if (wantsBulkAssign) {
      const bulk = await handleBulkAssignProvider(bulkOpts);
      emitCollection(bulk);
      if (bulk?.message) return bulk.message;
      return buildBulkActionResponse();
    }

    if (wantsBulkCodes) {
      const bulk = await handleBulkMedicalCodes(bulkOpts);
      emitCollection(bulk);
      if (bulk?.message) return bulk.message;
      return buildBulkActionResponse();
    }

    if (wantsBulkExtract) {
      const bulk = await handleBulkClinicalSummaryExtraction(bulkOpts);
      emitCollection(bulk);
      if (bulk?.message) return bulk.message;
      return buildBulkActionResponse();
    }

    const bulk = await handleBulkMarkSeen(bulkOpts);
    emitCollection(bulk);
    if (bulk?.message) return bulk.message;
    return buildBulkActionResponse();
  }

  // Phase 2.5 — patient-bound clinical summary extraction (read-only).
  // Never steal IMC / clinical note generation (paste often looks like extract).
  if (
    patientBound &&
    !isCreateClinicalNoteDraftRequest(prompt, classification) &&
    (detectClinicalSummaryExtractionIntent(prompt) ||
      classification?.methodName === "extract_clinical_facts_from_summaries")
  ) {
    const extracted = await handleClinicalSummaryExtraction({
      pool,
      clinicalContext,
      prompt,
      history,
      encounterId: clinicalContext.encounterId || null,
    });
    if (extracted?.message) return extracted.message;
  }

  // Prefer method already chosen by LLM-first intent; else catalog router.
  // Chart tools / method routing only when patient is authorized — never from NONE/PRACTICE.
  // New methods = registerMethod only; no per-method keyword growth in router.
  // Never let practice-worklist fastMatch steal ENCOUNTER_LIST (patient-scoped SQL path).
  let routedMethod = null;
  const preserveEncounterList = intent === INTENTS.ENCOUNTER_LIST;
  if (
    patientBound &&
    classification?.methodName &&
    (intent === INTENTS.WORKFLOW_ACTION || intent === INTENTS.NOTE)
  ) {
    routedMethod = {
      methodName: classification.methodName,
      payload: classification.methodPayload || {},
      confidence: classification.confidence,
      source: classification.source || "gemini",
    };
  } else if (patientBound && !preserveEncounterList) {
    routedMethod = await routePromptToApiMethod(prompt, {
      useGemini: process.env.INTENT_USE_GEMINI !== "0",
      // NOTE summarize must still reach the sticky method catalog / fastMatch
      force:
        intent === INTENTS.WORKFLOW_ACTION || intent === INTENTS.NOTE,
    });
  }
  if (patientBound && routedMethod?.methodName && !preserveEncounterList) {
    intent = INTENTS.WORKFLOW_ACTION;
    activeClassification = createIntentResult({
      intent: INTENTS.WORKFLOW_ACTION,
      reason: `api method: ${routedMethod.methodName}`,
      source: routedMethod.source || classification?.source || "rules",
      methodName: routedMethod.methodName,
      methodPayload: routedMethod.payload || null,
    });
  }

  // Vague follow-up with no history → ask once; with history → continue as QA.
  // Never clarify away a resolved API-method / workflow write.
  if (intent === INTENTS.CLARIFICATION && !routedMethod?.methodName) {
    if (shouldRequireClarification({ prompt, history })) {
      logInfo("routing.clarification", { hasPatient: patientBound });
      return buildClarificationMessage({ hasPatient: patientBound });
    }
    intent = patientBound ? INTENTS.CLINICAL_QA : INTENTS.GENERAL;
    logInfo("routing.clarification_upgraded", {
      to: intent,
      historyTurns: Array.isArray(history) ? history.length : 0,
    });
  } else if (
    !routedMethod?.methodName &&
    intent !== INTENTS.WORKFLOW_ACTION &&
    shouldRequireClarification({ prompt, history })
  ) {
    logInfo("routing.clarification", { hasPatient: patientBound, from: intent });
    return buildClarificationMessage({ hasPatient: patientBound });
  }

  // Defense in depth: never bare-GENERAL while a patient is authorized
  if (intent === INTENTS.GENERAL && patientBound) {
    logInfo("routing.patient_bound_fail_closed", {
      from: INTENTS.GENERAL,
      to: INTENTS.CLINICAL_QA,
    });
    intent = INTENTS.CLINICAL_QA;
  }

  // Educational ask (even with a selected patient) — no chart dump
  if (
    understanding.isGeneralKnowledge &&
    (intent === INTENTS.CLINICAL_QA || intent === INTENTS.GENERAL)
  ) {
    logInfo("routing.general_knowledge", {
      focus: understanding.primaryFocus,
      patientBound,
    });
    return aiChatEngine.runChatEngine(buildGeneralAssistantPrompt({ prompt: promptWithPreferences }));
  }

  if (intent === INTENTS.WORKFLOW_ACTION) {
    // Supported actions: preview → chat confirm → commit (never silent write)
    if (pool && patientBound) {
      const actionReply = await handleSupportedWorkflowAction({
        pool,
        clinicalContext,
        prompt,
        history,
        contextEpoch: expectedEpoch,
        forceRoute: true,
        authToken,
        preRouted: routedMethod,
        collectionRef: collectionRef || null,
      });
      if (actionReply) return actionReply;
    }
    // Unsupported writes remain classify-only refusals
    return buildWorkflowActionResponse(activeClassification);
  }

  if (
    intent === INTENTS.GENERAL ||
    classification?.intent === INTENTS.APP_KNOWLEDGE ||
    classification?.intent === INTENTS.MEDICAL_KNOWLEDGE
  ) {
    // No patient chart — durable general / knowledge path (never chart tools)
    return aiChatEngine.runChatEngine(
      buildGeneralAssistantPrompt({
        prompt: promptWithPreferences,
        history,
      }),
    );
  }

  // Deterministic encounter list — never fall through to generic Gemini.
  // Prefer practice worklist with explicit patientId so count/list SQL, pagination,
  // lastWorklistCollection, and bulk actions stay patient-scoped.
  if (intent === INTENTS.ENCOUNTER_LIST) {
    if (!hasAuthorizedPatientScope(clinicalContext)) {
      if (isCreateClinicalNoteDraftRequest(prompt, classification)) {
        const assist = await buildCreateNoteNeedPatientAssist({
          pool,
          practiceId: clinicalContext?.practiceId || null,
          prompt,
          history,
        });
        return assist.message;
      }
      return NO_PATIENT_MESSAGE;
    }
    if (practiceBound && pool) {
      const worklist = await handlePracticeWorklist({
        pool,
        clinicalContext,
        prompt,
        history,
        priorCollectionRef: collectionRef || null,
        forcePatientScope: true,
      });
      if (typeof onSummaryEvidence === "function" && worklist?.collectionRef) {
        try {
          onSummaryEvidence({
            type: "practice_worklist_collection",
            collectionRef: worklist.collectionRef,
          });
        } catch {
          // evidence hook is optional
        }
      }
      if (worklist?.message) return worklist.message;
    }
    return handleEncounterList({
      clinicalContext,
      pool,
      expectedEpoch,
      assertContextActive,
    });
  }

  if (intent === INTENTS.ANALYTICS) {
    return handleAnalytics({ patientData, history, prompt: promptWithPreferences });
  }

  // Grounded note retrieval (any intent) — never invent IMC/consult/clinical note body
  if (patientBound && pool) {
    try {
      const {
        detectNoteRetrievalRequest,
        retrieveClinicalNotesForPrompt,
      } = require("../services/clinicalNoteRetrieval");
      if (detectNoteRetrievalRequest(prompt)) {
        const retrieved = await retrieveClinicalNotesForPrompt({
          pool,
          clinicalContext,
          prompt,
          includeDraft: true,
        });
        if (retrieved?.message) return retrieved.message;
      }
    } catch (err) {
      logError("clinicalNote.retrieval.dispatch", err);
    }
  }

  switch (intent) {
    case INTENTS.NOTE:
      return handleNote({
        patientData,
        history,
        prompt: promptWithPreferences,
        clinicalContext,
        pool,
      });
    case INTENTS.DISCHARGE:
      return handleDischarge({ patientData, history, prompt: promptWithPreferences });
    case INTENTS.CLINICAL_QA:
    case INTENTS.PATIENT_LOOKUP:
    default: {
      // PATIENT_LOOKUP with an already-bound patient falls through to clinical QA
      return runClinicalQaDispatch({
        patientData,
        history,
        prompt: promptWithPreferences,
        clinicalContext,
        pool,
        expectedEpoch,
        assertContextActive,
        intentLabel: intent,
        clinicalUnderstanding: understanding,
        onSummaryEvidence,
      });
    }
  }
}

async function dispatchWithClinicalAnswerCache(options) {
  const { pool, clinicalContext, prompt, history,
    classification, doctorPreferences } = options;
  // Encounter context selection must see full history / collectionRef —
  // never strip history via the clinical answer cache path.
  try {
    const {
      detectSelectEncounterIntent,
    } = require("../services/actions/encounterTargetResolver");
    if (detectSelectEncounterIntent(prompt)) {
      return dispatchToHandler(options);
    }
  } catch {
    /* continue to cache path */
  }
  const questionKey = answerCache.cacheableQuestion(prompt, classification, history);
  if (!questionKey || !pool || !hasAuthorizedPatientScope(clinicalContext)) {
    return dispatchToHandler(options);
  }

  let fingerprint;
  let freshChart;
  try {
    // A chart just read from SQL in this request is already authorized. A Redis
    // copy is not fingerprinted: its TTL is two hours, so notes may have changed.
    freshChart = reusableDatabaseChart(options.patientData, clinicalContext);
    if (!freshChart) {
      freshChart = await fetchFullPatientData(
        pool, clinicalContext.patientId, clinicalContext.practiceId,
      );
      await savePatientData(clinicalContext.practiceId, clinicalContext.patientId, freshChart);
    }
    fingerprint = await answerCache.chartFingerprint(pool, clinicalContext, freshChart);
  } catch {
    return dispatchToHandler(options);
  }
  const key = answerCache.cacheKey(
    clinicalContext, questionKey, fingerprint, doctorPreferences,
  );
  const cached = await answerCache.readClinicalAnswer(key);
  if (cached) {
    try {
      const currentFingerprint = await answerCache.chartFingerprint(
        pool, clinicalContext, freshChart,
      );
      const active = await options.assertContextActive?.(options.expectedEpoch);
      if (currentFingerprint === fingerprint && active?.ok) {
        logInfo("rag.answer_cache", { hit: true });
        return cached;
      }
    } catch {
      // Current chart cannot be verified: let the normal request path handle it.
    }
  }

  logInfo("rag.answer_cache", { hit: false });

  const summaryReferences = [];
  let usedToolNames = [];
  const result = await dispatchToHandler({
    ...options,
    patientData: freshChart,
    history: questionKey.startsWith("exact:") ? history : [],
    onSummaryEvidence: (references, names) => {
      summaryReferences.push(...(references || []));
      usedToolNames = names || [];
    },
  });
  if (answerCache.isCacheableAnswer(result, summaryReferences, usedToolNames)) {
    try {
      const currentFingerprint = await answerCache.chartFingerprint(
        pool, clinicalContext, freshChart,
      );
      const active = await options.assertContextActive?.(options.expectedEpoch);
      if (currentFingerprint === fingerprint && active?.ok &&
          typeof options.onCacheCandidate === "function") {
        options.onCacheCandidate({ key, answer: result, summaryReferences, usedToolNames });
      }
    } catch {
      // Cache writes are optional; do not change the clinician's answer.
    }
  }
  return result;
}

// =====================================================
// AUTHORIZED PATIENT CHART LOADER
// =====================================================
// Expects a trusted ClinicalContext (actor + practice + patient already
// authorized for this request). Does not rebuild authz or invent encounter.

async function loadAuthorizedPatientChart(pool, clinicalContext) {
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }

  const { practiceId, patientId } = clinicalContext;

  let patientData = await getPatientData(practiceId, patientId);

  if (!chartMatchesAuthorizedContext(patientData, clinicalContext)) {
    logInfo("patient.chart.fetch", { source: "db" });
    patientData = await fetchFullPatientData(pool, patientId, practiceId);
    await savePatientData(practiceId, patientId, patientData);
  } else {
    logInfo("patient.chart.fetch", { source: "cache" });
  }

  return patientData;
}

function sendAuthError(res, err) {
  const status = err.status || 403;
  return res.status(status).json({
    success: false,
    message: err.message || "Access denied",
  });
}

function sessionNotFound(res) {
  return res.status(404).json({
    success: false,
    message: "Session not found",
  });
}

function staleContextResponse(res, transition) {
  return res.status(transition.status || 409).json({
    success: false,
    message: transition.message || "Clinical context epoch is out of date",
    contextEpoch: transition.epoch ?? null,
    patientId: transition.patientId ?? null,
  });
}

function allowsNamedPatientClinicalBind(intent) {
  return (
    intent === INTENTS.WORKFLOW_ACTION ||
    intent === INTENTS.CLINICAL_ACTION ||
    intent === INTENTS.PATIENT_LOOKUP
  );
}

function formatSelectedPatientReadyMessage(patientRow) {
  const name = `${patientRow?.first_name || ""} ${patientRow?.last_name || ""}`
    .trim() || "this patient";
  const mrn = String(patientRow?.mrn || "").trim() || "—";
  const dob = patientRow?.dob
    ? String(patientRow.dob).slice(0, 10)
    : "—";
  return [
    `Selected patient: ${name}`,
    `MRN: ${mrn}`,
    `DOB: ${dob}`,
    "",
    "Ask about this patient, or continue with an encounter-specific action.",
  ].join("\n");
}

function mapPatientSearchOptions(results = []) {
  return results.map((p) => ({
    patientId: p.patient_id,
    mrn: p.mrn,
    name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
    dob: p.dob,
    gender: p.gender,
    patientType: p.patient_type,
  }));
}

/**
 * Practice-scoped named-patient bind for clinical writes when the session has
 * no patient yet but the prompt names one (e.g. "sign today Wright, Samuel note").
 * Reuses findPatients + authorizePatientInContext + durable epoch CAS.
 */
async function bindNamedPatientForClinicalAction({
  pool,
  prompt,
  practiceId,
  practiceContext,
  dbSessionId,
  userId,
  activeEpoch,
  bodyEncounterId = null,
  collectionRef = null,
  history = [],
}) {
  // Prefer worklist patient + DOS → exact encounter (never latest fallback)
  let worklistEncounterId = bodyEncounterId || null;
  let worklistPatientId = null;
  try {
    const namedWl = resolveNamedWorklistTarget({
      prompt,
      history,
      collectionRef,
      clinicalContext: practiceContext,
    });
    if (namedWl.status === "worklist_unique" && namedWl.patientId) {
      worklistPatientId = namedWl.patientId;
      if (namedWl.encounterId) worklistEncounterId = namedWl.encounterId;
    } else if (namedWl.status === "worklist_ambiguous") {
      return {
        named: {
          status: "ambiguous",
          results: [],
          extracted: namedWl.extracted || {},
        },
        bound: false,
        worklistAmbiguous: true,
        matches: namedWl.matches || [],
      };
    }
  } catch {
    /* fall through to DB name search */
  }

  let named;
  if (worklistPatientId) {
    named = {
      status: "unique",
      patient: { patient_id: worklistPatientId },
      extracted: {},
      results: [],
    };
  } else {
    named = await resolveNamedPatientFromPrompt(pool, prompt, practiceId);
    if (named.status !== "unique") {
      return { named, bound: false };
    }
  }

  // Patient + DOS against authorized encounter list when worklist miss
  let resolvedEncounterId = worklistEncounterId || bodyEncounterId || null;
  if (!resolvedEncounterId && pool) {
    try {
      const {
        extractDates,
      } = require("../services/actions/encounterTargetResolver");
      const {
        listPatientEncounters,
      } = require("../services/encounterService");
      const {
        resolveEncounterTargetForWrite,
      } = require("../services/actions/clinicalNoteDraftAction");
      const dates = extractDates(prompt);
      if (dates.length) {
        const tempCtx = await authorizePatientInContext(
          pool,
          practiceContext,
          named.patient.patient_id,
          { epoch: activeEpoch, encounterId: null },
        );
        const encounters = await listPatientEncounters(pool, tempCtx, {
          limit: 25,
        });
        const resolved = resolveEncounterTargetForWrite({
          prompt,
          history,
          clinicalContext: tempCtx,
          encounters,
        });
        if (resolved.encounterId) {
          resolvedEncounterId = resolved.encounterId;
        } else if (resolved.reason === "ambiguous_date") {
          return {
            named,
            bound: false,
            encounterAmbiguous: true,
            dos: dates[0],
          };
        } else if (dates.length === 1) {
          return {
            named,
            bound: false,
            encounterNotFound: true,
            dos: dates[0],
            patientId: String(named.patient.patient_id),
          };
        }
      }
    } catch {
      /* keep patient-only bind */
    }
  }

  const nextEpoch = incrementEpoch(activeEpoch);
  const clinicalContext = await authorizePatientInContext(
    pool,
    practiceContext,
    named.patient.patient_id,
    {
      epoch: nextEpoch,
      encounterId: resolvedEncounterId || null,
    },
  );
  const activeSessionContext = deriveSessionContext({
    patientId: named.patient.patient_id,
    encounterId: clinicalContext.encounterId,
  });
  const casRow = await compareAndAdvanceContextEpoch({
    sessionId: dbSessionId,
    userId,
    expectedEpoch: activeEpoch,
    nextEpoch,
    patientId: named.patient.patient_id,
    sessionContext: activeSessionContext,
    encounterId: clinicalContext.encounterId,
  });
  if (!casRow) {
    return { named, bound: false, stale: true };
  }

  return {
    named,
    bound: true,
    clinicalContext,
    activePatientId: String(named.patient.patient_id),
    activeEpoch: nextEpoch,
    activeSessionContext,
  };
}

/**
 * After a long Gemini call, ensure Redis + durable DB epochs still match the
 * generation's epoch. Prevents old responses from binding after a switch.
 */
async function assertEpochStillActive(
  sessionId,
  userId,
  expectedEpoch,
  dbSessionId = null,
) {
  const latest = await getOwnedSession(sessionId, userId);
  if (!latest) return { ok: false, reason: "missing" };

  const redisEpoch = readSessionEpoch(latest);
  if (redisEpoch !== expectedEpoch) {
    return {
      ok: false,
      reason: "stale",
      epoch: redisEpoch,
      patientId: latest.patientId,
    };
  }

  if (dbSessionId) {
    const dbRow = await getChatSession(dbSessionId, userId);
    if (!dbRow) return { ok: false, reason: "missing" };
    const durableEpoch = readDurableEpoch(dbRow);
    if (durableEpoch !== expectedEpoch) {
      return {
        ok: false,
        reason: "stale",
        epoch: durableEpoch,
        patientId: dbRow.patient_id,
      };
    }
  }

  return { ok: true, session: latest };
}

// =====================================================
// MAIN CHAT — generateWithHistory
// =====================================================

const updateDoctorPreferences = async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
  try {
    const result = await agentMemory.saveDoctorPreferences({
      userId,
      preferences: req.body?.preferences,
    });
    if (!result.accepted) {
      return res.status(503).json({ success: false, message: "Doctor preference memory is disabled" });
    }
    return res.status(result.saved ? 200 : 202).json({
      success: true,
      status: result.saved ? "saved" : "pending",
      preferences: result.preferences,
    });
  } catch (error) {
    if (/preferences|preference|Unsupported|At least one/.test(error.message || "")) {
      return res.status(400).json({ success: false, message: error.message });
    }
    logError("doctor.preferences.save", error);
    return res.status(502).json({ success: false, message: "Doctor preference memory is unavailable" });
  }
};

const generateWithHistory = async (req, res) => {
  try {
    const pool = await db.getPool();

    const {
      prompt,
      sessionId,
      patientId: bodyPatientId,
      dbSessionId: clientDbSessionId,
      encounterId: bodyEncounterIdRaw,
      dateOfService: bodyDateOfService,
      contextMode: bodyContextMode,
    } = req.body;
    let patientId = bodyPatientId;
    let bodyEncounterId = bodyEncounterIdRaw;

    // Authenticated identity from JWT only — never trust body/query userId
    const userId = req.user?.id;
    // Forward same Bearer token to main-backend APIs on confirmed writes
    const authToken =
      require("../services/backendApiClient").extractBearerToken(
        req.headers?.authorization,
      );

    if (!prompt?.trim()) return res.json({ success: false, message: "Prompt is required" });
    if (!userId)          return res.json({ success: false, message: "User ID is required" });

    if (!prompt || !prompt.trim()) {
      return res.json({
        success: false,
        message: "Prompt is required",
      });
    }

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    // Trusted practice scope for patient-context chatbot operations.
    // Reuses authorizationService via clinicalContextService.
    const practiceContext = await buildAuthorizedPracticeContext(pool, req);
    const practiceId = practiceContext.practiceId;
    req.clinicalContext = practiceContext;

    // Encounter-level open (rounding list) may send encounterId without
    // patientId. Recover the practice-scoped patient so create-note / chart
    // flows do not fall through to "select a patient" / encounter-list copy.
    let patientResolvedFromEncounter = false;
    if (
      (!patientId || String(patientId).trim() === "") &&
      bodyEncounterId &&
      String(bodyEncounterId).trim() !== ""
    ) {
      try {
        const fromEncounter = await resolvePatientIdFromPracticeEncounter(
          pool,
          bodyEncounterId,
          practiceId,
        );
        if (fromEncounter) {
          patientId = fromEncounter;
          patientResolvedFromEncounter = true;
        }
      } catch (err) {
        logError("chat.context.resolve_patient_from_encounter", err);
      }
    }

    logInfo("chat.request.context", {
      hasSessionId: Boolean(sessionId),
      hasPatientId: Boolean(patientId),
      hasEncounterId: Boolean(bodyEncounterId),
      hasDateOfService: Boolean(bodyDateOfService),
      contextMode: bodyContextMode || null,
      hasPracticeId: Boolean(req.body?.practiceId),
      patientResolvedFromEncounter,
      promptChars: String(prompt || "").length,
      createNoteIntent: (() => {
        try {
          return Boolean(
            require("../services/actions/clinicalNoteDraftAction").detectSaveClinicalNoteDraftIntent(
              prompt,
            ),
          );
        } catch {
          return false;
        }
      })(),
      createStickyIntent: (() => {
        try {
          return Boolean(
            require("../services/actions/stickyNoteSaveAction").detectSaveStickyNoteIntent(
              prompt,
            )?.matched,
          );
        } catch {
          return false;
        }
      })(),
    });

    // Intent classification happens BEFORE patient-context validation.
    // hasPatientContext is true only when a patient is already bound — never
    // merely because a (possibly general) sessionId exists.
    let historyForClassify = [];
    let earlySessionPatientId = null;
    if (sessionId) {
      try {
        const earlySession = await getOwnedSession(sessionId, userId);
        if (earlySession?.patientId) {
          earlySessionPatientId = earlySession.patientId;
        }
        if (earlySession?.history?.length) {
          historyForClassify = buildActiveEpochPromptHistory(
            earlySession.history,
            readSessionEpoch(earlySession),
          ).slice(-8);
        }
      } catch {
        // classification still works without history
      }
    }
    const hasPatientContext = Boolean(patientId || earlySessionPatientId);
    // Text match only. A patient must still be authorized before any row is read.
    const demographicRequest = detectDemographicQuestion(prompt);
    // Memory is keyed by the authenticated clinician only. No chat text, patient
    // identifiers, chart data, or encounter content is sent to Agent Platform.
    // Demographic answers are templated, so they do not need preference memory.
    const doctorPreferences = demographicRequest
      ? {}
      : await agentMemory.getDoctorPreferences(userId);
    const reviewedQuestion = !demographicRequest && hasPatientContext
      ? answerCache.cacheableQuestion(prompt, { intent: INTENTS.CLINICAL_QA }, [])
      : null;
    let classification = demographicRequest
      ? await classifyIntentForTurn(prompt, {
          hasPatientContext: true,
          history: historyForClassify,
          useGemini: false,
        })
      : reviewedQuestion && !reviewedQuestion.startsWith("exact:")
      ? createIntentResult({
          intent: INTENTS.CLINICAL_QA,
          source: "reviewed_question",
          reason: "reviewed standalone clinical question",
        })
      : await classifyIntentForTurn(prompt, {
          hasPatientContext,
          history: historyForClassify,
          // Tests/CI can disable with INTENT_USE_GEMINI=0
          useGemini: process.env.INTENT_USE_GEMINI !== "0",
        });

    // Defense: Sticky Note / IMC Consult create must stay on sticky workflow
    // even if Gemini/rules mislabeled the turn. Sticky wins over draft.
    try {
      const {
        detectSaveStickyNoteIntent,
        METHOD_NAME: SAVE_STICKY_METHOD,
        NOTE_TYPE_IMC,
      } = require("../services/actions/stickyNoteSaveAction");
      if (
        detectSaveStickyNoteIntent(prompt)?.matched ||
        isPendingStickyNoteEncounterPick(prompt, historyForClassify)
      ) {
        classification = createIntentResult({
          intent: INTENTS.WORKFLOW_ACTION,
          source: "rules",
          reason: detectSaveStickyNoteIntent(prompt)?.matched
            ? "create/save sticky note (IMC Consult via Sticky API)"
            : "pending sticky/IMC encounter pick",
          methodName: SAVE_STICKY_METHOD,
          methodPayload: {
            ...(classification.methodPayload || {}),
            noteType: NOTE_TYPE_IMC,
          },
          nextAction: "route_method",
          confidence: Math.max(Number(classification.confidence) || 0, 0.94),
        });
      }
    } catch {
      // keep original classification
    }

    try {
      const {
        detectSaveClinicalNoteDraftIntent,
        detectNoteType,
        METHOD_NAME: SAVE_NOTE_DRAFT_METHOD,
      } = require("../services/actions/clinicalNoteDraftAction");
      if (
        classification?.methodName !== "save_encounter_sticky_note" &&
        (detectSaveClinicalNoteDraftIntent(prompt) ||
          isPendingClinicalNoteDraftEncounterPick(prompt, historyForClassify))
      ) {
        const noteTypeSource = detectSaveClinicalNoteDraftIntent(prompt)
          ? prompt
          : (() => {
              const list = Array.isArray(historyForClassify)
                ? historyForClassify
                : [];
              for (let i = list.length - 1; i >= 0; i -= 1) {
                const turn = list[i];
                if (
                  turn?.role === "user" &&
                  detectSaveClinicalNoteDraftIntent(turn.content)
                ) {
                  return turn.content;
                }
              }
              return prompt;
            })();
        classification = createIntentResult({
          intent: INTENTS.WORKFLOW_ACTION,
          source: "rules",
          reason: detectSaveClinicalNoteDraftIntent(prompt)
            ? "create/save clinical note draft"
            : "pending clinical note draft encounter pick",
          methodName: SAVE_NOTE_DRAFT_METHOD,
          methodPayload: {
            ...(classification.methodPayload || {}),
            noteType: detectNoteType(noteTypeSource),
          },
          nextAction: "route_method",
          confidence: Math.max(Number(classification.confidence) || 0, 0.92),
        });
      }
    } catch {
      // keep original classification
    }

    // Remount "select this encounter" away from WORKFLOW_ACTION write refuse.
    // Context bind only — never ActionGateway / chart write.
    try {
      const {
        detectSelectEncounterIntent,
        isExplicitPracticeWideDosListPrompt,
      } = require("../services/actions/encounterTargetResolver");
      if (
        detectSelectEncounterIntent(prompt) &&
        !isExplicitPracticeWideDosListPrompt(prompt) &&
        !isCreateClinicalNoteDraftRequest(prompt, classification) &&
        !isPendingClinicalNoteDraftEncounterPick(prompt, historyForClassify)
      ) {
        classification = createIntentResult({
          intent: INTENTS.CLINICAL_QA,
          source: "rules",
          reason: "encounter context selection",
          nextAction: "retrieve_chart",
          confidence: 0.95,
          methodName: null,
          methodPayload: {},
        });
      }
    } catch {
      // keep original classification
    }

    req.intentClassification = classification;
    logInfo("intent.classified", {
      intent: classification.intent,
      confidence: classification.confidence,
      riskLevel: classification.riskLevel,
      actionRequested: classification.actionRequested,
      source: classification.source,
      hasPatientContext,
    });

    // =====================================================
    // EXISTING SESSION
    // =====================================================

    if (sessionId) {
      let session = await getOwnedSession(sessionId, userId);

      // ============================================
      // RESTORE EXPIRED REDIS SESSION (owner only)
      // ============================================

      if (!session) {
        logInfo("session.restore", { source: "db" });

        const dbChatSession = await getChatSessionByRedisId(sessionId, userId);

        if (!dbChatSession) {
          // Missing or owned by another user — do not fall through to create
          return sessionNotFound(res);
        }

        const oldMessages = await getOwnedChatMessages(dbChatSession.id, userId);
        if (!oldMessages) {
          return sessionNotFound(res);
        }

        // Preserve per-message epoch metadata — do not stamp with session epoch
        const rebuiltHistory = oldMessages.map(mapDbMessageToHistoryTurn);

        const restoredEpoch = readDurableEpoch(dbChatSession);
        const restoredContext = readSessionContext(dbChatSession);
        await createSession({
          sessionId,
          userId,
          patientId: dbChatSession.patient_id || null,
          history: rebuiltHistory,
          metadata: {
            dbSessionId: dbChatSession.id,
            practiceId,
            // Durable epoch from PostgreSQL survives Redis expiry
            contextEpoch: restoredEpoch,
            sessionContext: restoredContext,
          },
        });

        session = await getOwnedSession(sessionId, userId);
        if (!session) {
          return sessionNotFound(res);
        }
      }

      const dbSessionId = session?.metadata?.dbSessionId;
      const sessionPracticeId = session?.metadata?.practiceId;
      const clientEpoch = parseClientEpoch(req.body);

      // Confirm DB session still owned before writing messages
      if (!dbSessionId) {
        return sessionNotFound(res);
      }

      const ownedDbSession = await getChatSession(dbSessionId, userId);
      if (!ownedDbSession) {
        return sessionNotFound(res);
      }

      // Durable SoT for epoch/patient — reconcile Redis if they drifted.
      // patient_id may be null for general / practice sessions (Phase 0).
      const durableEpoch = readDurableEpoch(ownedDbSession);
      const durablePatientId = ownedDbSession.patient_id || null;
      const durableSessionContext = readSessionContext(ownedDbSession);

      const redisPatientKey =
        session.patientId == null ? null : String(session.patientId);
      const durablePatientKey =
        durablePatientId == null ? null : String(durablePatientId);

      if (
        readSessionEpoch(session) !== durableEpoch ||
        redisPatientKey !== durablePatientKey ||
        readSessionContext(session) !== durableSessionContext
      ) {
        session = await updateOwnedSession(sessionId, userId, {
          patientId: durablePatientId,
          metadata: {
            ...(session.metadata || {}),
            practiceId,
            contextEpoch: durableEpoch,
            sessionContext: durableSessionContext,
          },
        });
        if (!session) {
          return sessionNotFound(res);
        }
      }

      const sessionPatientId = durablePatientId;
      const sessionEpoch = durableEpoch;

      // Bind practice for the life of the session once set
      if (
        sessionPracticeId &&
        String(sessionPracticeId) !== String(practiceId)
      ) {
        return res.status(403).json({
          success: false,
          message: "Practice does not match the active chat session",
        });
      }

      // Named mark-seen / visit-status writes: worklist name beats sticky
      // patient/encounter from Rounding List selection or prior chat bind.
      const wantsNamedSeenWrite =
        classification?.methodName === "mark_encounter_seen_status" ||
        Boolean(detectSeenUnseenIntent(prompt));
      let namedWorklistTarget = null;
      if (wantsNamedSeenWrite && !detectBulkMarkSeenIntent(prompt)) {
        namedWorklistTarget = resolveNamedWorklistTarget({
          prompt,
          history: session?.history || historyForClassify || [],
          collectionRef: session?.metadata?.lastWorklistCollection || null,
          clinicalContext: {
            patientId: sessionPatientId || patientId || null,
            encounterId:
              bodyEncounterId ||
              session?.metadata?.encounterId ||
              null,
          },
        });
        logInfo("target.named_seen.pre_bind", {
          status: namedWorklistTarget.status,
          activePatientId: sessionPatientId || null,
          activeEncounterId:
            bodyEncounterId || session?.metadata?.encounterId || null,
          matchedEncounterId: namedWorklistTarget.encounterId || null,
          matchedPatientId: namedWorklistTarget.patientId || null,
          collectionId:
            session?.metadata?.lastWorklistCollection?.collectionId || null,
        });

        if (namedWorklistTarget.status === "worklist_ambiguous") {
          const ask = formatAmbiguousWorklistAsk(
            namedWorklistTarget.matches || [],
            namedWorklistTarget.extracted || {},
          );
          const savedUserAsk = await saveOwnedChatMessage({
            sessionId: dbSessionId,
            userId,
            role: "user",
            content: prompt,
            contextEpoch: sessionEpoch,
          });
          if (!savedUserAsk) return sessionNotFound(res);
          const savedAsk = await saveOwnedChatMessage({
            sessionId: dbSessionId,
            userId,
            role: "assistant",
            content: ask,
            contextEpoch: sessionEpoch,
          });
          if (!savedAsk) return sessionNotFound(res);
          return res.json({
            success: true,
            result: ask,
            sessionId,
            contextEpoch: sessionEpoch,
            sessionContext: durableSessionContext,
          });
        }

        if (
          namedWorklistTarget.status === "worklist_unique" &&
          namedWorklistTarget.encounterId
        ) {
          // Force the exact worklist encounter — ignore sticky Matthew Clark ids
          bodyEncounterId = namedWorklistTarget.encounterId;
          if (namedWorklistTarget.patientId) {
            patientId = namedWorklistTarget.patientId;
          }
        } else if (
          namedWorklistTarget.status === "not_in_worklist" ||
          namedWorklistTarget.status === "named_conflicts_sticky_context"
        ) {
          // Explicit name present but not in current page/collection —
          // clear sticky encounter so we do not mark the wrong patient.
          bodyEncounterId = null;
          try {
            const namedDb = await resolveNamedPatientFromPrompt(
              pool,
              prompt,
              practiceId,
            );
            if (namedDb.status === "unique" && namedDb.patient?.patient_id) {
              patientId = String(namedDb.patient.patient_id);
            } else if (namedDb.status === "ambiguous") {
              return res.json({
                success: true,
                message: "Multiple patients found",
                intent: classification.intent,
                riskLevel: classification.riskLevel,
                actionRequested: true,
                executed: false,
                options: mapPatientSearchOptions(namedDb.results),
                sessionId,
                contextEpoch: sessionEpoch,
              });
            } else if (namedDb.status === "not_found") {
              const miss =
                "I could not find that patient in the current worklist or your practice. Please retrieve the worklist again or select the encounter.";
              return res.json({
                success: true,
                result: miss,
                sessionId,
                contextEpoch: sessionEpoch,
                sessionContext: durableSessionContext,
              });
            }
          } catch (err) {
            logError("target.named_seen.db_fallback", err);
          }
        }
      }

      const transition = resolvePatientContextTransition({
        sessionPatientId,
        requestPatientId: patientId,
        sessionEpoch,
        clientEpoch,
      });

      if (transition.type === "stale") {
        return staleContextResponse(res, transition);
      }

      let activePatientId = sessionPatientId;
      let activeEpoch = sessionEpoch;
      let switched = false;
      let clinicalContext = practiceContext;
      let activeSessionContext = durableSessionContext;

      if (transition.type === "switch") {
        // Authorize BEFORE durable CAS so failed authz never advances epoch
        // Patient switch / bind clears prior encounter unless body supplies a new one
        const switchEncounterId = resolveRequestEncounterId({
          bodyEncounterId,
          bodyContextMode,
          sessionEncounterId: null,
          requestPatientId: transition.toPatientId,
        });
        clinicalContext = await authorizePatientInContext(
          pool,
          practiceContext,
          transition.toPatientId,
          {
            epoch: transition.nextEpoch,
            encounterId: switchEncounterId,
          },
        );

        activeSessionContext = deriveSessionContext({
          patientId: transition.toPatientId,
          encounterId: clinicalContext.encounterId,
        });

        const casRow = await compareAndAdvanceContextEpoch({
          sessionId: dbSessionId,
          userId,
          expectedEpoch: transition.previousEpoch,
          nextEpoch: transition.nextEpoch,
          patientId: transition.toPatientId,
          sessionContext: activeSessionContext,
          encounterId: clinicalContext.encounterId,
        });

        if (!casRow) {
          const latestDb = await getChatSession(dbSessionId, userId);
          return staleContextResponse(res, {
            status: 409,
            message: "Clinical context changed during patient switch",
            epoch: latestDb ? readDurableEpoch(latestDb) : transition.previousEpoch,
            patientId: latestDb?.patient_id || sessionPatientId,
          });
        }

        activePatientId = transition.toPatientId;
        activeEpoch = transition.nextEpoch;
        switched = true;
        logInfo("session.patient_switch", {
          from: transition.fromPatientId,
          to: activePatientId,
          epoch: activeEpoch,
          sessionContext: activeSessionContext,
        });
        logInfo("chat.context.resolved", {
          stage: "session_switch_or_first_bind",
          hasPatientId: true,
          hasEncounterId: Boolean(clinicalContext.encounterId),
          dateOfService: clinicalContext.dateOfService || null,
          intent: classification.intent,
          methodName: classification.methodName || null,
          epoch: activeEpoch,
        });
      } else if (activePatientId) {
        const sessionEncounterId = session?.metadata?.encounterId || null;
        let continueEncounterId = resolveRequestEncounterId({
          bodyEncounterId,
          bodyContextMode,
          sessionEncounterId,
          requestPatientId: bodyPatientId || null,
        });

        // Patient + DOS / DOS-only follow-up for note create → bind exact encounter
        // into ENCOUNTER session context (never latest fallback).
        if (
          !bodyEncounterId &&
          (classification?.methodName ===
            "save_encounter_clinical_note_draft" ||
            isPendingClinicalNoteDraftEncounterPick(
              prompt,
              historyForClassify.length
                ? historyForClassify
                : session?.history || [],
            ))
        ) {
          try {
            const {
              extractDates,
            } = require("../services/actions/encounterTargetResolver");
            const {
              listPatientEncounters,
            } = require("../services/encounterService");
            const {
              resolveEncounterTargetForWrite,
            } = require("../services/actions/clinicalNoteDraftAction");
            const {
              resolveNamedWorklistTarget: resolveWlDos,
            } = require("../services/actions/namedWorklistTargetResolver");

            const wlHit = resolveWlDos({
              prompt,
              history: session?.history || historyForClassify || [],
              collectionRef:
                session?.metadata?.lastWorklistCollection || null,
              clinicalContext: practiceContext,
            });
            if (
              wlHit.status === "worklist_unique" &&
              wlHit.encounterId &&
              (!wlHit.patientId ||
                String(wlHit.patientId) === String(activePatientId))
            ) {
              continueEncounterId = wlHit.encounterId;
            } else if (extractDates(prompt).length) {
              const tempCtx = await authorizePatientInContext(
                pool,
                practiceContext,
                activePatientId,
                { epoch: activeEpoch, encounterId: null },
              );
              const encounters = await listPatientEncounters(pool, tempCtx, {
                limit: 25,
              });
              const resolved = resolveEncounterTargetForWrite({
                prompt,
                history: session?.history || historyForClassify || [],
                clinicalContext: tempCtx,
                encounters,
              });
              if (resolved.encounterId) {
                continueEncounterId = resolved.encounterId;
              }
            }
          } catch {
            /* keep continueEncounterId */
          }
        }

        clinicalContext = await authorizePatientInContext(
          pool,
          practiceContext,
          activePatientId,
          {
            epoch: activeEpoch,
            encounterId: continueEncounterId,
          },
        );
        activeSessionContext = deriveSessionContext({
          patientId: activePatientId,
          encounterId: clinicalContext.encounterId,
        });

        // Persist ENCOUNTER bind when DOS/worklist resolved a visit this turn
        if (
          clinicalContext.encounterId &&
          String(clinicalContext.encounterId) !==
            String(sessionEncounterId || "")
        ) {
          try {
            await updateOwnedSession(sessionId, userId, {
              patientId: activePatientId,
              metadata: {
                ...(session.metadata || {}),
                practiceId,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
                encounterId: clinicalContext.encounterId,
              },
            });
            await updateChatSession(dbSessionId, {
              sessionContext: activeSessionContext,
              encounterId: clinicalContext.encounterId,
            });
          } catch {
            /* non-fatal — method payload still carries encounterId */
          }
        }

        logInfo("chat.context.resolved", {
          stage: "session_continue",
          hasPatientId: true,
          hasEncounterId: Boolean(clinicalContext.encounterId),
          dateOfService: clinicalContext.dateOfService || null,
          intent: classification.intent,
          methodName: classification.methodName || null,
          epoch: activeEpoch,
        });
      } else {
        // Patient-free continue — practice context only; never inherit chart tools
        clinicalContext = practiceContext;
        if (
          classification.intent === INTENTS.PRACTICE_WORKFLOW ||
          classification.intent === INTENTS.BULK_ACTION ||
          detectBulkMarkSeenIntent(prompt) ||
          detectBulkSidelistIntent(prompt) ||
          detectBulkAssignIntent(prompt) ||
          detectBulkMedicalCodesIntent(prompt) ||
          detectBulkClinicalSummaryExtractionIntent(prompt)
        ) {
          activeSessionContext = SESSION_CONTEXTS.PRACTICE;
        } else {
          activeSessionContext = SESSION_CONTEXTS.NONE;
        }

        // Explicit patient selection / lookup on a practice worklist session
        if (
          classification.intent === INTENTS.PATIENT_LOOKUP &&
          !activePatientId
        ) {
          const collectionRef =
            session?.metadata?.lastWorklistCollection || null;
          let lookupPatientId = null;
          let lookupEncounterId = bodyEncounterId || null;
          const namedWl = resolveNamedWorklistTarget({
            prompt,
            history: session?.history || historyForClassify || [],
            collectionRef,
            clinicalContext: practiceContext,
          });
          if (namedWl.status === "worklist_unique" && namedWl.patientId) {
            lookupPatientId = namedWl.patientId;
            if (namedWl.encounterId) lookupEncounterId = namedWl.encounterId;
          } else if (namedWl.status === "worklist_ambiguous") {
            const ask = formatAmbiguousWorklistAsk(
              namedWl.matches || [],
              namedWl.extracted || {},
            );
            const savedUserAsk = await saveOwnedChatMessage({
              sessionId: dbSessionId,
              userId,
              role: "user",
              content: prompt,
              contextEpoch: activeEpoch,
            });
            if (!savedUserAsk) return sessionNotFound(res);
            const savedAsk = await saveOwnedChatMessage({
              sessionId: dbSessionId,
              userId,
              role: "assistant",
              content: ask,
              contextEpoch: activeEpoch,
            });
            if (!savedAsk) return sessionNotFound(res);
            return res.json({
              success: true,
              result: ask,
              sessionId,
              contextEpoch: activeEpoch,
              sessionContext: activeSessionContext,
            });
          }

          if (!lookupPatientId) {
            let bindResult;
            try {
              bindResult = await bindNamedPatientForClinicalAction({
                pool,
                prompt,
                practiceId,
                practiceContext,
                dbSessionId,
                userId,
                activeEpoch,
                bodyEncounterId: lookupEncounterId,
              });
            } catch (err) {
              if (err instanceof AuthorizationError) {
                return sendAuthError(res, err);
              }
              throw err;
            }
            if (bindResult.stale) {
              const latestDb = await getChatSession(dbSessionId, userId);
              return staleContextResponse(res, {
                status: 409,
                message: "Clinical context changed during patient bind",
                epoch: latestDb ? readDurableEpoch(latestDb) : activeEpoch,
                patientId: latestDb?.patient_id || null,
              });
            }
            if (bindResult.bound) {
              clinicalContext = bindResult.clinicalContext;
              activePatientId = bindResult.activePatientId;
              activeEpoch = bindResult.activeEpoch;
              activeSessionContext = bindResult.activeSessionContext;
              switched = true;
            } else if (bindResult.named?.status === "ambiguous") {
              const multiMsg =
                "Multiple patients found. Please select the correct patient.";
              return res.json({
                success: true,
                message: "Multiple patients found",
                result: multiMsg,
                sessionId,
                options: mapPatientSearchOptions(bindResult.named.results),
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
              });
            } else if (bindResult.named?.status === "not_found") {
              return res.json({
                success: false,
                message: "No patient found",
                result:
                  "No patient found matching that name in your practice.",
                sessionId,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
              });
            } else {
              return res.json({
                success: true,
                result:
                  'Please include the patient name (e.g. "Select patient Matthew Clark") or MRN.',
                sessionId,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
              });
            }
          } else {
            const nextEpoch = incrementEpoch(activeEpoch);
            clinicalContext = await authorizePatientInContext(
              pool,
              practiceContext,
              lookupPatientId,
              {
                epoch: nextEpoch,
                encounterId: lookupEncounterId,
              },
            );
            activeSessionContext = deriveSessionContext({
              patientId: lookupPatientId,
              encounterId: clinicalContext.encounterId,
            });
            const casRow = await compareAndAdvanceContextEpoch({
              sessionId: dbSessionId,
              userId,
              expectedEpoch: activeEpoch,
              nextEpoch,
              patientId: lookupPatientId,
              sessionContext: activeSessionContext,
              encounterId: clinicalContext.encounterId,
            });
            if (!casRow) {
              const latestDb = await getChatSession(dbSessionId, userId);
              return staleContextResponse(res, {
                status: 409,
                message: "Clinical context changed during patient bind",
                epoch: latestDb ? readDurableEpoch(latestDb) : activeEpoch,
                patientId: latestDb?.patient_id || null,
              });
            }
            activePatientId = String(lookupPatientId);
            activeEpoch = nextEpoch;
            switched = true;
          }

          if (activePatientId && hasAuthorizedPatientScope(clinicalContext)) {
            const demo = await readAuthorizedPatientDemographics(
              pool,
              clinicalContext,
              { recheckOwnership: false },
            );
            const ready = formatSelectedPatientReadyMessage(demo);
            const savedUserSel = await saveOwnedChatMessage({
              sessionId: dbSessionId,
              userId,
              role: "user",
              content: prompt,
              contextEpoch: activeEpoch,
            });
            if (!savedUserSel) return sessionNotFound(res);
            const savedSel = await saveOwnedChatMessage({
              sessionId: dbSessionId,
              userId,
              role: "assistant",
              content: ready,
              contextEpoch: activeEpoch,
            });
            if (!savedSel) return sessionNotFound(res);
            await updateOwnedSession(sessionId, userId, {
              patientId: activePatientId,
              history: [
                ...(session.history || []),
                createHistoryTurn({
                  role: "user",
                  content: prompt,
                  contextEpoch: activeEpoch,
                }),
                createHistoryTurn({
                  role: "assistant",
                  content: ready,
                  contextEpoch: activeEpoch,
                }),
              ],
              metadata: {
                ...(session.metadata || {}),
                practiceId,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
                encounterId: clinicalContext.encounterId || null,
                dateOfService: clinicalContext.dateOfService || null,
              },
            });
            await updateChatSession(
              dbSessionId,
              {
                patientId: activePatientId,
                sessionContext: activeSessionContext,
                encounterId: clinicalContext.encounterId || null,
              },
              userId,
            );
            logInfo("session.patient_lookup_bind", {
              patientId: activePatientId,
              encounterId: clinicalContext.encounterId || null,
              hasMrn: Boolean(demo?.mrn),
            });
            return res.json({
              success: true,
              result: ready,
              sessionId,
              patient: projectDemographicPatient(demo),
              contextEpoch: activeEpoch,
              sessionContext: activeSessionContext,
              encounterId: clinicalContext.encounterId || null,
              dateOfService: clinicalContext.dateOfService || null,
            });
          }
        }

        // Patient-required intents without a bound patient → ask to select
        // BULK_ACTION / PRACTICE_WORKFLOW are practice-scoped — do not block.
        // Clinical writes that explicitly name a patient may bind after search.
        if (
          classification.intent !== INTENTS.PRACTICE_WORKFLOW &&
          classification.intent !== INTENTS.BULK_ACTION &&
          classification.intent !== INTENTS.PATIENT_LOOKUP &&
          !detectBulkMarkSeenIntent(prompt) &&
          !detectBulkSidelistIntent(prompt) &&
          !detectBulkAssignIntent(prompt) &&
          !detectBulkMedicalCodesIntent(prompt) &&
          !detectBulkClinicalSummaryExtractionIntent(prompt) &&
          (intentRequiresPatient(classification.intent) ||
            intentAllowsChartTools(classification.intent))
        ) {
          let namedBindAttempted = false;
          // Never auto-bind a patient from names inside pasted clinical note
          // content (e.g. "Patient Name: Ronald …" while creating an IMC note).
          // Explicit follow-ups like "patient Walter Lashar DOS 2026-12-03"
          // MUST still bind — those are encounter picks, not paste identity.
          let skipNamedBindForNoteDraft = false;
          try {
            const {
              detectSaveClinicalNoteDraftIntent,
            } = require("../services/actions/clinicalNoteDraftAction");
            const {
              detectSaveStickyNoteIntent,
            } = require("../services/actions/stickyNoteSaveAction");
            const pendingPick = isPendingClinicalNoteDraftEncounterPick(
              prompt,
              historyForClassify.length
                ? historyForClassify
                : session?.history || [],
            );
            const stickyPending = isPendingStickyNoteEncounterPick(
              prompt,
              historyForClassify.length
                ? historyForClassify
                : session?.history || [],
            );
            skipNamedBindForNoteDraft = Boolean(
              ((detectSaveClinicalNoteDraftIntent(prompt) ||
                detectSaveStickyNoteIntent(prompt)?.matched) &&
                !pendingPick &&
                !stickyPending),
            );
          } catch {
            skipNamedBindForNoteDraft = false;
          }

          if (
            (allowsNamedPatientClinicalBind(classification.intent) ||
              classification?.methodName ===
                "save_encounter_clinical_note_draft" ||
              classification?.methodName === "save_encounter_sticky_note") &&
            !skipNamedBindForNoteDraft
          ) {
            namedBindAttempted = true;
            let bindResult;
            try {
              bindResult = await bindNamedPatientForClinicalAction({
                pool,
                prompt,
                practiceId,
                practiceContext,
                dbSessionId,
                userId,
                activeEpoch,
                bodyEncounterId,
                collectionRef:
                  session?.metadata?.lastWorklistCollection || null,
                history: historyForClassify.length
                  ? historyForClassify
                  : session?.history || [],
              });
            } catch (err) {
              if (err instanceof AuthorizationError) {
                return sendAuthError(res, err);
              }
              throw err;
            }

            if (bindResult.worklistAmbiguous) {
              try {
                const {
                  formatAmbiguousWorklistAsk,
                } = require("../services/actions/namedWorklistTargetResolver");
                const ask = formatAmbiguousWorklistAsk(
                  bindResult.matches || [],
                  bindResult.named?.extracted || {},
                );
                return res.json({
                  success: true,
                  result: ask,
                  sessionId,
                  intent: classification.intent,
                  actionRequested: true,
                  executed: false,
                });
              } catch {
                /* fall through */
              }
            }
            if (bindResult.encounterAmbiguous) {
              return res.json({
                success: true,
                result:
                  `Multiple encounters match DOS ${bindResult.dos} for that patient. ` +
                  `Please provide the Encounter ID. I will not guess which visit to use.`,
                sessionId,
                intent: classification.intent,
                actionRequested: true,
                executed: false,
              });
            }
            if (bindResult.encounterNotFound) {
              return res.json({
                success: true,
                result:
                  `No encounter was found for that patient on DOS ${bindResult.dos}. ` +
                  `I will not create a note or select a different visit automatically.`,
                sessionId,
                intent: classification.intent,
                actionRequested: true,
                executed: false,
              });
            }

            if (bindResult.stale) {
              const latestDb = await getChatSession(dbSessionId, userId);
              return staleContextResponse(res, {
                status: 409,
                message: "Clinical context changed during patient bind",
                epoch: latestDb
                  ? readDurableEpoch(latestDb)
                  : activeEpoch,
                patientId: latestDb?.patient_id || null,
              });
            }

            if (bindResult.bound) {
              clinicalContext = bindResult.clinicalContext;
              activePatientId = bindResult.activePatientId;
              activeEpoch = bindResult.activeEpoch;
              activeSessionContext = bindResult.activeSessionContext;
              switched = true;
              logInfo("session.patient_bind_from_prompt", {
                to: activePatientId,
                epoch: activeEpoch,
                sessionContext: activeSessionContext,
              });
            } else if (bindResult.named?.status === "ambiguous") {
              const savedUserMulti = await saveOwnedChatMessage({
                sessionId: dbSessionId,
                userId,
                role: "user",
                content: prompt,
                contextEpoch: activeEpoch,
              });
              if (!savedUserMulti) return sessionNotFound(res);
              const multiMsg =
                "Multiple patients found. Please select the correct patient.";
              const savedAssistantMulti = await saveOwnedChatMessage({
                sessionId: dbSessionId,
                userId,
                role: "assistant",
                content: multiMsg,
                contextEpoch: activeEpoch,
              });
              if (!savedAssistantMulti) return sessionNotFound(res);
              const multiHistory = [
                ...(session.history || []),
                createHistoryTurn({
                  role: "user",
                  content: prompt,
                  contextEpoch: activeEpoch,
                }),
                createHistoryTurn({
                  role: "assistant",
                  content: multiMsg,
                  contextEpoch: activeEpoch,
                }),
              ];
              await updateOwnedSession(sessionId, userId, {
                patientId: null,
                history: multiHistory,
                metadata: {
                  ...(session.metadata || {}),
                  practiceId,
                  contextEpoch: activeEpoch,
                  sessionContext: activeSessionContext,
                  encounterId: null,
                },
              });
              return res.json({
                success: true,
                message: "Multiple patients found",
                result: multiMsg,
                sessionId,
                patient: null,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
                intent: classification.intent,
                options: mapPatientSearchOptions(bindResult.named.results),
              });
            } else if (bindResult.named?.status === "not_found") {
              const savedUserMissing = await saveOwnedChatMessage({
                sessionId: dbSessionId,
                userId,
                role: "user",
                content: prompt,
                contextEpoch: activeEpoch,
              });
              if (!savedUserMissing) return sessionNotFound(res);
              const missingMsg =
                "No patient found matching that name in your practice.";
              const savedAssistantMissing = await saveOwnedChatMessage({
                sessionId: dbSessionId,
                userId,
                role: "assistant",
                content: missingMsg,
                contextEpoch: activeEpoch,
              });
              if (!savedAssistantMissing) return sessionNotFound(res);
              const missingHistory = [
                ...(session.history || []),
                createHistoryTurn({
                  role: "user",
                  content: prompt,
                  contextEpoch: activeEpoch,
                }),
                createHistoryTurn({
                  role: "assistant",
                  content: missingMsg,
                  contextEpoch: activeEpoch,
                }),
              ];
              await updateOwnedSession(sessionId, userId, {
                patientId: null,
                history: missingHistory,
                metadata: {
                  ...(session.metadata || {}),
                  practiceId,
                  contextEpoch: activeEpoch,
                  sessionContext: activeSessionContext,
                  encounterId: null,
                },
              });
              return res.json({
                success: false,
                message: "No patient found",
                result: missingMsg,
                sessionId,
                patient: null,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
                intent: classification.intent,
              });
            }
            // no_query → fall through to ask-to-select (ordinary chart Q&A unchanged)
          }

          if (!activePatientId) {
            const savedUserNeedPatient = await saveOwnedChatMessage({
              sessionId: dbSessionId,
              userId,
              role: "user",
              content: prompt,
              contextEpoch: activeEpoch,
            });
            if (!savedUserNeedPatient) return sessionNotFound(res);

            let needPatientMsg = NO_PATIENT_MESSAGE;
            let needPatientOptions = null;
            if (isCreateClinicalNoteDraftRequest(prompt, classification)) {
              const assist = await buildCreateNoteNeedPatientAssist({
                pool,
                practiceId,
                prompt,
                history: historyForClassify.length
                  ? historyForClassify
                  : session.history || [],
              });
              needPatientMsg = assist.message;
              needPatientOptions = assist.options;
            } else if (
              namedBindAttempted &&
              allowsNamedPatientClinicalBind(classification.intent)
            ) {
              needPatientMsg =
                "Please select a patient first, or include the patient's name (e.g. Last, First) in your request.";
            }
            const savedAssistantNeed = await saveOwnedChatMessage({
              sessionId: dbSessionId,
              userId,
              role: "assistant",
              content: needPatientMsg,
              contextEpoch: activeEpoch,
            });
            if (!savedAssistantNeed) return sessionNotFound(res);

            const needHistory = [
              ...(session.history || []),
              createHistoryTurn({
                role: "user",
                content: prompt,
                contextEpoch: activeEpoch,
              }),
              createHistoryTurn({
                role: "assistant",
                content: needPatientMsg,
                contextEpoch: activeEpoch,
              }),
            ];
            await updateOwnedSession(sessionId, userId, {
              patientId: null,
              history: needHistory,
              metadata: {
                ...(session.metadata || {}),
                practiceId,
                contextEpoch: activeEpoch,
                sessionContext: activeSessionContext,
                encounterId: null,
              },
            });
            await updateChatSession(
              dbSessionId,
              { sessionContext: activeSessionContext },
              userId,
            );

            return res.json({
              success: true,
              result: needPatientMsg,
              sessionId,
              patient: null,
              contextEpoch: activeEpoch,
              sessionContext: activeSessionContext,
              intent: classification.intent,
              actionRequested: Boolean(
                isCreateClinicalNoteDraftRequest(prompt, classification),
              ),
              executed: false,
              ...(needPatientOptions ? { options: needPatientOptions } : {}),
            });
          }
        }
      }

      req.clinicalContext = clinicalContext;

      // Named identity follow-ups ("Give me MRN for Matthew Clark") may need a
      // bind when the session is still practice-scoped after a worklist.
      if (
        demographicRequest &&
        !hasAuthorizedPatientScope(clinicalContext)
      ) {
        try {
          const bindForDemo = await bindNamedPatientForClinicalAction({
            pool,
            prompt,
            practiceId,
            practiceContext,
            dbSessionId,
            userId,
            activeEpoch,
            bodyEncounterId,
          });
          if (bindForDemo.bound) {
            clinicalContext = bindForDemo.clinicalContext;
            activePatientId = bindForDemo.activePatientId;
            activeEpoch = bindForDemo.activeEpoch;
            activeSessionContext = bindForDemo.activeSessionContext;
            switched = true;
            req.clinicalContext = clinicalContext;
          }
        } catch (err) {
          if (err instanceof AuthorizationError) {
            return sendAuthError(res, err);
          }
          logError("demographics.named_bind", err);
        }
      }

      // Load chart only when patient is authorized — never for NONE/PRACTICE.
      // Demographic questions read one patients row and skip chart, cache, and indexing.
      let patientData = {
        patient: null,
        encounters: [],
        notes: [],
        compressedSummary: "",
        practiceId,
      };
      let demographicAnswer = null;
      if (
        demographicRequest &&
        hasAuthorizedPatientScope(clinicalContext)
      ) {
        demographicAnswer = await answerDemographicQuestion(
          pool,
          clinicalContext,
          demographicRequest,
        );
        patientData.patient = demographicAnswer.patient;
      } else if (hasAuthorizedPatientScope(clinicalContext)) {
        patientData = await loadAuthorizedPatientChart(pool, clinicalContext);
        try {
          await scheduleClinicalIndexes(pool, clinicalContext);
        } catch (error) {
          logError("rag.initial_index", error);
        }
      }

      const boundEncounterId = hasAuthorizedPatientScope(clinicalContext)
        ? clinicalContext.encounterId || null
        : null;
      const nextMetadata = {
        ...(session.metadata || {}),
        practiceId,
        contextEpoch: activeEpoch,
        sessionContext: activeSessionContext,
        // Always mirror authorized encounter (null clears sticky PATIENT mode)
        encounterId: boundEncounterId,
        dateOfService: boundEncounterId
          ? clinicalContext.dateOfService || null
          : null,
        encounterLocation: boundEncounterId
          ? clinicalContext.encounterLocation || null
          : null,
      };

      const sessionUpdate = await updateOwnedSession(sessionId, userId, {
        patientId: activePatientId,
        metadata: nextMetadata,
      });
      if (!sessionUpdate) {
        return sessionNotFound(res);
      }
      if (
        activeSessionContext !== durableSessionContext ||
        (activePatientId && !durablePatientId)
      ) {
        await updateChatSession(
          dbSessionId,
          {
            sessionContext: activeSessionContext,
            encounterId: clinicalContext.encounterId || null,
            ...(activePatientId ? { patientId: activePatientId } : {}),
          },
          userId,
        );
      } else if (hasAuthorizedPatientScope(clinicalContext)) {
        // Keep durable encounter bind in sync on continue / patient-only clear
        await updateChatSession(
          dbSessionId,
          {
            sessionContext: activeSessionContext,
            encounterId: clinicalContext.encounterId || null,
          },
          userId,
        );
      }

      // ============================================
      // DISPATCH
      // ============================================

      const savedUser = await saveOwnedChatMessage({
        sessionId: dbSessionId,
        userId,
        role: "user",
        content: prompt,
        contextEpoch: activeEpoch,
      });
      if (!savedUser) {
        return sessionNotFound(res);
      }

      // SC-21: only active-epoch turns reach Gemini / tools / handlers
      const promptHistory = buildActiveEpochPromptHistory(
        session.history || [],
        activeEpoch,
      );

      let cacheCandidate = null;
      let worklistCollection = null;
      let selectedEncounterId = null;
      let selectedPatientId = null;
      let selectedDos = null;
      let selectedMatch = null;
      let resolvedEncounterSeed = null;
      const result = demographicAnswer
        ? demographicAnswer.text
        : await dispatchWithClinicalAnswerCache({
        patientData,
        history: promptHistory,
        prompt,
        classification,
        clinicalContext,
        pool,
        expectedEpoch: activeEpoch,
        assertContextActive: (expected) =>
          assertEpochStillActive(sessionId, userId, expected, dbSessionId),
        authToken,
        doctorPreferences,
        practiceContext,
        collectionRef: session?.metadata?.lastWorklistCollection || null,
        lastResolvedEncounter:
          session?.metadata?.lastResolvedEncounter || null,
        onCacheCandidate: (candidate) => { cacheCandidate = candidate; },
        onSummaryEvidence: (evidence) => {
          if (evidence?.type === "practice_worklist_collection") {
            worklistCollection = evidence.collectionRef || null;
            const items = Array.isArray(evidence.collectionRef?.items)
              ? evidence.collectionRef.items
              : [];
            // Unique single-card resolution seeds lastResolved for a later
            // "select this encounter" — does NOT auto-bind ENCOUNTER context.
            if (items.length === 1 && items[0]?.encounterId) {
              resolvedEncounterSeed = {
                encounterId: String(items[0].encounterId),
                patientId: items[0].patientId
                  ? String(items[0].patientId)
                  : null,
                dateOfService: items[0].dateOfService || null,
                visitStatus: items[0].visitStatus || null,
                providerName: items[0].providerName || null,
                mrn: items[0].mrn || null,
              };
            }
          }
          if (
            (evidence?.type === "encounter_selection" ||
              evidence?.type === "encounter_dos_selection") &&
            evidence.encounterId
          ) {
            selectedEncounterId = String(evidence.encounterId);
            selectedPatientId = evidence.patientId
              ? String(evidence.patientId)
              : null;
            selectedDos = evidence.dos || null;
            selectedMatch = evidence.match || null;
          }
        },
      });

      // Persist ENCOUNTER context after conversational encounter selection
      if (selectedEncounterId) {
        const bindPatient =
          selectedPatientId || activePatientId || null;
        if (bindPatient) {
          try {
            clinicalContext = await authorizePatientInContext(
              pool,
              practiceContext,
              bindPatient,
              {
                epoch: activeEpoch,
                encounterId: selectedEncounterId,
              },
            );
            activePatientId = String(bindPatient);
            activeSessionContext = deriveSessionContext({
              patientId: activePatientId,
              encounterId: clinicalContext.encounterId,
            });
          } catch (err) {
            logError("chat.context.encounter_selection_bind", err);
          }
        }
      }

      // Drop stale async results if a concurrent switch advanced the epoch
      const epochGuard = await assertEpochStillActive(
        sessionId,
        userId,
        activeEpoch,
        dbSessionId,
      );
      if (!epochGuard.ok) {
        if (epochGuard.reason === "missing") {
          return sessionNotFound(res);
        }
        return staleContextResponse(res, {
          status: 409,
          message: "Clinical context changed during generation",
          epoch: epochGuard.epoch,
          patientId: epochGuard.patientId,
        });
      }

      const savedAssistant = await saveOwnedChatMessage({
        sessionId: dbSessionId,
        userId,
        role: "assistant",
        content: result,
        contextEpoch: activeEpoch,
      });
      if (!savedAssistant) {
        return sessionNotFound(res);
      }
      if (cacheCandidate) {
        await answerCache.writeClinicalAnswer(
          cacheCandidate.key, cacheCandidate.answer,
          cacheCandidate.summaryReferences, cacheCandidate.usedToolNames,
        );
      }

      const latestSession = epochGuard.session;
      const chatHistory = [
        ...(latestSession.history || session.history || []),
        createHistoryTurn({
          role: "user",
          content: prompt,
          contextEpoch: activeEpoch,
        }),
        createHistoryTurn({
          role: "assistant",
          content: result,
          contextEpoch: activeEpoch,
        }),
      ];

      const resolvedEncounterMeta =
        selectedEncounterId || resolvedEncounterSeed?.encounterId
          ? {
              lastResolvedEncounter: selectedEncounterId
                ? {
                    encounterId: selectedEncounterId,
                    patientId: selectedPatientId || activePatientId || null,
                    dateOfService:
                      selectedDos ||
                      clinicalContext.dateOfService ||
                      selectedMatch?.dateOfService ||
                      null,
                    visitStatus: selectedMatch?.visitStatus || null,
                    providerName: selectedMatch?.providerName || null,
                    mrn: selectedMatch?.mrn || null,
                  }
                : resolvedEncounterSeed,
            }
          : {};

      await updateOwnedSession(sessionId, userId, {
        patientId: activePatientId,
        history: chatHistory,
        metadata: {
          ...(latestSession.metadata || {}),
          practiceId,
          contextEpoch: activeEpoch,
          sessionContext: activeSessionContext,
          encounterId: clinicalContext.encounterId || null,
          dateOfService: clinicalContext.dateOfService || null,
          encounterLocation: clinicalContext.encounterLocation || null,
          ...(worklistCollection
            ? { lastWorklistCollection: worklistCollection }
            : {}),
          ...resolvedEncounterMeta,
        },
      });
      await updateChatSession(
        dbSessionId,
        {
          sessionContext: activeSessionContext,
          ...(clinicalContext.encounterId
            ? { encounterId: clinicalContext.encounterId }
            : {}),
          ...(activePatientId ? { patientId: activePatientId } : {}),
        },
        userId,
      );

      return res.json({
        success: true,
        result,
        sessionId,
        patient: patientData.patient || null,
        contextEpoch: activeEpoch,
        sessionContext: activeSessionContext,
        encounterId: clinicalContext.encounterId || null,
        dateOfService: clinicalContext.dateOfService || null,
        encounterLocation: clinicalContext.encounterLocation || null,
        ...(worklistCollection ? { collectionRef: worklistCollection } : {}),
      });
    }

    // ── FIRST MESSAGE ─────────────────────────────────────────────────────────

    const isPatientFreeKnowledgeIntent =
      classification.intent === INTENTS.GENERAL ||
      classification.intent === INTENTS.APP_KNOWLEDGE ||
      classification.intent === INTENTS.MEDICAL_KNOWLEDGE;

    // Durable general / knowledge session without a selected patient
    if (isPatientFreeKnowledgeIntent && !patientId) {
      const newSessionId = randomUUID();
      const newSessionEpoch = initialEpoch();
      const sessionContext = SESSION_CONTEXTS.NONE;
      const promptWithPrefs = `${prompt}${agentMemory.preferencesInstruction(doctorPreferences)}`;

      const dbChatSession = await createChatSession({
        patientId: null,
        title: prompt.slice(0, 60),
        createdBy: userId,
        redisSessionId: newSessionId,
        contextEpoch: newSessionEpoch,
        sessionContext,
      });

      if (!dbChatSession?.id) {
        return res.status(500).json({
          success: false,
          message: "Something went wrong",
        });
      }

      const result = await aiChatEngine.runChatEngine(
        buildGeneralAssistantPrompt({ prompt: promptWithPrefs, history: [] }),
      );

      await createSession({
        sessionId: newSessionId,
        userId,
        patientId: null,
        history: [
          createHistoryTurn({
            role: "user",
            content: prompt,
            contextEpoch: newSessionEpoch,
          }),
          createHistoryTurn({
            role: "assistant",
            content: result,
            contextEpoch: newSessionEpoch,
          }),
        ],
        metadata: {
          dbSessionId: dbChatSession.id,
          practiceId,
          contextEpoch: newSessionEpoch,
          sessionContext,
          encounterId: null,
        },
      });

      await saveOwnedChatMessage({
        sessionId: dbChatSession.id,
        userId,
        role: "user",
        content: prompt,
        contextEpoch: newSessionEpoch,
      });
      await saveOwnedChatMessage({
        sessionId: dbChatSession.id,
        userId,
        role: "assistant",
        content: result,
        contextEpoch: newSessionEpoch,
      });

      return res.json({
        success: true,
        result,
        sessionId: newSessionId,
        patient: null,
        contextEpoch: newSessionEpoch,
        sessionContext,
        intent: classification.intent,
        riskLevel: classification.riskLevel,
      });
    }

    // DOS selection without a patient is not a practice-wide worklist.
    try {
      const {
        detectSelectEncounterByDosIntent,
        isExplicitPracticeWideDosListPrompt,
      } = require("../services/actions/encounterTargetResolver");
      if (
        !patientId &&
        detectSelectEncounterByDosIntent(prompt) &&
        !isExplicitPracticeWideDosListPrompt(prompt)
      ) {
        return res.json({
          success: true,
          result:
            "Please select a patient first, then choose a date of service for that patient's encounter. " +
            "A DOS alone is not a practice-wide worklist request.",
          intent: INTENTS.CLARIFICATION,
          riskLevel: "R0",
          actionRequested: false,
          executed: false,
        });
      }
    } catch {
      /* continue */
    }

    // PRACTICE_WORKFLOW without patient — durable PRACTICE session + read-only worklist
    // Never dump a worklist when the clinician asked to generate an IMC/clinical note.
    if (
      classification.intent === INTENTS.PRACTICE_WORKFLOW &&
      !patientId &&
      isCreateClinicalNoteDraftRequest(prompt, classification)
    ) {
      const assist = await buildCreateNoteNeedPatientAssist({
        pool,
        practiceId,
        prompt,
        history: historyForClassify,
      });
      return res.json({
        success: true,
        result: assist.message,
        intent: INTENTS.WORKFLOW_ACTION,
        riskLevel: classification.riskLevel || "R1",
        actionRequested: true,
        executed: false,
        ...(assist.options ? { options: assist.options } : {}),
      });
    }
    if (classification.intent === INTENTS.PRACTICE_WORKFLOW && !patientId) {
      const newSessionId = randomUUID();
      const newSessionEpoch = initialEpoch();
      const sessionContext = SESSION_CONTEXTS.PRACTICE;

      const dbChatSession = await createChatSession({
        patientId: null,
        title: prompt.slice(0, 60),
        createdBy: userId,
        redisSessionId: newSessionId,
        contextEpoch: newSessionEpoch,
        sessionContext,
      });

      if (!dbChatSession?.id) {
        return res.status(500).json({
          success: false,
          message: "Something went wrong",
        });
      }

      let collectionRef = null;
      const worklist = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceContext,
        prompt,
        history: [],
      });
      collectionRef = worklist?.collectionRef || null;
      const result =
        worklist?.message || buildPracticeWorkflowResponse(classification);

      await createSession({
        sessionId: newSessionId,
        userId,
        patientId: null,
        history: [
          createHistoryTurn({
            role: "user",
            content: prompt,
            contextEpoch: newSessionEpoch,
          }),
          createHistoryTurn({
            role: "assistant",
            content: result,
            contextEpoch: newSessionEpoch,
          }),
        ],
        metadata: {
          dbSessionId: dbChatSession.id,
          practiceId,
          contextEpoch: newSessionEpoch,
          sessionContext,
          encounterId: null,
          lastWorklistCollection: collectionRef,
        },
      });

      await saveOwnedChatMessage({
        sessionId: dbChatSession.id,
        userId,
        role: "user",
        content: prompt,
        contextEpoch: newSessionEpoch,
      });
      await saveOwnedChatMessage({
        sessionId: dbChatSession.id,
        userId,
        role: "assistant",
        content: result,
        contextEpoch: newSessionEpoch,
      });

      return res.json({
        success: true,
        result,
        sessionId: newSessionId,
        patient: null,
        contextEpoch: newSessionEpoch,
        sessionContext,
        intent: classification.intent,
        riskLevel: classification.riskLevel,
        collectionRef,
        executed: false,
      });
    }

    // EXTERNAL_TOOL without patient — classify-only stub
    if (classification.intent === INTENTS.EXTERNAL_TOOL && !patientId) {
      const result = buildExternalToolResponse();
      return res.json({
        success: true,
        result,
        intent: classification.intent,
        riskLevel: classification.riskLevel,
        executed: false,
      });
    }

    // BULK_ACTION without patient — durable PRACTICE session + bulk preview/review
    // Note-generation must never fall into bulk assign/worklist review.
    if (
      isCreateClinicalNoteDraftRequest(prompt, classification) &&
      !patientId &&
      (classification.intent === INTENTS.BULK_ACTION ||
        detectBulkMarkSeenIntent(prompt) ||
        detectBulkSidelistIntent(prompt) ||
        detectBulkAssignIntent(prompt) ||
        detectBulkMedicalCodesIntent(prompt) ||
        detectBulkClinicalSummaryExtractionIntent(prompt))
    ) {
      const assist = await buildCreateNoteNeedPatientAssist({
        pool,
        practiceId,
        prompt,
        history: historyForClassify,
      });
      return res.json({
        success: true,
        result: assist.message,
        intent: INTENTS.WORKFLOW_ACTION,
        riskLevel: classification.riskLevel || "R1",
        actionRequested: true,
        executed: false,
        ...(assist.options ? { options: assist.options } : {}),
      });
    }
    if (
      (classification.intent === INTENTS.BULK_ACTION ||
        detectBulkMarkSeenIntent(prompt) ||
        detectBulkSidelistIntent(prompt) ||
        detectBulkAssignIntent(prompt) ||
        detectBulkMedicalCodesIntent(prompt) ||
        detectBulkClinicalSummaryExtractionIntent(prompt)) &&
      !patientId
    ) {
      const newSessionId = randomUUID();
      const newSessionEpoch = initialEpoch();
      const sessionContext = SESSION_CONTEXTS.PRACTICE;

      const dbChatSession = await createChatSession({
        patientId: null,
        title: prompt.slice(0, 60),
        createdBy: userId,
        redisSessionId: newSessionId,
        contextEpoch: newSessionEpoch,
        sessionContext,
      });

      if (!dbChatSession?.id) {
        return res.status(500).json({
          success: false,
          message: "Something went wrong",
        });
      }

      const bulkOpts = {
        pool,
        clinicalContext: practiceContext,
        prompt,
        history: [],
        contextEpoch: newSessionEpoch,
        authToken,
        collectionRef: null,
        sessionEpoch: newSessionEpoch,
      };
      const bulk = detectBulkSidelistIntent(prompt)
        ? await handleBulkSidelist(bulkOpts)
        : detectBulkAssignIntent(prompt)
          ? await handleBulkAssignProvider(bulkOpts)
          : detectBulkMedicalCodesIntent(prompt)
            ? await handleBulkMedicalCodes(bulkOpts)
            : detectBulkClinicalSummaryExtractionIntent(prompt)
              ? await handleBulkClinicalSummaryExtraction(bulkOpts)
              : await handleBulkMarkSeen(bulkOpts);
      const collectionRef = bulk?.collectionRef || null;
      const result = bulk?.message || buildBulkActionResponse();

      await createSession({
        sessionId: newSessionId,
        userId,
        patientId: null,
        history: [
          createHistoryTurn({
            role: "user",
            content: prompt,
            contextEpoch: newSessionEpoch,
          }),
          createHistoryTurn({
            role: "assistant",
            content: result,
            contextEpoch: newSessionEpoch,
          }),
        ],
        metadata: {
          dbSessionId: dbChatSession.id,
          practiceId,
          contextEpoch: newSessionEpoch,
          sessionContext,
          encounterId: null,
          lastWorklistCollection: collectionRef,
        },
      });

      await saveOwnedChatMessage({
        sessionId: dbChatSession.id,
        userId,
        role: "user",
        content: prompt,
        contextEpoch: newSessionEpoch,
      });
      await saveOwnedChatMessage({
        sessionId: dbChatSession.id,
        userId,
        role: "assistant",
        content: result,
        contextEpoch: newSessionEpoch,
      });

      return res.json({
        success: true,
        result,
        sessionId: newSessionId,
        patient: null,
        contextEpoch: newSessionEpoch,
        sessionContext,
        intent: INTENTS.BULK_ACTION,
        riskLevel: classification.riskLevel || "R1",
        collectionRef,
        executed: false,
        actionRequested: true,
      });
    }

    // Named-patient clinical writes (e.g. "sign today Wright, Samuel note") may
    // resolve a practice-authorized patient before refusing / asking to select.
    // Never bind from names inside pasted clinical note bodies; allow explicit
    // patient+DOS encounter picks after a note-create ask.
    let skipNamedBindForNoteDraftAsk = false;
    try {
      const {
        detectSaveClinicalNoteDraftIntent,
      } = require("../services/actions/clinicalNoteDraftAction");
      const {
        detectSaveStickyNoteIntent,
      } = require("../services/actions/stickyNoteSaveAction");
      const pendingPick = isPendingClinicalNoteDraftEncounterPick(
        prompt,
        historyForClassify,
      );
      const stickyPending = isPendingStickyNoteEncounterPick(
        prompt,
        historyForClassify,
      );
      skipNamedBindForNoteDraftAsk = Boolean(
        (detectSaveClinicalNoteDraftIntent(prompt) ||
          detectSaveStickyNoteIntent(prompt)?.matched) &&
          !pendingPick &&
          !stickyPending,
      );
    } catch {
      skipNamedBindForNoteDraftAsk = false;
    }
    let selectedPatientId = patientId;
    if (
      !selectedPatientId &&
      allowsNamedPatientClinicalBind(classification.intent) &&
      !skipNamedBindForNoteDraftAsk
    ) {
      const named = await resolveNamedPatientFromPrompt(
        pool,
        prompt,
        practiceId,
      );
      if (named.status === "unique") {
        selectedPatientId = named.patient.patient_id;
      } else if (named.status === "ambiguous") {
        return res.json({
          success: true,
          message: "Multiple patients found",
          intent: classification.intent,
          riskLevel: classification.riskLevel,
          actionRequested: true,
          executed: false,
          options: mapPatientSearchOptions(named.results),
        });
      } else if (named.status === "not_found") {
        return res.json({
          success: false,
          message: "No patient found",
          result:
            "No patient found matching that name in your practice.",
          intent: classification.intent,
          riskLevel: classification.riskLevel,
          actionRequested: true,
          executed: false,
        });
      }
      // no_query → fall through to existing refuse / ask-to-select
    }

    // WORKFLOW / CLINICAL_ACTION without patient session → refuse execution, no writes
    if (
      (classification.intent === INTENTS.WORKFLOW_ACTION ||
        classification.intent === INTENTS.CLINICAL_ACTION) &&
      !selectedPatientId
    ) {
      let workflowRefuse = buildWorkflowActionResponse(classification);
      let assistOptions = null;
      if (isCreateClinicalNoteDraftRequest(prompt, classification)) {
        const assist = await buildCreateNoteNeedPatientAssist({
          pool,
          practiceId,
          prompt,
          history: historyForClassify,
        });
        workflowRefuse = assist.message;
        assistOptions = assist.options;
      }
      logInfo("chat.refuse.no_patient", {
        intent: classification.intent,
        methodName: classification.methodName || null,
        stage: "new_session_workflow",
      });
      return res.json({
        success: true,
        result: workflowRefuse,
        intent: classification.intent,
        riskLevel: classification.riskLevel,
        actionRequested: true,
        executed: false,
        ...(assistOptions ? { options: assistOptions } : {}),
      });
    }

    // Patient-required clinical intents without a selected patient — ask to select
    // Ordinary chart Q&A stays on select-patient (no auto-bind from a name alone).
    if (
      !selectedPatientId &&
      (classification.intent === INTENTS.ENCOUNTER_LIST ||
        classification.intent === INTENTS.CLINICAL_QA ||
        classification.intent === INTENTS.CLINICAL_READ ||
        classification.intent === INTENTS.NOTE ||
        classification.intent === INTENTS.DISCHARGE ||
        classification.intent === INTENTS.WORKFLOW_ACTION ||
        intentRequiresPatient(classification.intent))
    ) {
      // PATIENT_LOOKUP still searches; other patient-required intents ask first
      if (
        classification.intent !== INTENTS.PATIENT_LOOKUP &&
        classification.retrievalScope !== "patient_search"
      ) {
        let askMsg = NO_PATIENT_MESSAGE;
        let askOptions = null;
        if (isCreateClinicalNoteDraftRequest(prompt, classification)) {
          const assist = await buildCreateNoteNeedPatientAssist({
            pool,
            practiceId,
            prompt,
            history: historyForClassify,
          });
          askMsg = assist.message;
          askOptions = assist.options;
        } else if (classification.intent === INTENTS.NOTE) {
          askMsg =
            "Please select a patient first before working with clinical notes.";
        }
        logInfo("chat.refuse.no_patient", {
          intent: classification.intent,
          methodName: classification.methodName || null,
          stage: "new_session_patient_required",
        });
        return res.json({
          success: true,
          result: askMsg,
          intent: classification.intent,
          riskLevel: classification.riskLevel,
          actionRequested: Boolean(
            isCreateClinicalNoteDraftRequest(prompt, classification),
          ),
          executed: false,
          ...(askOptions ? { options: askOptions } : {}),
        });
      }
    }

    // ============================================
    // PRACTICE-SCOPED SEARCH FLOW
    // ============================================
    // Used for PATIENT_LOOKUP and any patient-required intent without patientId.

    if (!selectedPatientId) {
      const shouldSearch =
        classification.intent === INTENTS.PATIENT_LOOKUP ||
        classification.requiresPatient ||
        classification.retrievalScope === "patient_search";

      if (!shouldSearch) {
        const result = await aiChatEngine.runChatEngine(
          buildGeneralAssistantPrompt({ prompt: `${prompt}${agentMemory.preferencesInstruction(doctorPreferences)}` }),
        );
        return res.json({
          success: true,
          result,
          intent: classification.intent,
          riskLevel: classification.riskLevel,
        });
      }

      const extracted = await extractPatientQuery(prompt);
      const results = await findPatients(pool, extracted, practiceId);

      if (!results.length) {
        return res.json({
          success: false,
          message: "No patient found",
          intent: classification.intent,
        });
      }

      if (results.length > 1) {
        return res.json({
          success: true,
          message: "Multiple patients found",
          intent: classification.intent,
          options: mapPatientSearchOptions(results),
        });
      }

      // Exactly one match — auto-select (no pick-list)
      selectedPatientId = results[0].patient_id;
    }

    // ── SESSION CREATION / REUSE ──────────────────────────────────────────────

    const newSessionId = randomUUID();

    // If clientDbSessionId is provided (resumed chat whose Redis expired and
    // was not found in DB by redis_session_id), reclaim only if owned.
    let dbChatSession;
    let historyForDispatch = [];
    let newSessionEpoch = initialEpoch();

    if (clientDbSessionId) {
      dbChatSession = await reclaimChatSession(
        clientDbSessionId,
        userId,
        newSessionId,
      );

      if (!dbChatSession) {
        return sessionNotFound(res);
      }

      // Keep patient binding from the owned DB session
      if (
        dbChatSession.patient_id &&
        String(dbChatSession.patient_id) !== String(selectedPatientId)
      ) {
        return res.status(403).json({
          success: false,
          message: "Patient does not match the active chat session",
        });
      }

      // Restore durable epoch from PostgreSQL (do not reset to 1)
      newSessionEpoch = readDurableEpoch(dbChatSession);

      const oldMessages = await getOwnedChatMessages(clientDbSessionId, userId);
      if (!oldMessages) {
        return sessionNotFound(res);
      }

      // Full durable history with per-message epochs (Redis mirror)
      historyForDispatch = oldMessages.map(mapDbMessageToHistoryTurn);

      logInfo("session.reclaim", { ok: true });
    } else {
      dbChatSession = await createChatSession({
        patientId: selectedPatientId,
        title: prompt.slice(0, 60),
        createdBy: userId,
        redisSessionId: newSessionId,
        contextEpoch: newSessionEpoch,
        sessionContext: deriveSessionContext({
          patientId: selectedPatientId,
          encounterId: resolveRequestEncounterId({
            bodyEncounterId,
            bodyContextMode,
            sessionEncounterId: null,
            requestPatientId: selectedPatientId,
          }),
        }),
        encounterId: resolveRequestEncounterId({
          bodyEncounterId,
          bodyContextMode,
          sessionEncounterId: null,
          requestPatientId: selectedPatientId,
        }),
      });
    }

    // Authorize after durable epoch is known (new session or reclaim)
    const firstBindEncounterId = resolveRequestEncounterId({
      bodyEncounterId,
      bodyContextMode,
      sessionEncounterId: null,
      requestPatientId: selectedPatientId,
    });
    const clinicalContext = await authorizePatientInContext(
      pool,
      practiceContext,
      selectedPatientId,
      {
        epoch: newSessionEpoch,
        encounterId: firstBindEncounterId,
      },
    );
    req.clinicalContext = clinicalContext;

    const patientBoundSessionContext = deriveSessionContext({
      patientId: selectedPatientId,
      encounterId: clinicalContext.encounterId,
    });

    let patientData = {
      patient: null,
      encounters: [],
      notes: [],
      compressedSummary: "",
      practiceId,
    };
    let demographicAnswer = null;
    if (
      demographicRequest &&
      hasPatientContext &&
      hasAuthorizedPatientScope(clinicalContext)
    ) {
      demographicAnswer = await answerDemographicQuestion(
        pool,
        clinicalContext,
        demographicRequest,
      );
      patientData.patient = demographicAnswer.patient;
    } else {
      patientData = await loadAuthorizedPatientChart(pool, clinicalContext);
      try { await scheduleClinicalIndexes(pool, clinicalContext); }
      catch (error) { logError("rag.initial_index", error); }
    }

    if (!dbChatSession?.id) {
      return res.status(500).json({
        success: false,
        message: "Something went wrong",
      });
    }

    const agentPlatformSessionName = demographicAnswer
      ? null
      : await agentMemory.createSession({
          userId,
          localSessionId: newSessionId,
        });

    await createSession({
      sessionId: newSessionId,
      userId,
      patientId: selectedPatientId,
      history: historyForDispatch,
      metadata: {
        dbSessionId: dbChatSession.id,
        practiceId,
        contextEpoch: newSessionEpoch,
        sessionContext: patientBoundSessionContext,
        encounterId: clinicalContext.encounterId || null,
        dateOfService: clinicalContext.dateOfService || null,
        encounterLocation: clinicalContext.encounterLocation || null,
        ...(agentPlatformSessionName ? { agentPlatformSessionName } : {}),
      },
    });

    // ── DISPATCH ──────────────────────────────────────────────────────────────

    const savedUserMsg = await saveOwnedChatMessage({
      sessionId: dbChatSession.id,
      userId,
      role: "user",
      content: prompt,
      contextEpoch: newSessionEpoch,
    });
    if (!savedUserMsg) {
      return sessionNotFound(res);
    }

    const promptHistory = buildActiveEpochPromptHistory(
      historyForDispatch,
      newSessionEpoch,
    );

    let cacheCandidate = null;
    const result = demographicAnswer
      ? demographicAnswer.text
      : await dispatchWithClinicalAnswerCache({
      patientData,
      history: promptHistory,
      prompt,
      classification,
      clinicalContext,
      pool,
      expectedEpoch: newSessionEpoch,
      assertContextActive: (expected) =>
        assertEpochStillActive(
          newSessionId,
          userId,
          expected,
          dbChatSession.id,
        ),
      authToken,
      doctorPreferences,
      onCacheCandidate: (candidate) => { cacheCandidate = candidate; },
    });

    const epochGuard = await assertEpochStillActive(
      newSessionId,
      userId,
      newSessionEpoch,
      dbChatSession.id,
    );
    if (!epochGuard.ok) {
      if (epochGuard.reason === "missing") {
        return sessionNotFound(res);
      }
      return staleContextResponse(res, {
        status: 409,
        message: "Clinical context changed during generation",
        epoch: epochGuard.epoch,
        patientId: epochGuard.patientId,
      });
    }

    const savedAssistantMsg = await saveOwnedChatMessage({
      sessionId: dbChatSession.id,
      userId,
      role: "assistant",
      content: result,
      contextEpoch: newSessionEpoch,
    });
    if (!savedAssistantMsg) {
      return sessionNotFound(res);
    }
    if (cacheCandidate) {
      await answerCache.writeClinicalAnswer(
        cacheCandidate.key, cacheCandidate.answer,
        cacheCandidate.summaryReferences, cacheCandidate.usedToolNames,
      );
    }

    await updateOwnedSession(newSessionId, userId, {
      history: [
        ...historyForDispatch,
        createHistoryTurn({
          role: "user",
          content: prompt,
          contextEpoch: newSessionEpoch,
        }),
        createHistoryTurn({
          role: "assistant",
          content: result,
          contextEpoch: newSessionEpoch,
        }),
      ],
      metadata: {
        ...(epochGuard.session?.metadata || {}),
        practiceId,
        contextEpoch: newSessionEpoch,
        sessionContext: patientBoundSessionContext,
        encounterId: clinicalContext.encounterId || null,
        dateOfService: clinicalContext.dateOfService || null,
        encounterLocation: clinicalContext.encounterLocation || null,
      },
    });

    return res.json({
      success: true,
      result,
      sessionId: newSessionId,
      patient: patientData.patient,
      contextEpoch: newSessionEpoch,
      sessionContext: patientBoundSessionContext,
      encounterId: clinicalContext.encounterId || null,
      dateOfService: clinicalContext.dateOfService || null,
      encounterLocation: clinicalContext.encounterLocation || null,
    });

  } catch (err) {
    if (err instanceof AuthorizationError) {
      return sendAuthError(res, err);
    }
    logError("chat.generateWithHistory", err);
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// PRACTICE-SCOPED PATIENT SEARCH (UI patient picker)
// =====================================================

function parsePatientSearchQuery(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return {};

  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trimmed)) {
    return { patientId: trimmed };
  }

  // MRN-like tokens: no spaces and contain a digit
  if (!/\s/.test(trimmed) && /\d/.test(trimmed) && /^[A-Za-z0-9_-]{2,}$/.test(trimmed)) {
    return { mrn: trimmed };
  }

  return { name: trimmed };
}

const searchPatientsForChat = async (req, res) => {
  try {
    const pool = await db.getPool();
    const practiceContext = await buildAuthorizedPracticeContext(pool, req);
    req.clinicalContext = practiceContext;

    const q =
      req.query?.q ||
      req.query?.query ||
      req.body?.q ||
      req.body?.query ||
      "";

    const parsed = parsePatientSearchQuery(q);
    if (!parsed.patientId && !parsed.mrn && !parsed.name) {
      return res.json({
        success: true,
        patients: [],
      });
    }

    const rows = await findPatients(pool, parsed, practiceContext.practiceId);

    const patients = (rows || []).map((p) => ({
      patientId: p.patient_id,
      name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
      mrn: p.mrn || "",
      dob: p.dob || "",
      gender: p.gender || "",
      patientType: p.patient_type || "",
    }));

    return res.json({
      success: true,
      patients,
    });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return sendAuthError(res, err);
    }
    logError("chat.searchPatientsForChat", err);
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// PATIENT SEARCH — chatbot patient selector
// =====================================================

const searchPatients = async (req, res) => {
  try {
    const pool = await db.getPool();
    const { q } = req.query;

    if (!q || q.trim().length < 2) {
      return res.json({ success: true, patients: [] });
    }

    const term = q.trim();
    const conditions = [];
    const params = [];

    const isoDate   = /^\d{4}-\d{2}-\d{2}$/.test(term);
    const slashDate = /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(term);
    const mrnOnly   = /^\d{5,}$/.test(term);

    if (isoDate || slashDate) {
      conditions.push(`DATE(p.dob) = DATE(?)`);
      params.push(term);
    } else if (mrnOnly) {
      conditions.push(`CAST(e.mrn AS TEXT) ILIKE ?`);
      params.push(`%${term}%`);
    } else {
      let parts = term.includes(",")
        ? term.split(",").map((p) => p.trim()).filter(Boolean)
        : term.split(/\s+/).filter(Boolean);

      if (parts.length >= 2) {
        const nc = parts.map(() =>
          `(LOWER(COALESCE(p.first_name,'')) ILIKE LOWER(?) OR LOWER(COALESCE(p.last_name,'')) ILIKE LOWER(?))`
        );
        conditions.push(`(${nc.join(" AND ")})`);
        parts.forEach((p) => { params.push(`%${p}%`); params.push(`%${p}%`); });
      } else {
        conditions.push(`(
          LOWER(COALESCE(p.first_name,'')) ILIKE LOWER(?)
          OR LOWER(COALESCE(p.last_name,'')) ILIKE LOWER(?)
          OR LOWER(COALESCE(p.first_name,'') || ' ' || COALESCE(p.last_name,'')) ILIKE LOWER(?)
          OR CAST(e.mrn AS TEXT) ILIKE ?
        )`);
        params.push(`%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
      }
    }

    const sql = `
      SELECT DISTINCT ON (p.id)
        p.id AS patient_id, e.mrn,
        p.first_name, p.last_name, p.dob, p.gender, p.patient_type
      FROM public.patients p
      LEFT JOIN public.encounters e ON e.patient_id = p.id
      WHERE ${conditions.join(" AND ")}
      ORDER BY p.id LIMIT 10
    `;

    const [rows] = await pool.execute(sql, params);

    return res.json({
      success: true,
      patients: rows.map((p) => ({
        patientId:   p.patient_id,
        mrn:         p.mrn || "",
        firstName:   p.first_name || "",
        lastName:    p.last_name  || "",
        name:        `${p.first_name || ""} ${p.last_name || ""}`.trim(),
        dob:         p.dob || "",
        gender:      p.gender || "",
        patientType: p.patient_type || "",
      })),
    });
  } catch (err) {
    console.log("PATIENT SEARCH ERROR:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// =====================================================
// SIMPLE AI
// =====================================================

const askAI = async (req, res) => {
  try {
    // Generic chatbot path: actor only — no practice/patient chart scope
    req.clinicalContext = buildActorContext(req);
    const doctorPreferences = await agentMemory.getDoctorPreferences(req.user.id);

    const result = await aiChatEngine.runChatEngine(
      buildGeneralAssistantPrompt({
        prompt: `${req.body.prompt}${agentMemory.preferencesInstruction(doctorPreferences)}`,
      }),
    );
    return res.json({
      success: true,
      result,
    });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return sendAuthError(res, err);
    }
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// GET ALL CHAT SESSIONS
// =====================================================

const getAllChatSessions = async (req, res) => {
  try {
    // Authenticated identity from JWT only — ignore query userId
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const sessions = await getChatSessions(userId);
    return res.json({ success: true, sessions });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// GET SINGLE CHAT SESSION
// =====================================================

const getSingleChatSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    // Authenticated identity from JWT only — ignore query userId
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const session = await getChatSession(sessionId, userId);

    if (!session) {
      return sessionNotFound(res);
    }

    const messages = await getOwnedChatMessages(sessionId, userId);
    if (!messages) {
      return sessionNotFound(res);
    }

    // Enrich patient badge fields (sessions table only stores patient_id)
    let patient = null;
    let encounterMeta = null;
    if (session.patient_id) {
      try {
        const pool = await db.getPool();
        const [rows] = await pool.execute(
          `
          SELECT DISTINCT ON (p.id)
            p.id AS patient_id,
            p.first_name,
            p.last_name,
            p.dob,
            p.gender,
            e.mrn
          FROM public.patients p
          LEFT JOIN public.encounters e
            ON e.patient_id = p.id AND COALESCE(e.is_delete, false) = false
          WHERE p.id = ?
          ORDER BY p.id, e.date_of_service DESC NULLS LAST
          LIMIT 1
          `,
          [session.patient_id],
        );
        const row = rows?.[0];
        if (row) {
          patient = {
            patientId: row.patient_id,
            name: `${row.first_name || ""} ${row.last_name || ""}`.trim(),
            mrn: row.mrn || "",
            dob: row.dob || "",
            gender: row.gender || "",
          };
        }

        // Exact selected encounter DOS/location when session stored encounter_id
        const eid = session.encounter_id || session.encounterId || null;
        if (eid) {
          const [encRows] = await pool.execute(
            `
            SELECT e.id,
                   e.date_of_service,
                   COALESCE(l.location_name, '') AS location_name
            FROM public.encounters e
            INNER JOIN public.locations l ON l.id = e.location_id
            WHERE e.id = ?
              AND e.patient_id = ?
              AND COALESCE(e.is_delete, false) = false
            LIMIT 1
            `,
            [eid, session.patient_id],
          );
          const enc = encRows?.[0];
          if (enc?.id) {
            encounterMeta = {
              encounterId: String(enc.id),
              dateOfService:
                enc.date_of_service == null || enc.date_of_service === ""
                  ? null
                  : String(enc.date_of_service).slice(0, 10),
              encounterLocation: enc.location_name || "",
            };
          }
        }
      } catch (enrichErr) {
        logError("getSingleChatSession.patient_enrich", enrichErr);
      }
    }

    return res.json({
      success: true,
      session: {
        ...session,
        // Backward-compatible flat fields used by the popup badge
        patient_name: patient?.name || null,
        patient_mrn: patient?.mrn || null,
        patient_dob: patient?.dob || null,
        date_of_service: encounterMeta?.dateOfService || null,
        dateOfService: encounterMeta?.dateOfService || null,
        encounter_location: encounterMeta?.encounterLocation || null,
        encounterLocation: encounterMeta?.encounterLocation || null,
      },
      patient,
      encounterId: encounterMeta?.encounterId || session.encounter_id || null,
      dateOfService: encounterMeta?.dateOfService || null,
      encounterLocation: encounterMeta?.encounterLocation || null,
      messages,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// DELETE CHAT
// =====================================================

const deleteChat = async (req, res) => {
  try {
    const { sessionId } = req.params;
    // Authenticated identity from JWT only — ignore query userId
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const deleted = await deleteChatSession(sessionId, userId);

    if (!deleted) {
      return sessionNotFound(res);
    }

    return res.json({
      success: true,
      message: "Chat deleted",
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// RENAME CHAT TITLE (owner-scoped)
// =====================================================

const renameChat = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const title = String(req.body?.title || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);

    if (!title) {
      return res.status(400).json({
        success: false,
        message: "Title is required",
      });
    }

    const updated = await updateChatSession(sessionId, { title }, userId);

    if (!updated) {
      return sessionNotFound(res);
    }

    return res.json({
      success: true,
      message: "Chat renamed",
      session: {
        id: updated.id,
        title: updated.title,
        updated_at: updated.updated_at,
      },
    });
  } catch (err) {
    logError("renameChat", err);
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

// =====================================================
// EXPORTS
// =====================================================

module.exports = {
  askAI,
  generateWithHistory,
  updateDoctorPreferences,
  searchPatientsForChat,
  searchPatients,
  getAllChatSessions,
  getSingleChatSession,
  deleteChat,
  renameChat,
  // Test / internal: risk-aware dispatch (patient-bound fail-closed)
  dispatchToHandler,
  dispatchWithClinicalAnswerCache,
  runClinicalQaDispatch,
  PATIENT_BOUND_CLARIFICATION,
  resolveAndBindEncounterSelection,
  formatEncounterSelectionConfirmation,
};
