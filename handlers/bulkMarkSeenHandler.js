// =====================================================
// BULK MARK SEEN HANDLER (Phase 2.1 — PRACTICE worklist)
// =====================================================

require("../services/apiMethods/registerAll");

const {
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  detectBulkMarkSeenIntent,
  resolveBulkSeenTargets,
  previewBulkMarkSeen,
  METHOD_NAME,
} = require("../services/actions/bulkMarkSeenAction");
const {
  proposeAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
} = require("../services/actions/actionGateway");
const {
  isActionConfirmation,
  isActionCancellation,
} = require("../services/actions/encounterTargetResolver");
const {
  handlePendingActionReply,
} = require("./actionHandler");
const { AuthorizationError } = require("../services/authorizationService");
const { logInfo, logError } = require("../utils/safeLog");

/**
 * Practice-scoped bulk mark-seen: resolve trusted collection → preview → confirm.
 * Never trusts Gemini-supplied encounter IDs.
 *
 * @returns {Promise<{ message: string, collectionRef?: object|null, proposed?: boolean }|null>}
 */
async function handleBulkMarkSeen({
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
        "Practice authorization is required for bulk mark-seen. No chart update was performed.",
      collectionRef: null,
      proposed: false,
    };
  }

  try {
    // Confirm / cancel for a pending practice bulk preview
    if (isActionConfirmation(prompt) || isActionCancellation(prompt)) {
      const pending = await getLatestPreviewForActor(pool, clinicalContext);
      if (
        pending &&
        pending.actionType === ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN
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
      // Fall through if no matching pending bulk action
    }

    const detected = detectBulkMarkSeenIntent(prompt);
    if (!detected) {
      return null;
    }

    const resolved = await resolveBulkSeenTargets({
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
          "Unable to resolve encounters for bulk mark-seen. No chart update was performed.",
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    if (resolved.empty || !resolved.encounterIds?.length) {
      const wantSeen = detected.seen !== false;
      return {
        message:
          resolved.message ||
          [
            `No matching encounters to mark as ${wantSeen ? "seen" : "unseen"}.`,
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

    const preview = await previewBulkMarkSeen(pool, clinicalContext, {
      encounterIds: resolved.encounterIds,
      collectionId: resolved.collection?.collectionId || null,
      collectionFingerprint: resolved.collection?.collectionId
        ? null
        : null,
      authToken,
      seen: detected.seen !== false,
    });

    // Attach trusted collection id into preview payload via propose
    if (preview.noop) {
      return {
        message: `${refreshNote}${preview.previewText}`,
        collectionRef: resolved.collection || null,
        proposed: false,
      };
    }

    const proposed = await proposeAction(pool, clinicalContext, {
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      payload: {
        ...(preview.payload || {}),
        seen: detected.seen !== false,
        collectionId: resolved.collection?.collectionId || null,
        collectionFingerprint:
          preview.payload?.snapshotFingerprint || null,
        encounterIds: preview.payload?.encounterIds || resolved.encounterIds,
      },
      contextEpoch,
      authToken,
      previewOverride: {
        ...preview,
        payload: {
          ...(preview.payload || {}),
          methodName: METHOD_NAME,
          seen: detected.seen !== false,
          collectionId: resolved.collection?.collectionId || null,
          encounterIds: preview.payload?.encounterIds || [],
        },
      },
    });

    logInfo("bulkMarkSeen.preview", {
      selected: resolved.encounterIds.length,
      eligible: preview.eligible?.length,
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
    logError("bulkMarkSeen.handler", err);
    if (err instanceof AuthorizationError) {
      return {
        message: err.message || "Access denied.",
        collectionRef: collectionRef || null,
        proposed: false,
      };
    }
    return {
      message:
        "I could not prepare bulk mark-seen. No chart update was performed." +
        (err?.message ? ` (${err.message})` : ""),
      collectionRef: collectionRef || null,
      proposed: false,
    };
  }
}

module.exports = {
  handleBulkMarkSeen,
};
