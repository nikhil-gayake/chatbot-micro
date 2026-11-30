// =====================================================
// Bulk assign physician to encounters (Phase 2.3)
// =====================================================

const { registerMethod, getMethod } = require("../methodRegistry");
const {
  METHOD_NAME,
  REVIEW_METHOD_NAME,
  detectBulkAssignProviderIntent,
  detectBulkAssignReviewIntent,
  previewBulkAssignProvider,
  commitBulkAssignProvider,
  reviewBulkAssignable,
} = require("../../actions/bulkAssignProviderAction");

function ensureBulkAssignProviderMethods() {
  if (!getMethod(METHOD_NAME)) {
    registerMethod({
      name: METHOD_NAME,
      title: "Bulk assign physician to encounters",
      description:
        "Assign one authorized physician to multiple practice worklist encounters in one confirmed operation. " +
        "Examples: assign Dr. Smith to all today's unassigned encounters; " +
        "assign Dr. Smith to the first five eligible encounters; " +
        "assign Dr. Smith to all selected encounters. " +
        "Does NOT assign residents, unassign, force duplicates, mark seen, or sidelist. " +
        "Backend: sequential PATCH /patients/encounters/:encounterId/assign-provider. " +
        "Providers resolved via POST /provider/get-providersbyspeciality — never Gemini UUIDs.",
      backend: {
        method: "PATCH",
        path: "/patients/encounters/:encounterId/assign-provider",
        body: {
          userId: "uuid",
          assignType: "string",
          discard: "boolean?",
          duplicate_assign: "boolean?",
        },
      },
      riskLevel: "R1",
      writeCapable: true,
      requiresConfirm: true,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectBulkAssignProviderIntent(prompt);
        if (!hit) return null;
        return {
          matched: true,
          payload: {
            physicianName: hit.physicianName || null,
            allMatching: Boolean(hit.allMatching),
            limit: hit.limit || null,
            assignType: "doctor",
          },
          confidence: 0.93,
        };
      },

      payloadSchema: {
        required: [],
        properties: {
          physicianName: {
            type: "string",
            ask: "Which physician should I assign? Reply with the doctor name.",
          },
          userId: { type: "uuid" },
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
        next.assignType = "doctor";
        return next;
      },

      async preview({ args, clinicalContext, pool, authToken }) {
        const trustedIds = Array.isArray(args._trustedEncounterIds)
          ? args._trustedEncounterIds
          : [];
        return previewBulkAssignProvider(pool, clinicalContext, {
          encounterIds: trustedIds,
          physicianName: args.physicianName || null,
          userId: args.userId || null,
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
        return commitBulkAssignProvider(pool, clinicalContext, {
          encounterIds: trustedIds,
          userId: args.userId || null,
          expectedFingerprint: args.snapshotFingerprint || null,
          authToken,
        });
      },
    });
  }

  if (!getMethod(REVIEW_METHOD_NAME)) {
    registerMethod({
      name: REVIEW_METHOD_NAME,
      title: "Show unassigned / assignable encounters",
      description:
        "List or count practice worklist encounters that are unassigned (eligible for physician assignment). " +
        "Examples: show all unassigned encounters; show encounters that can be assigned to Dr. Smith; " +
        "how many unassigned encounters today? Read-only — does NOT assign.",
      riskLevel: "R0",
      writeCapable: false,
      requiresConfirm: false,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectBulkAssignReviewIntent(prompt);
        if (!hit) return null;
        return {
          matched: true,
          payload: { physicianName: hit.physicianName || null },
          confidence: 0.92,
        };
      },

      payloadSchema: {
        required: [],
        properties: {
          physicianName: { type: "string" },
        },
      },

      async resolvePayload({ payload }) {
        const next = { ...payload };
        delete next.hintPrompt;
        return next;
      },

      async execute({ args, clinicalContext, pool }) {
        return reviewBulkAssignable(pool, clinicalContext, {
          prompt: args.hintPrompt || "",
          intent: detectBulkAssignReviewIntent(args.hintPrompt || "") || {
            action: "bulk_assign_review",
            physicianName: args.physicianName || null,
            worklistHint: null,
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
  ensureBulkAssignProviderMethods,
};
