// =====================================================
// WORKFLOW ACTION HANDLER (preview / confirm / commit)
// =====================================================
// LLM (or method.fastMatch) picks a registered API method.
// Missing payload keys → ask user; writes → preview → confirm.

require("../services/apiMethods/registerAll");

const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
} = require("../services/actions/actionGateway");
const {
  isActionConfirmation,
  isActionCancellation,
} = require("../services/actions/encounterTargetResolver");
const {
  prepareMethodCall,
  previewMethod,
  executeMethod,
  getMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  routePromptToApiMethod,
} = require("../services/apiMethods/methodRouter");
const {
  hasAuthorizedPatientScope,
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const { AuthorizationError } = require("../services/authorizationService");
const { logInfo, logError } = require("../utils/safeLog");

async function handlePendingActionReply({
  pool,
  clinicalContext,
  prompt,
  authToken = null,
}) {
  const patientBound = hasAuthorizedPatientScope(clinicalContext);
  const practiceBound = hasAuthorizedPracticeScope(clinicalContext);
  // Patient-bound actions need patient scope; practice bulk uses practice scope only
  if (!patientBound && !practiceBound) {
    return null;
  }

  const pending = await getLatestPreviewForActor(pool, clinicalContext);
  if (!pending) return null;

  // Practice-only context may only confirm practice-scoped bulk actions
  // (mark-seen, sidelist, physician assign). Patient-bound actions require patient scope.
  const practiceBulkTypes = new Set([
    ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
    ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
    ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
  ]);
  if (!patientBound && !practiceBulkTypes.has(pending.actionType)) {
    return null;
  }

  if (isActionCancellation(prompt)) {
    await rejectAction(pool, clinicalContext, pending.id, "cancelled_by_user");
    return "Cancelled. No chart change was made.";
  }

  if (isActionConfirmation(prompt)) {
    const result = await approveAndCommitAction(pool, clinicalContext, {
      actionId: pending.id,
      authToken,
    });
    let message = result.message || "Action committed.";
    const refresh = result.outcome?.refresh || result.refresh || null;
    if (refresh && typeof refresh === "object") {
      message += `\n<<CHATBOT_REFRESH:${JSON.stringify(refresh)}>>`;
    }
    return message;
  }

  return null;
}

/**
 * Generic: route prompt → registered method → prepare → preview → propose.
 */
async function handleRegisteredMethodRequest({
  pool,
  clinicalContext,
  prompt,
  history = [],
  contextEpoch = null,
  forceRoute = false,
  preRouted = null,
  authToken = null,
  collectionRef = null,
}) {
  const patientBound = hasAuthorizedPatientScope(clinicalContext);
  const practiceBound = hasAuthorizedPracticeScope(clinicalContext);
  if (!patientBound && !practiceBound) {
    return null;
  }

  let routed =
    preRouted?.methodName
      ? {
          ...preRouted,
          payload: { ...(preRouted.payload || {}) },
        }
      : await routePromptToApiMethod(prompt, {
          useGemini: process.env.INTENT_USE_GEMINI !== "0",
          force: forceRoute,
        });
  if (!routed?.methodName) return null;

  const method = getMethod(routed.methodName);
  if (!method) return null;

  // Practice-only methods (bulk mark-seen) must not require a patient
  if (method.requiresPatient && !patientBound) {
    return null;
  }
  if (method.requiresPractice && !practiceBound) {
    return null;
  }
  // Patient-bound methods should not run from practice-only context
  if (!patientBound && method.requiresPatient !== false) {
    return null;
  }

  // If LLM picked the method with an empty/sparse payload, fill obvious
  // slots from method.fastMatch (e.g. "seen it" → seen: true).
  if (typeof method.fastMatch === "function") {
    try {
      const hit = method.fastMatch(prompt);
      if (hit && hit.matched !== false && hit.payload) {
        routed.payload = { ...hit.payload, ...routed.payload };
      }
    } catch {
      // ignore enrichment errors
    }
  }

  const prepared = await prepareMethodCall(routed.methodName, {
    clinicalContext,
    payload: {
      ...(routed.payload || {}),
      hintPrompt: prompt,
      ...(collectionRef ? { collectionRef } : {}),
    },
    history,
    pool,
    collectionRef,
  });

  if (!prepared.ok && prepared.needsInput) {
    return prepared.message;
  }
  if (!prepared.ok) {
    return prepared.error || "Unable to prepare that API method request.";
  }

  // Named worklist patient matched multiple encounters — ask, do not guess
  if (
    routed.methodName === "mark_encounter_seen_status" &&
    !prepared.payload?.encounterId &&
    (prepared.payload?.resolveReason === "named_worklist_ambiguous" ||
      prepared.payload?.resolveReason === "named_conflicts_sticky_context" ||
      prepared.payload?.resolveReason === "named_patient_not_in_worklist")
  ) {
    try {
      const {
        formatAmbiguousWorklistAsk,
      } = require("../services/actions/namedWorklistTargetResolver");
      if (
        prepared.payload.resolveReason === "named_worklist_ambiguous" &&
        Array.isArray(prepared.payload.resolveMatches) &&
        prepared.payload.resolveMatches.length
      ) {
        return formatAmbiguousWorklistAsk(
          prepared.payload.resolveMatches,
          prepared.payload.resolveExtracted || {},
        );
      }
    } catch {
      /* fall through */
    }
    return (
      "I need the exact encounter for that patient. " +
      "Please pick it from the worklist (Encounter ID) or say which date of service to use. " +
      "I will not use a previously selected patient/encounter when you named someone else."
    );
  }

  // Read/derive methods (e.g. sticky summarize): run immediately — no confirm.
  if (!method.requiresConfirm && !method.writeCapable) {
    const executed = await executeMethod(routed.methodName, {
      clinicalContext,
      payload: prepared.payload,
      pool,
      authToken,
    });
    const result = executed?.result || executed;
    logInfo("action.method.execute_readonly", {
      method: routed.methodName,
      source: routed.source,
      ok: result?.ok !== false,
    });
    return (
      result?.message ||
      "Done. No chart write was performed."
    );
  }

  const previewed = await previewMethod(routed.methodName, {
    clinicalContext,
    payload: prepared.payload,
    pool,
    authToken,
    history,
  });

  if (!previewed.ok && previewed.needsInput) {
    return previewed.message;
  }
  if (!previewed.ok) {
    return previewed.error || "Unable to preview that change.";
  }

  const preview = previewed.preview;
  if (preview?.noop) {
    // Structured identity-mismatch card for the Tia UI (no chart write).
    if (preview.identityMismatch && preview.identityMismatchCard) {
      try {
        const {
          encodeIdentityMismatchMarker,
        } = require("../services/actions/clinicalNoteDraftAction");
        const marker = encodeIdentityMismatchMarker(
          preview.identityMismatchCard,
        );
        if (marker) {
          return `${marker}\n${preview.previewText || preview.identityMismatchCard.message || ""}`.trim();
        }
      } catch {
        // fall through to plain text
      }
    }
    return preview.previewText;
  }

  // Prefer typed action for known seen method (compat with older tests/UI)
  let actionType = ACTION_TYPES.API_METHOD;
  let proposePayload = {
    methodName: routed.methodName,
    ...prepared.payload,
  };

  if (routed.methodName === "mark_encounter_seen_status") {
    actionType = prepared.payload.seen
      ? ACTION_TYPES.MARK_ENCOUNTER_SEEN
      : ACTION_TYPES.MARK_ENCOUNTER_UNSEEN;
    proposePayload = {
      encounterId: prepared.payload.encounterId,
      seen: prepared.payload.seen,
    };
  } else if (
    routed.methodName === "bulk_mark_encounters_seen" ||
    routed.methodName === "bulk_update_encounter_sidelist" ||
    routed.methodName === "bulk_review_encounter_sidelist"
  ) {
    // Practice bulk methods use dedicated handlers (trusted collection).
    // Do not propose from LLM-routed IDs here.
    return null;
  }

  const proposed = await proposeAction(pool, clinicalContext, {
    actionType,
    payload: proposePayload,
    contextEpoch,
    authToken,
    // Reuse the preview already built (avoids re-generating note drafts)
    previewOverride: {
      ...preview,
      encounterId:
        preview.encounterId || prepared.payload.encounterId || null,
      payload: {
        methodName: routed.methodName,
        ...prepared.payload,
        ...(preview.payload || {}),
      },
      previewText: preview.previewText,
      noop: Boolean(preview.noop),
    },
  });

  logInfo("action.method.preview", {
    actionType,
    method: routed.methodName,
    source: routed.source,
    noop: proposed.noop,
  });

  return proposed.previewText;
}

/**
 * Entry for workflow actions that this gateway supports.
 */
async function handleSupportedWorkflowAction({
  pool,
  clinicalContext,
  prompt,
  history = [],
  contextEpoch = null,
  forceRoute = false,
  authToken = null,
  preRouted = null,
  collectionRef = null,
}) {
  try {
    const pendingReply = await handlePendingActionReply({
      pool,
      clinicalContext,
      prompt,
      authToken,
    });
    if (pendingReply) return pendingReply;

    const methodReply = await handleRegisteredMethodRequest({
      pool,
      clinicalContext,
      prompt,
      history,
      contextEpoch,
      forceRoute,
      preRouted,
      authToken,
      collectionRef,
    });
    if (methodReply) return methodReply;

    return null;
  } catch (err) {
    logError("action.handler", err);
    if (err instanceof AuthorizationError) {
      return err.message || "Access denied.";
    }
    const detail = String(err?.message || "").trim();
    return (
      "I could not complete that clinical action request. No partial write was applied." +
      (detail ? ` (${detail})` : "")
    );
  }
}

module.exports = {
  handleSupportedWorkflowAction,
  handlePendingActionReply,
  handleRegisteredMethodRequest,
};
