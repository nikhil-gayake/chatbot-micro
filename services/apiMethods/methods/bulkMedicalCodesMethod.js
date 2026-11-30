// =====================================================
// Bulk medical-code retrieval (Phase 2.4 — READ-ONLY)
// =====================================================

const { registerMethod, getMethod } = require("../methodRegistry");
const {
  METHOD_NAME,
  detectBulkMedicalCodesIntent,
  runBulkMedicalCodes,
} = require("../../actions/bulkMedicalCodesAction");
const { CODE_FILTER } = require("../../actions/encounterMedicalCodesAction");

function ensureBulkMedicalCodesMethod() {
  if (getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Bulk retrieve saved medical codes",
    description:
      "Read ICD-10 and CPT/HCPCS codes already saved across multiple practice worklist encounters. " +
      "Examples: show medical codes for all today's encounters; show ICD codes across selected encounters; " +
      "find encounters without ICD codes; find encounters without CPT codes; " +
      "compare ICD and CPT coverage; summarize the most frequently occurring saved codes. " +
      "Read-only — does NOT add/remove codes, search AMA, save drafts, or bill. " +
      "Backend: sequential GET /coding/:encounterId. Never trusts Gemini encounter IDs.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: false,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectBulkMedicalCodesIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          codeFilter: hit.codeFilter || CODE_FILTER.ALL,
          requireFinalNote: Boolean(hit.requireFinalNote),
          view: hit.view,
          allMatching: Boolean(hit.allMatching),
          limit: hit.limit || null,
        },
        confidence: 0.93,
      };
    },

    payloadSchema: {
      required: [],
      properties: {
        codeFilter: { type: "string" },
        requireFinalNote: { type: "boolean" },
        view: { type: "string" },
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

    async execute({ args, clinicalContext, pool, authToken }) {
      return runBulkMedicalCodes(pool, clinicalContext, {
        prompt: args.hintPrompt || "",
        collectionRef: null,
        sessionEpoch: clinicalContext.epoch,
        authToken,
        intent: detectBulkMedicalCodesIntent(args.hintPrompt || "") || {
          action: "bulk_get_codes",
          view: args.view || "list",
          codeFilter: args.codeFilter || CODE_FILTER.ALL,
          requireFinalNote: Boolean(args.requireFinalNote),
          allMatching: Boolean(args.allMatching),
          limit: args.limit || null,
          worklistHint: {},
        },
      });
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureBulkMedicalCodesMethod,
};
