// =====================================================
// PRACTICE WORKLIST HANDLER (Phase 1 — READ ONLY)
// =====================================================

require("../services/apiMethods/registerAll");

const {
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  detectPracticeWorklistIntent,
  isPatientScopedEncounterListPrompt,
  resolveWorklistFilters,
  getPracticeEncounterWorklist,
  getPracticeWorklistSummary,
  WORKLIST_KIND,
  DEFAULT_LIMIT,
  SEEN_FILTER,
  SIDELIST_FILTER,
  ASSIGNMENT_FILTER,
  NOTE_FILTER,
} = require("../services/practiceWorklistService");
const {
  routeByFastMatch,
  routePromptToApiMethod,
} = require("../services/apiMethods/methodRouter");
const {
  prepareMethodCall,
  executeMethod,
  getMethod,
} = require("../services/apiMethods/methodRegistry");
const { logInfo, logError } = require("../utils/safeLog");

const NO_PATIENT_FOR_SCOPED_LIST =
  "Please select a patient first to view their encounter list.";

function priorFilterFromCollection(priorCollectionRef) {
  if (!priorCollectionRef || typeof priorCollectionRef !== "object") return null;
  if (priorCollectionRef.kind !== "PRACTICE_WORKLIST") return null;
  return priorCollectionRef.filter || null;
}

/**
 * Bind trusted clinicalContext.patientId when the prompt / prior collection
 * requires patient scope. Never silently widen to practice-wide.
 *
 * @returns {{ ok: true, filters: object } | { ok: false, message: string }}
 */
function bindActivePatientScope(filters, clinicalContext, prompt, options = {}) {
  if (!filters || typeof filters !== "object") {
    return { ok: false, message: NO_PATIENT_FOR_SCOPED_LIST };
  }

  const forcePatientScope = Boolean(options.forcePatientScope);
  const scoped =
    forcePatientScope ||
    Boolean(filters.patientScopeRequired) ||
    Boolean(filters.patientId) ||
    isPatientScopedEncounterListPrompt(prompt);

  if (!scoped) {
    return { ok: true, filters };
  }

  const fromFilter = filters.patientId ? String(filters.patientId) : null;
  const fromContext = clinicalContext?.patientId
    ? String(clinicalContext.patientId)
    : null;

  // Fail closed when the trusted collection patient and active session diverge.
  if (fromFilter && fromContext && fromFilter !== fromContext) {
    return {
      ok: false,
      message:
        "Patient context changed. Please ask for this patient's encounter list again.",
    };
  }

  const patientId = fromFilter || fromContext || null;

  if (!patientId) {
    return { ok: false, message: NO_PATIENT_FOR_SCOPED_LIST };
  }

  return {
    ok: true,
    filters: {
      ...filters,
      patientId,
      patientScopeRequired: true,
      search: null,
    },
  };
}

function defaultPatientScopedFilters() {
  return {
    kind: WORKLIST_KIND.ENCOUNTERS,
    dos: null,
    dateFrom: null,
    dateTo: null,
    seen: SEEN_FILTER.ANY,
    sidelist: SIDELIST_FILTER.ANY,
    assignment: ASSIGNMENT_FILTER.ANY,
    noteFilter: NOTE_FILTER.ANY,
    mineOnly: false,
    otherPhysiciansOnly: false,
    physicianName: null,
    locationName: null,
    search: null,
    patientId: null,
    patientScopeRequired: true,
    limit: DEFAULT_LIMIT,
    offset: 0,
    countOnly: false,
  };
}

/**
 * When forcePatientScope falls back to defaults, still honor an explicit DOS
 * in the prompt (ISO / unambiguous DD-MM-YYYY). Never silently drop the date
 * and return the full patient encounter list.
 */
function applyExplicitDosFromPrompt(filters, prompt) {
  if (!filters || typeof filters !== "object") return filters;
  try {
    const {
      parseWorklistDateExpression,
    } = require("../services/practiceWorklistService");
    const parsed = parseWorklistDateExpression(prompt);
    if (parsed?.status === "resolved" && parsed.dos) {
      return {
        ...filters,
        dos: parsed.dos,
        dateFrom: null,
        dateTo: null,
        dateError: null,
      };
    }
    if (parsed?.status === "ambiguous" || parsed?.status === "invalid") {
      return {
        ...filters,
        dos: null,
        dateFrom: null,
        dateTo: null,
        dateError: parsed.message || "Please clarify the date.",
      };
    }
  } catch {
    /* keep filters */
  }
  return filters;
}

/**
 * Handle PRACTICE_WORKFLOW intents: read-only practice worklists.
 * Never performs clinical writes.
 *
 * @returns {Promise<{ message: string, collectionRef?: object|null }|null>}
 */
async function handlePracticeWorklist({
  pool,
  clinicalContext,
  prompt,
  history = [],
  preRouted = null,
  priorCollectionRef = null,
  forcePatientScope = false,
}) {
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    return {
      message:
        "Practice authorization is required for worklist requests. No patient chart was loaded.",
      collectionRef: null,
    };
  }

  if (!pool) {
    return {
      message:
        "Worklist retrieval is temporarily unavailable. No chart update was performed.",
      collectionRef: null,
    };
  }

  const previousFilter = priorFilterFromCollection(priorCollectionRef);
  const priorTotal =
    priorCollectionRef && Number.isFinite(Number(priorCollectionRef.total))
      ? Number(priorCollectionRef.total)
      : null;
  const resolvedTurn = resolveWorklistFilters(prompt, previousFilter, {
    priorTotal,
    withProvenance: true,
  });
  let resolvedFilters = resolvedTurn?.filters || null;
  let filterProvenance = resolvedTurn?.provenance || null;

  // Patient-scoped encounter list with no prior collection still needs filters.
  // Explicit DOS in the prompt must still apply — never undated full list.
  if (
    !resolvedFilters &&
    (forcePatientScope || isPatientScopedEncounterListPrompt(prompt))
  ) {
    resolvedFilters = applyExplicitDosFromPrompt(
      detectPracticeWorklistIntent(prompt) || defaultPatientScopedFilters(),
      prompt,
    );
    filterProvenance = null;
  }

  // Prefer deterministic resolved filters (including contextual follow-ups).
  if (resolvedFilters) {
    if (resolvedFilters.dateError) {
      return {
        message: `${resolvedFilters.dateError} No chart update was performed.`,
        collectionRef: priorCollectionRef || null,
      };
    }
    const scoped = bindActivePatientScope(
      resolvedFilters,
      clinicalContext,
      prompt,
      { forcePatientScope },
    );
    if (!scoped.ok) {
      return { message: scoped.message, collectionRef: null };
    }
    resolvedFilters = scoped.filters;
    try {
      const result =
        resolvedFilters.countOnly || resolvedFilters.kind === WORKLIST_KIND.SUMMARY
          ? await getPracticeWorklistSummary(pool, clinicalContext, resolvedFilters)
          : await getPracticeEncounterWorklist(
              pool,
              clinicalContext,
              resolvedFilters,
            );
      // Safe filter diagnostics only — no patient names / clinical notes / PHI.
      logInfo("practiceWorklist.resolved", {
        practiceId: clinicalContext?.practiceId || null,
        actorId: clinicalContext?.actorId || null,
        mineOnly: Boolean(resolvedFilters.mineOnly),
        dos: resolvedFilters.dos || null,
        seen: resolvedFilters.seen || null,
        sidelist: resolvedFilters.sidelist || null,
        assignment: resolvedFilters.assignment || null,
        patientScoped: Boolean(resolvedFilters.patientId),
        offset: resolvedFilters.offset || 0,
        followUp: Boolean(previousFilter),
        total: result?.total,
        filterProvenance: filterProvenance
          ? {
              mode: filterProvenance.mode,
              previous: filterProvenance.previous,
              detected: filterProvenance.detected,
              resolved: filterProvenance.resolved,
              sources: filterProvenance.sources,
            }
          : null,
      });
      return {
        message: result.message,
        collectionRef: result.collectionRef || null,
        result,
      };
    } catch (err) {
      logError("practiceWorklist.resolved", err);
      return {
        message:
          err?.message ||
          "Unable to retrieve the practice worklist. No chart update was performed.",
        collectionRef: null,
      };
    }
  }

  let routed =
    preRouted?.methodName
      ? { ...preRouted, payload: { ...(preRouted.payload || {}) } }
      : routeByFastMatch(prompt);

  if (!routed?.methodName) {
    routed = await routePromptToApiMethod(prompt, {
      useGemini: process.env.INTENT_USE_GEMINI !== "0",
      force: true,
    });
  }

  // Prefer practice worklist methods only
  const method = routed?.methodName ? getMethod(routed.methodName) : null;
  const isPracticeMethod =
    method &&
    method.requiresPractice &&
    method.requiresPatient === false &&
    !method.writeCapable;

  if (!isPracticeMethod) {
    const detectedRaw =
      detectPracticeWorklistIntent(prompt) ||
      (forcePatientScope || isPatientScopedEncounterListPrompt(prompt)
        ? defaultPatientScopedFilters()
        : null);
    const detected = detectedRaw
      ? applyExplicitDosFromPrompt(detectedRaw, prompt)
      : null;
    if (!detected) {
      return {
        message:
          "I classified this as a practice worklist request, but could not determine the filters. " +
          "Try: show today's encounters, show unseen encounters, show unsigned notes, " +
          "show unassigned encounters, or show sidelisted encounters. " +
          "No chart update was performed.",
        collectionRef: null,
      };
    }

    try {
      const directFilters = applyExplicitDosFromPrompt(
        resolveWorklistFilters(prompt, previousFilter, { priorTotal }) ||
          detected,
        prompt,
      );
      const scoped = bindActivePatientScope(
        directFilters,
        clinicalContext,
        prompt,
        { forcePatientScope },
      );
      if (!scoped.ok) {
        return { message: scoped.message, collectionRef: null };
      }
      const result = await getPracticeEncounterWorklist(
        pool,
        clinicalContext,
        scoped.filters,
      );
      return {
        message: result.message,
        collectionRef: result.collectionRef || null,
        result,
      };
    } catch (err) {
      logError("practiceWorklist.direct", err);
      return {
        message:
          err?.message ||
          "Unable to retrieve the practice worklist. No chart update was performed.",
        collectionRef: null,
      };
    }
  }

  if (typeof method.fastMatch === "function") {
    try {
      const hit = method.fastMatch(prompt);
      if (hit?.payload) {
        routed.payload = { ...hit.payload, ...routed.payload };
      }
    } catch {
      // ignore
    }
  }

  // Merge prior trusted filters into LLM/method payload so follow-ups cannot drop scope.
  if (previousFilter) {
    const merged = resolveWorklistFilters(prompt, previousFilter);
    if (merged) {
      routed.payload = { ...routed.payload, ...merged };
    }
  }

  {
    const scoped = bindActivePatientScope(
      routed.payload || {},
      clinicalContext,
      prompt,
      { forcePatientScope },
    );
    if (!scoped.ok) {
      return { message: scoped.message, collectionRef: null };
    }
    routed.payload = scoped.filters;
  }

  const prepared = await prepareMethodCall(routed.methodName, {
    clinicalContext,
    payload: {
      ...(routed.payload || {}),
      hintPrompt: prompt,
    },
    history,
    pool,
  });

  if (!prepared.ok && prepared.needsInput) {
    return { message: prepared.message, collectionRef: null };
  }
  if (!prepared.ok) {
    return {
      message: prepared.error || "Unable to prepare that worklist request.",
      collectionRef: null,
    };
  }

  // Final guard: never allow model physicianName "me" to become a LIKE search,
  // and never drop authenticated mineOnly from a prior collection.
  let payload = { ...prepared.payload };
  if (previousFilter?.mineOnly && !payload.mineOnly) {
    const switchingAway =
      payload.assignment === "unassigned" ||
      (payload.physicianName &&
        !/^(me|myself|i)$/i.test(String(payload.physicianName)));
    if (!switchingAway) {
      payload.mineOnly = true;
      payload.physicianName = null;
      payload.providerId = null;
    }
  }
  if (/^(me|myself|i)$/i.test(String(payload.physicianName || ""))) {
    payload.mineOnly = true;
    payload.physicianName = null;
    payload.providerId = null;
  }

  try {
    const executed = await executeMethod(routed.methodName, {
      clinicalContext,
      payload,
      pool,
    });
    const result = executed?.result || executed;
    logInfo("practiceWorklist.execute", {
      method: routed.methodName,
      total: result?.total,
      kind: result?.kind || WORKLIST_KIND.ENCOUNTERS,
    });
    return {
      message:
        result?.message ||
        "Worklist retrieved. No chart update was performed.",
      collectionRef: result?.collectionRef || null,
      result,
    };
  } catch (err) {
    logError("practiceWorklist.execute", err);
    return {
      message:
        err?.message ||
        "Unable to retrieve the practice worklist. No chart update was performed.",
      collectionRef: null,
    };
  }
}

module.exports = {
  handlePracticeWorklist,
  bindActivePatientScope,
  NO_PATIENT_FOR_SCOPED_LIST,
};
