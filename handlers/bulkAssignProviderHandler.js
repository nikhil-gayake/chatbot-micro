// =====================================================
// BULK PHYSICIAN ASSIGNMENT HANDLER (Phase 2.3)
// =====================================================

require("../services/apiMethods/registerAll");

const {
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  detectBulkAssignProviderIntent,
  detectBulkAssignReviewIntent,
  resolveBulkAssignTargets,
  reviewBulkAssignable,
  previewBulkAssignProvider,
  METHOD_NAME,
} = require("../services/actions/bulkAssignProviderAction");
const {
  proposeAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
} = require("../services/actions/actionGateway");
const {
  isActionConfirmation,
  isActionCancellation,
} = require("../services/actions/encounterTargetResolver");
const { handlePendingActionReply } = require("./actionHandler");
const { AuthorizationError } = require("../services/authorizationService");
const { logInfo, logError } = require("../utils/safeLog");

async function handleBulkAssignProvider({
  pool,
  clinicalContext,
  prompt,
  history = [],
  contextEpoch = null,
  authToken = null,
  collectionRef = null,
  sessionEpoch = null,
} = {}) {
  if (!pool || !clinicalContext) return null;
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    return {
      message:
        "Practice authorization is required for bulk physician assignment. No chart update was performed.",
      collectionRef: null,
      proposed: false,
    };
  }

  try {
    if (isActionConfirmation(prompt) || isActionCancellation(prompt)) {
      const pending = await getLatestPreviewForActor(pool, clinicalContext);
      if (
        pending &&
        pending.actionType === ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER
      ) {
        const reply = await handlePendingActionReply({
          pool,
          clinicalContext,
          prompt,
          authToken,
        });
        if (reply) {
          return {
            message: reply,
            collectionRef: collectionRef || null,
            proposed: false,
            committed: isActionConfirmation(prompt),
          };
        }
      }
    }

    const reviewIntent = detectBulkAssignReviewIntent(prompt);
    if (reviewIntent) {
      const reviewed = await reviewBulkAssignable(pool, clinicalContext, {
        prompt,
        intent: reviewIntent,
      });
      return {
        message:
          reviewed.message ||
          "No matching encounters found. No chart update was performed.",
        collectionRef: reviewed.collectionRef || null,
        proposed: false,
        review: true,
      };
    }

    const detected = detectBulkAssignProviderIntent(prompt);
    if (!detected) return null;

    const resolved = await resolveBulkAssignTargets({
      pool,
      clinicalContext,
      prompt,
      collectionRef,
      sessionEpoch: sessionEpoch != null ? sessionEpoch : contextEpoch,
      intent: detected,
    });

    if (!resolved.ok && resolved.reason === "batch_limit") {
      return {
        message: resolved.message,
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    if (!resolved.ok && resolved.reason === "date_error") {
      return {
        message: resolved.message,
        collectionRef: collectionRef || null,
        proposed: false,
      };
    }

    if (!resolved.ok && resolved.reason === "missing_collection") {
      return {
        message: resolved.message,
        collectionRef: collectionRef || null,
        proposed: false,
      };
    }

    if (!resolved.ok) {
      return {
        message:
          resolved.message ||
          "Unable to resolve encounters for bulk assignment. No chart update was performed.",
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    if (resolved.empty || !resolved.encounterIds?.length) {
      const emptyHint = detected.sourceMine || detected.worklistHint?.mineOnly
        ? 'No encounters currently assigned to you matched that request. Try adding a date (for example "today" or "yesterday"), or retrieve your encounters first.'
        : "Try: show all unassigned encounters, then assign a physician.";
      return {
        message:
          resolved.message ||
          [
            "No matching encounters to assign.",
            emptyHint,
            "No chart update was performed.",
          ].join("\n"),
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    const assignToSelf = Boolean(
      detected.assignToSelf || resolved.assignToSelf,
    );
    if (assignToSelf && !clinicalContext.actorId) {
      return {
        message:
          "I could not resolve the logged-in physician for self-assignment. No chart update was performed.",
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    const refreshNote = resolved.needsRefresh
      ? [
          "Previous worklist collection was missing or expired.",
          "Retrieved a fresh authorized worklist — exact records follow in the preview.",
          "",
        ].join("\n")
      : "";

    const totalReported = Number(resolved.totalMatching) || 0;
    const selectedCount = resolved.encounterIds.length;
    const scopeParts = [];
    if (resolved.fromPriorList) {
      scopeParts.push(
        `Using the last retrieved worklist in this conversation (${selectedCount} encounter ID(s) in scope).`,
      );
      if (totalReported > selectedCount) {
        scopeParts.push(
          `That list reported ${totalReported} total encounter(s), but only ${selectedCount} ID(s) are stored from the current page/result set. This confirmation will not assign the missing ${totalReported - selectedCount}.`,
        );
      }
    }
    const scopeNote = scopeParts.length ? scopeParts.join(" ") : null;

    const preview = await previewBulkAssignProvider(pool, clinicalContext, {
      encounterIds: resolved.encounterIds,
      physicianName: assignToSelf
        ? null
        : detected.physicianName || resolved.physicianName,
      // Authenticated actor only — never invent or accept "me" as a name match
      userId: assignToSelf ? String(clinicalContext.actorId) : null,
      collectionId: resolved.collection?.collectionId || null,
      authToken,
      scopeNote,
    });

    if (preview.noop || preview.needsClarification) {
      return {
        message: `${refreshNote}${preview.previewText}`,
        collectionRef: resolved.collection || null,
        proposed: false,
        needsClarification: Boolean(preview.needsClarification),
      };
    }

    const proposed = await proposeAction(pool, clinicalContext, {
      actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
      payload: {
        ...(preview.payload || {}),
        collectionId: resolved.collection?.collectionId || null,
        collectionFingerprint:
          preview.payload?.snapshotFingerprint || null,
        encounterIds: preview.payload?.encounterIds || resolved.encounterIds,
        userId: preview.payload?.userId,
        physicianName: preview.payload?.physicianName,
        assignType: "doctor",
      },
      contextEpoch,
      authToken,
      previewOverride: {
        ...preview,
        payload: {
          ...(preview.payload || {}),
          methodName: METHOD_NAME,
          collectionId: resolved.collection?.collectionId || null,
          encounterIds: preview.payload?.encounterIds || [],
          userId: preview.payload?.userId,
          assignType: "doctor",
        },
      },
    });

    logInfo("bulkAssignProvider.preview", {
      selected: resolved.encounterIds.length,
      eligible: preview.eligible?.length,
      providerId: preview.payload?.userId || null,
      source: resolved.source,
      actionId: proposed.action?.id || null,
    });

    return {
      message: `${refreshNote}${proposed.previewText || preview.previewText}`,
      collectionRef: resolved.collection || null,
      proposed: !proposed.noop,
      actionId: proposed.action?.id || null,
    };
  } catch (err) {
    logError("bulkAssignProvider.handler", err);
    if (err instanceof AuthorizationError) {
      return {
        message: err.message || "Access denied.",
        collectionRef: collectionRef || null,
        proposed: false,
      };
    }
    return {
      message:
        "I could not prepare bulk physician assignment. No chart update was performed." +
        (err?.message ? ` (${err.message})` : ""),
      collectionRef: collectionRef || null,
      proposed: false,
    };
  }
}

module.exports = {
  handleBulkAssignProvider,
};
