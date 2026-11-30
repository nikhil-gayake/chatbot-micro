// =====================================================
// BULK SIDELIST HANDLER (Phase 2.2 — PRACTICE worklist)
// =====================================================

require("../services/apiMethods/registerAll");

const {
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  detectBulkSidelistWriteIntent,
  detectBulkSidelistReviewIntent,
  resolveBulkSidelistTargets,
  reviewBulkSidelist,
  previewBulkSidelist,
  METHOD_NAME,
} = require("../services/actions/bulkSidelistAction");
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

const PRACTICE_BULK_TYPES = new Set([
  ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
  ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
  ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
]);

/**
 * Practice-scoped bulk Sidelist add/remove/review.
 * Never trusts Gemini-supplied encounter IDs.
 */
async function handleBulkSidelist({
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
        "Practice authorization is required for bulk Sidelist. No chart update was performed.",
      collectionRef: null,
      proposed: false,
    };
  }

  try {
    if (isActionConfirmation(prompt) || isActionCancellation(prompt)) {
      const pending = await getLatestPreviewForActor(pool, clinicalContext);
      if (
        pending &&
        pending.actionType === ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST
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

    const reviewIntent = detectBulkSidelistReviewIntent(prompt);
    if (reviewIntent) {
      const reviewed = await reviewBulkSidelist(pool, clinicalContext, {
        prompt,
        intent: reviewIntent,
      });
      return {
        message:
          reviewed.message ||
          "No sidelisted encounters found. No chart update was performed.",
        collectionRef: reviewed.collectionRef || null,
        proposed: false,
        review: true,
      };
    }

    const detected = detectBulkSidelistWriteIntent(prompt);
    if (!detected) return null;

    const resolved = await resolveBulkSidelistTargets({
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

    if (!resolved.ok) {
      return {
        message:
          resolved.message ||
          "Unable to resolve encounters for bulk Sidelist. No chart update was performed.",
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    if (resolved.empty || !resolved.encounterIds?.length) {
      return {
        message:
          resolved.message ||
          [
            "No matching encounters for this bulk Sidelist request.",
            "Retrieve a worklist first, then ask again.",
            "No chart update was performed.",
          ].join("\n"),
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

    const preview = await previewBulkSidelist(pool, clinicalContext, {
      encounterIds: resolved.encounterIds,
      is_sidelist: resolved.is_sidelist,
      sidelist_reason: resolved.sidelist_reason,
      collectionId: resolved.collection?.collectionId || null,
      authToken,
    });

    if (preview.noop) {
      return {
        message: `${refreshNote}${preview.previewText}`,
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    const proposed = await proposeAction(pool, clinicalContext, {
      actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
      payload: {
        ...(preview.payload || {}),
        collectionId: resolved.collection?.collectionId || null,
        encounterIds: preview.payload?.encounterIds || resolved.encounterIds,
        is_sidelist: resolved.is_sidelist,
        sidelist_reason: preview.payload?.sidelist_reason,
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
        },
      },
    });

    logInfo("bulkSidelist.preview", {
      selected: resolved.encounterIds.length,
      eligible: preview.eligible?.length,
      is_sidelist: resolved.is_sidelist,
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
    logError("bulkSidelist.handler", err);
    if (err instanceof AuthorizationError) {
      return {
        message: err.message || "Access denied.",
        collectionRef: collectionRef || null,
        proposed: false,
      };
    }
    return {
      message:
        "I could not prepare bulk Sidelist. No chart update was performed." +
        (err?.message ? ` (${err.message})` : ""),
      collectionRef: collectionRef || null,
      proposed: false,
    };
  }
}

module.exports = {
  handleBulkSidelist,
  PRACTICE_BULK_TYPES,
};
