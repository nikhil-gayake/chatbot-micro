// =====================================================
// Read-only: GET /coding/:encounterId medical codes
// =====================================================

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  resolveEncounterTargetForWrite,
} = require("../../actions/clinicalNoteDraftAction");
const {
  METHOD_NAME,
  CODE_FILTER,
  detectMedicalCodesIntent,
  getEncounterMedicalCodes,
} = require("../../actions/encounterMedicalCodesAction");

function ensureGetEncounterMedicalCodesMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Show saved medical codes for encounter",
    description:
      "Retrieve ICD-10 and CPT/HCPCS codes already saved on THIS encounter's coding session. " +
      "Examples: show me the ICD codes for this encounter; what CPT codes are saved; " +
      "list all medical codes; extract medical codes from the final note; show only ICD-10; show only CPT. " +
      "Read-only — does NOT add/remove/update codes, search AMA catalogs, generate codes, save drafts, or bill. " +
      "Do NOT use for add/remove/edit coding requests. " +
      "Calls existing GET /coding/:encounterId after chatbot authorization (execute path; not a write).",
    // No method.backend: keep execute() so we authorize + format before/after GET.
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectMedicalCodesIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          codeFilter: hit.codeFilter || CODE_FILTER.ALL,
          requireFinalNote: Boolean(hit.requireFinalNote),
        },
        confidence: 0.93,
      };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter's medical codes should I show? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        codeFilter: {
          type: "string",
          ask: 'Which codes? Reply "all", "icd", or "cpt".',
        },
        requireFinalNote: {
          type: "boolean",
          ask: "Should I require a finalized clinical note first?",
        },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (hint) {
        const hit = detectMedicalCodesIntent(hint);
        if (hit) {
          if (!next.codeFilter) next.codeFilter = hit.codeFilter;
          if (next.requireFinalNote === undefined) {
            next.requireFinalNote = hit.requireFinalNote;
          }
        }
      }

      if (next.codeFilter) {
        const f = String(next.codeFilter).toLowerCase().trim();
        if (f === "icd" || f === "icd10" || f === "icd-10") {
          next.codeFilter = CODE_FILTER.ICD;
        } else if (f === "cpt" || f === "hcpcs" || f === "procedure") {
          next.codeFilter = CODE_FILTER.CPT;
        } else {
          next.codeFilter = CODE_FILTER.ALL;
        }
      } else {
        next.codeFilter = CODE_FILTER.ALL;
      }

      if (
        next.requireFinalNote === "true" ||
        next.requireFinalNote === true
      ) {
        next.requireFinalNote = true;
      } else if (
        next.requireFinalNote === "false" ||
        next.requireFinalNote === false
      ) {
        next.requireFinalNote = false;
      } else {
        next.requireFinalNote = Boolean(next.requireFinalNote);
      }

      if (!next.encounterId && pool) {
        let encounters = [];
        try {
          encounters = await listPatientEncounters(pool, clinicalContext, {
            limit: 25,
          });
        } catch {
          encounters = [];
        }
        const resolved = resolveEncounterTargetForWrite({
          prompt: hint,
          history,
          clinicalContext,
          encounters,
        });
        if (resolved.encounterId) {
          next.encounterId = resolved.encounterId;
        }
      }

      delete next.hintPrompt;
      return next;
    },

    async execute({ args, clinicalContext, pool, authToken = null }) {
      return getEncounterMedicalCodes(pool, clinicalContext, {
        encounterId: args.encounterId,
        codeFilter: args.codeFilter || CODE_FILTER.ALL,
        requireFinalNote: Boolean(args.requireFinalNote),
        authToken,
      });
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureGetEncounterMedicalCodesMethod,
};
