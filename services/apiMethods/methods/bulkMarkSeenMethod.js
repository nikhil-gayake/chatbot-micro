// =====================================================
// Bulk mark encounters seen (Phase 2.1 — PRACTICE worklist)
// =====================================================
// Write-capable, requiresConfirm. Encounter IDs come only from the
// trusted server-side PRACTICE worklist collection — never from Gemini.

const { registerMethod, getMethod } = require("../methodRegistry");
const {
  METHOD_NAME,
  detectBulkMarkSeenIntent,
  previewBulkMarkSeen,
  commitBulkMarkSeen,
} = require("../../actions/bulkMarkSeenAction");

function ensureBulkMarkSeenMethod() {
  if (getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Bulk mark encounters seen / unseen",
    description:
      "Mark multiple authorized practice worklist encounters as seen or unseen in one confirmed operation. " +
      "Examples: mark today's encounters as seen; mark all my unseen encounters as seen; " +
      "mark all today's seen encounters as unseen; mark the first five completed encounters as unseen; " +
      "mark selected encounters as unseen; mark all eligible seen encounters as unseen; " +
      "mark the first five unseen encounters as seen. " +
      "Visit-status only via sequential PATCH /patients/encounters/:id/seen — never bulkSeen, never POST /marknotseen. " +
      "Does NOT sign notes, assign providers, sidelist, delete, change coding, or flip is_not_seen. " +
      "Requires practice scope; does not require a selected patient.",
    // Declares the per-record backend path used by sequential commit —
    // never the bulkSeen HTTP endpoint (missing per-record authz).
    backend: {
      method: "PATCH",
      path: "/patients/encounters/:encounterId/seen",
      body: { seen: "boolean" },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: false,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectBulkMarkSeenIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          seen: hit.seen !== false,
          allMatching: Boolean(hit.allMatching),
          limit: hit.limit || null,
        },
        confidence: 0.93,
      };
    },

    payloadSchema: {
      // Encounter IDs are resolved server-side from the worklist collection —
      // never accepted as required schema fields from the LLM.
      required: ["seen"],
      properties: {
        seen: {
          type: "boolean",
          ask: "Confirm you want to mark encounters as seen (true).",
        },
        allMatching: { type: "boolean" },
        limit: { type: "number" },
        collectionId: { type: "string" },
      },
    },

    async resolvePayload({ payload }) {
      const next = { ...payload };
      // Strip any untrusted LLM / client encounter IDs
      delete next.encounterIds;
      delete next.encounterId;
      delete next.ids;
      if (next.seen === undefined || next.seen === null || next.seen === "") {
        next.seen = true;
      } else {
        next.seen = next.seen !== false && next.seen !== "false" && next.seen !== 0;
      }
      delete next.hintPrompt;
      return next;
    },

    async preview({ args, clinicalContext, pool, authToken }) {
      // Handler normally proposes via typed BULK_MARK_ENCOUNTER_SEEN.
      // Method preview only works when trusted IDs were already attached
      // by the bulk handler (never from Gemini).
      const trustedIds = Array.isArray(args._trustedEncounterIds)
        ? args._trustedEncounterIds
        : [];
      return previewBulkMarkSeen(pool, clinicalContext, {
        encounterIds: trustedIds,
        collectionId: args.collectionId || null,
        authToken,
        seen: args.seen !== false && args.seen !== "false" && args.seen !== 0,
      });
    },

    async execute({ args, clinicalContext, pool, authToken }) {
      const trustedIds = Array.isArray(args._trustedEncounterIds)
        ? args._trustedEncounterIds
        : Array.isArray(args.encounterIds)
          ? args.encounterIds
          : [];
      return commitBulkMarkSeen(pool, clinicalContext, {
        encounterIds: trustedIds,
        expectedFingerprint: args.snapshotFingerprint || null,
        authToken,
        seen: args.seen !== false && args.seen !== "false" && args.seen !== 0,
      });
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureBulkMarkSeenMethod,
};
