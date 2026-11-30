// =====================================================
// Backend API method: POST /patients/encounters/dublicateEncounter
// =====================================================
// Guarded single-encounter duplicate (Scenario 11B).
// Preview → confirm → existing API. Not a full chart clone.

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  METHOD_NAME,
  detectDuplicateEncounterIntent,
  resolveEncounterTargetForWrite,
  assertDuplicateStillValid,
  previewDuplicateEncounter,
  applyDuplicateBackendArgs,
  commitDuplicateEncounterLocal,
} = require("../../actions/duplicateEncounterAction");

function ensureDuplicateEncounterMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Duplicate encounter (unassigned shell)",
    description:
      "Create a duplicate of THIS patient's authorized encounter as a new unassigned Rounding List shell. " +
      "Examples: duplicate this encounter; create a copy of this encounter; " +
      "duplicate the encounter for this patient; show me what will be copied before duplicating. " +
      "Preview + confirm required. Copies patient/DOS/location metadata only — " +
      "does NOT copy clinical notes, transcriptions, sticky notes, or coding. " +
      "Resets provider, seen, and Sidelist. Single encounter only. " +
      "Backend: POST /patients/encounters/dublicateEncounter { ids: [encounterId] }.",
    backend: {
      method: "POST",
      path: "/patients/encounters/dublicateEncounter",
      body: {
        ids: "array",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectDuplicateEncounterIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: { previewOnly: Boolean(hit.previewOnly) },
        confidence: 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should I duplicate? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        ids: { type: "array" },
        sourceFingerprint: { type: "string" },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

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
      return previewDuplicateEncounter(pool, clinicalContext, {
        ...args,
        authToken,
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool, authToken }) {
      args.authToken = authToken;
      await assertDuplicateStillValid(pool, clinicalContext, args);
      applyDuplicateBackendArgs(args);
      if (!Array.isArray(args.ids) || args.ids.length !== 1) {
        throw new Error("Duplicate requires exactly one encounter id");
      }
      // Drop internal fields not in backend allow-list (ids only sent)
      delete args.authToken;
    },

    async afterBackendExecute({ args, clinicalContext, api }) {
      const newEncounterIds =
        api?.data?.newEncounterIds ||
        api?.data?.data?.newEncounterIds ||
        [];
      const newId = newEncounterIds[0] ? String(newEncounterIds[0]) : null;
      return {
        ok: true,
        via: "backend_api",
        encounterId: String(args.encounterId || args.ids?.[0]),
        newEncounterId: newId,
        newEncounterIds: (newEncounterIds || []).map(String),
        message: [
          api?.data?.message || "Duplicate Encounter created successfully.",
          newId ? `New encounter ID: ${newId}` : null,
          "Created an unassigned encounter shell (Not Seen).",
          "Clinical notes, transcriptions, sticky notes, and coding were NOT copied.",
          "Refresh Rounding List to see the new encounter.",
        ]
          .filter(Boolean)
          .join("\n"),
        refresh: {
          type: "encounter_duplicated",
          sourceEncounterId: String(args.encounterId || args.ids?.[0]),
          newEncounterId: newId,
          patientId: String(clinicalContext.patientId),
          practiceId: String(clinicalContext.practiceId),
        },
        backend: api?.data || null,
      };
    },

    async execute({ args, clinicalContext, pool, authToken }) {
      return commitDuplicateEncounterLocal(pool, clinicalContext, {
        ...args,
        authToken,
      });
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureDuplicateEncounterMethod,
};
