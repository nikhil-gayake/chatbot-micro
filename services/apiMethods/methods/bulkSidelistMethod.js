// =====================================================
// Bulk add/remove encounter Sidelist (Phase 2.2)
// =====================================================

const { registerMethod, getMethod } = require("../methodRegistry");
const {
  METHOD_NAME,
  REVIEW_METHOD_NAME,
  detectBulkSidelistWriteIntent,
  detectBulkSidelistReviewIntent,
  previewBulkSidelist,
  commitBulkSidelist,
  reviewBulkSidelist,
} = require("../../actions/bulkSidelistAction");

function ensureBulkSidelistMethods() {
  if (!getMethod(METHOD_NAME)) {
    registerMethod({
      name: METHOD_NAME,
      title: "Bulk add / remove encounters from Sidelist",
      description:
        "Mark multiple authorized practice worklist encounters as added to or removed from the Sidelist. " +
        "Examples: add all today's pending encounters to Sidelist; add all unseen encounters to Sidelist; " +
        "remove all completed encounters from Sidelist; add the first five selected encounters to Sidelist. " +
        "Does NOT mark seen, assign providers, sign notes, delete, or change coding. " +
        "Backend: sequential PATCH /patients/encounters/:encounterId/sidelist.",
      backend: {
        method: "PATCH",
        path: "/patients/encounters/:encounterId/sidelist",
        body: { is_sidelist: "boolean", sidelist_reason: "string?" },
      },
      riskLevel: "R1",
      writeCapable: true,
      requiresConfirm: true,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectBulkSidelistWriteIntent(prompt);
        if (!hit) return null;
        return {
          matched: true,
          payload: {
            is_sidelist: Boolean(hit.is_sidelist),
            sidelist_reason: hit.sidelist_reason || null,
            allMatching: Boolean(hit.allMatching),
            limit: hit.limit || null,
          },
          confidence: 0.93,
        };
      },

      payloadSchema: {
        required: ["is_sidelist"],
        properties: {
          is_sidelist: {
            type: "boolean",
            ask: "Add to Sidelist (true) or remove (false)?",
          },
          sidelist_reason: { type: "string" },
          allMatching: { type: "boolean" },
          limit: { type: "number" },
          collectionId: { type: "string" },
        },
      },

      async resolvePayload({ payload }) {
        const next = { ...payload };
        delete next.encounterIds;
        delete next.encounterId;
        delete next.ids;
        delete next.hintPrompt;
        return next;
      },

      async preview({ args, clinicalContext, pool, authToken }) {
        const trustedIds = Array.isArray(args._trustedEncounterIds)
          ? args._trustedEncounterIds
          : [];
        return previewBulkSidelist(pool, clinicalContext, {
          encounterIds: trustedIds,
          is_sidelist: args.is_sidelist,
          sidelist_reason: args.sidelist_reason,
          collectionId: args.collectionId || null,
          authToken,
        });
      },

      async execute({ args, clinicalContext, pool, authToken }) {
        const trustedIds = Array.isArray(args._trustedEncounterIds)
          ? args._trustedEncounterIds
          : Array.isArray(args.encounterIds)
            ? args.encounterIds
            : [];
        return commitBulkSidelist(pool, clinicalContext, {
          encounterIds: trustedIds,
          is_sidelist: args.is_sidelist,
          sidelist_reason: args.sidelist_reason,
          expectedFingerprint: args.snapshotFingerprint || null,
          authToken,
        });
      },
    });
  }

  if (!getMethod(REVIEW_METHOD_NAME)) {
    registerMethod({
      name: REVIEW_METHOD_NAME,
      title: "Review practice Sidelist encounters",
      description:
        "Show or count encounters currently on the practice Sidelist. " +
        "Examples: show all encounters currently in Sidelist; how many encounters are sidelisted today? " +
        "Read-only — does not add or remove.",
      riskLevel: "R0",
      writeCapable: false,
      requiresConfirm: false,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectBulkSidelistReviewIntent(prompt);
        if (!hit) return null;
        return {
          matched: true,
          payload: { countOnly: Boolean(hit.countOnly) },
          confidence: 0.9,
        };
      },

      payloadSchema: {
        required: [],
        properties: {
          countOnly: { type: "boolean" },
        },
      },

      async execute({ args, clinicalContext, pool }) {
        return reviewBulkSidelist(pool, clinicalContext, {
          prompt: args.hintPrompt || "",
          intent: detectBulkSidelistReviewIntent(args.hintPrompt || "") || {
            action: "bulk_sidelist_review",
            countOnly: Boolean(args.countOnly),
            worklistHint: { sidelist: "only", countOnly: Boolean(args.countOnly) },
          },
        });
      },
    });
  }

  return [METHOD_NAME, REVIEW_METHOD_NAME];
}

module.exports = {
  METHOD_NAME,
  REVIEW_METHOD_NAME,
  ensureBulkSidelistMethods,
};
