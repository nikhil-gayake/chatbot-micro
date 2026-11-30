// =====================================================
// Backend API method: POST /coding/:encounterId/save-draft
// =====================================================
// Scenario 4.1 — append ONE ICD or CPT via full-list merge.
// Preview → confirm → GET+merge → save-draft (skip_log:true).

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  METHOD_NAME,
  CODE_TYPE,
  detectAddMedicalCodeIntent,
  resolveEncounterTargetForWrite,
  previewAddMedicalCodeToEncounter,
  assertAddMedicalCodeStillValid,
  applySaveDraftBackendArgs,
  commitAddMedicalCodeLocal,
  formatAddSuccess,
} = require("../../actions/addMedicalCodeToEncounterAction");

function ensureAddMedicalCodeToEncounterMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Add medical code to encounter (ICD/CPT draft)",
    description:
      "Add ONE exact ICD-10 or CPT/HCPCS code to THIS patient's authorized encounter coding draft. " +
      "Examples: add ICD-10 J18.9 to this encounter; add CPT 99223; add ICD I10 as a secondary diagnosis. " +
      "Requires exact code + type — never invents codes from diagnoses. " +
      "Preview + confirm required. Merges with existing codes then POST /coding/:encounterId/save-draft " +
      "with skip_log:true. Does NOT remove/edit/replace codes, send-for-billing, or delete sessions. " +
      "NOT for show/list medical codes (use get_encounter_medical_codes).",
    backend: {
      method: "POST",
      path: "/coding/:encounterId/save-draft",
      body: {
        icdCodes: "array",
        cptCodes: "array",
        doNotBill: "boolean",
        markNoShow: "boolean",
        isResidentTeaching: "boolean",
        isSharedVisit: "boolean",
        remarks: "string|null",
        services: "array",
        skip_log: "boolean",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectAddMedicalCodeIntent(prompt);
      if (!hit || hit.matched !== true) return null;
      return {
        matched: true,
        payload: {
          codeType: hit.codeType,
          code: hit.code,
          asSecondary: Boolean(hit.asSecondary),
        },
        confidence: 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId", "codeType", "code"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should receive this medical code? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        codeType: {
          type: "string",
          ask: 'Is this an ICD or CPT code? Reply "ICD" or "CPT".',
        },
        code: {
          type: "string",
          ask: "What is the exact code (for example J18.9 or 99223)?",
        },
        asSecondary: { type: "boolean" },
        sourceFingerprint: { type: "string" },
        shortDescription: { type: "string" },
        longDescription: { type: "string" },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (hint) {
        const hit = detectAddMedicalCodeIntent(hint);
        if (hit?.matched) {
          if (!next.codeType) next.codeType = hit.codeType;
          if (!next.code) next.code = hit.code;
          if (next.asSecondary === undefined) {
            next.asSecondary = Boolean(hit.asSecondary);
          }
        }
      }

      if (next.codeType) {
        const t = String(next.codeType).trim().toUpperCase();
        if (t === "ICD" || t === "ICD10" || t === "ICD-10") {
          next.codeType = CODE_TYPE.ICD;
        } else if (t === "CPT" || t === "HCPCS") {
          next.codeType = CODE_TYPE.CPT;
        }
      }

      if (next.code) {
        next.code = String(next.code).trim().toUpperCase();
      }

      if (
        next.asSecondary === "true" ||
        next.asSecondary === true
      ) {
        next.asSecondary = true;
      } else {
        next.asSecondary = false;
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

    async preview({ args, clinicalContext, pool, authToken }) {
      return previewAddMedicalCodeToEncounter(pool, clinicalContext, {
        ...args,
        authToken,
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool, authToken }) {
      args.authToken = authToken;
      await assertAddMedicalCodeStillValid(pool, clinicalContext, args);
      applySaveDraftBackendArgs(args);
    },

    async afterBackendExecute({ args, clinicalContext, pool, api }) {
      const encounterId = args.encounterId;
      const icdCodes = Array.isArray(args.icdCodes) ? args.icdCodes : [];
      const cptCodes = Array.isArray(args.cptCodes) ? args.cptCodes : [];
      return formatAddSuccess(clinicalContext, {
        encounterId,
        codeType: args.__chatbotCodeType || "",
        code: args.__chatbotCode || "",
        savePayload: {
          icdCodes,
          cptCodes,
          skip_log: true,
        },
        via: "backend_api",
        api,
      });
    },

    async execute({ args, clinicalContext, pool, authToken }) {
      return commitAddMedicalCodeLocal(pool, clinicalContext, {
        ...args,
        authToken,
      });
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureAddMedicalCodeToEncounterMethod,
};
