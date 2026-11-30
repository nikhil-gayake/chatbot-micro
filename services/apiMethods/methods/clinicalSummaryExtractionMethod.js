// =====================================================
// Clinical summary extraction methods (Phase 2.5 — READ-ONLY)
// =====================================================

const { registerMethod, getMethod } = require("../methodRegistry");
const {
  METHOD_NAME,
  BULK_METHOD_NAME,
  ALL_CATEGORIES,
  detectClinicalSummaryExtractionIntent,
  detectBulkClinicalSummaryExtractionIntent,
  runPatientClinicalSummaryExtraction,
  runBulkClinicalSummaryExtraction,
} = require("../../actions/clinicalSummaryExtractionAction");

function ensureClinicalSummaryExtractionMethod() {
  if (getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Extract clinical facts from summarized note",
    description:
      "Read-only extraction of medications, laboratory tests, imaging, diagnoses, procedures, " +
      "referrals, and follow-up recommendations from THIS patient's authorized summarized clinical note. " +
      "Examples: extract medications from this summarized note; show laboratory tests mentioned in the summary; " +
      "extract diagnoses and procedures; show referrals and follow-up recommendations; " +
      "extract all available clinical information from the selected note. " +
      "Uses direct summarized-note retrieval (not top-K RAG as exhaustive source). " +
      "Never invents attributes; never creates orders, prescriptions, or chart writes.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectClinicalSummaryExtractionIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          categories: hit.categories,
          requireFinalNote: Boolean(hit.requireFinalNote),
          compare: Boolean(hit.compare),
        },
        confidence: 0.92,
      };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter's summarized note should I extract from?",
        },
        categories: { type: "array" },
        requireFinalNote: { type: "boolean" },
      },
    },

    async resolvePayload({ payload }) {
      const next = { ...payload };
      delete next.hintPrompt;
      if (!Array.isArray(next.categories) || !next.categories.length) {
        next.categories = [...ALL_CATEGORIES];
      }
      return next;
    },

    async execute({ args, clinicalContext, pool, history }) {
      return runPatientClinicalSummaryExtraction(pool, clinicalContext, {
        prompt: args.hintPrompt || "",
        encounterId: args.encounterId || null,
        history: history || [],
        intent: {
          action: "extract_summary_facts",
          categories: args.categories || [...ALL_CATEGORIES],
          requireFinalNote: Boolean(args.requireFinalNote),
          compare: Boolean(args.compare),
          scope: "patient",
        },
      });
    },
  });

  return METHOD_NAME;
}

function ensureBulkClinicalSummaryExtractionMethod() {
  if (getMethod(BULK_METHOD_NAME)) return BULK_METHOD_NAME;

  registerMethod({
    name: BULK_METHOD_NAME,
    title: "Bulk extract clinical facts from summarized notes",
    description:
      "Read-only extraction of medications, labs, imaging, diagnoses, procedures, referrals, " +
      "and follow-up across multiple practice worklist encounters' summarized notes. " +
      "Examples: extract all medications from today's encounters; find encounters mentioning imaging; " +
      "compare medication information across selected encounters; " +
      "extract all available clinical information from selected notes. " +
      "Resolves targets from trusted worklist collections only — never trusts Gemini encounter IDs. " +
      "Does NOT create orders, prescriptions, diagnoses, or note writes.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: false,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectBulkClinicalSummaryExtractionIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          categories: hit.categories,
          requireFinalNote: Boolean(hit.requireFinalNote),
          compare: Boolean(hit.compare),
          allMatching: Boolean(hit.allMatching),
          limit: hit.limit || null,
        },
        confidence: 0.93,
      };
    },

    payloadSchema: {
      required: [],
      properties: {
        categories: { type: "array" },
        requireFinalNote: { type: "boolean" },
        compare: { type: "boolean" },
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

    async execute({ args, clinicalContext, pool }) {
      return runBulkClinicalSummaryExtraction(pool, clinicalContext, {
        prompt: args.hintPrompt || "",
        collectionRef: null,
        sessionEpoch: clinicalContext.epoch,
        intent:
          detectBulkClinicalSummaryExtractionIntent(args.hintPrompt || "") || {
            action: "bulk_extract_summary_facts",
            categories: args.categories || [...ALL_CATEGORIES],
            requireFinalNote: Boolean(args.requireFinalNote),
            compare: Boolean(args.compare),
            allMatching: Boolean(args.allMatching),
            limit: args.limit || null,
            worklistHint: {},
            scope: "practice",
          },
      });
    },
  });

  return BULK_METHOD_NAME;
}

function ensureClinicalSummaryExtractionMethods() {
  ensureClinicalSummaryExtractionMethod();
  ensureBulkClinicalSummaryExtractionMethod();
  return [METHOD_NAME, BULK_METHOD_NAME];
}

module.exports = {
  METHOD_NAME,
  BULK_METHOD_NAME,
  ensureClinicalSummaryExtractionMethod,
  ensureBulkClinicalSummaryExtractionMethod,
  ensureClinicalSummaryExtractionMethods,
};
