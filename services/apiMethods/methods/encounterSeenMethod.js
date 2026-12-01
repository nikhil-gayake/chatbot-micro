// =====================================================
// Backend API method: PATCH /patients/encounters/:encounterId/seen
// =====================================================

const { registerMethod } = require("../methodRegistry");
const {
  previewEncounterSeenChange,
  commitEncounterSeenChange,
} = require("../../actions/encounterSeenAction");
const {
  resolveEncounterTarget,
  detectSeenUnseenIntent,
} = require("../../actions/encounterTargetResolver");
const { listPatientEncounters } = require("../../encounterService");

const METHOD_NAME = "mark_encounter_seen_status";

function ensureEncounterSeenMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Mark encounter seen / unseen",
    description:
      "Update encounter visit seen status (mark seen/completed OR unseen/not seen). " +
      "Examples: seen this one, unseen it, mark as seen, finish this visit, put back to not seen. " +
      "NOT for asking status (is this seen?) and NOT for progress notes. " +
      "Backend: PATCH /patients/encounters/:encounterId/seen { seen: boolean }.",
    backend: {
      method: "PATCH",
      path: "/patients/encounters/:encounterId/seen",
      body: { seen: "boolean", role: "string?" },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,
    // Optional cheap rules path — LLM catalog still works without this
    fastMatch(prompt) {
      const hit = detectSeenUnseenIntent(prompt);
      if (!hit) return null;
      return { matched: true, payload: { seen: hit.seen }, confidence: 0.95 };
    },
    payloadSchema: {
      required: ["encounterId", "seen"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should I update? Send the Encounter ID (UUID) or the visit date (YYYY-MM-DD).",
        },
        seen: {
          type: "boolean",
          ask: 'Should I mark it **seen** (true) or **unseen** (false)? Reply e.g. "unseen" or "seen".',
        },
        role: {
          type: "string",
          ask: "Optional provider role for the seen update.",
        },
      },
    },

    async resolvePayload({
      payload,
      clinicalContext,
      history,
      pool,
      collectionRef = null,
    }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();
      const worklistCollection =
        collectionRef ||
        next.collectionRef ||
        next.lastWorklistCollection ||
        null;

      // Infer seen/unseen from clinician wording ("seen it", "unseen this", …)
      // so LLM-routed calls with empty payload do not ask a useless yes/no.
      if (next.seen === undefined || next.seen === null || next.seen === "") {
        if (next.intentSeen !== undefined) {
          next.seen = Boolean(next.intentSeen);
        } else if (hint) {
          const hit = detectSeenUnseenIntent(hint);
          if (hit && typeof hit.seen === "boolean") {
            next.seen = hit.seen;
          }
        }
      }

      // Prefer encounterId already resolved from named worklist bind (aiController)
      if (!next.encounterId && pool) {
        let encounters = [];
        try {
          encounters = await listPatientEncounters(pool, clinicalContext, {
            limit: 25,
          });
        } catch {
          encounters = [];
        }
        const resolved = resolveEncounterTarget({
          prompt: hint,
          history,
          clinicalContext,
          encounters,
          collectionRef: worklistCollection,
          preferNamedWorklist: true,
        });
        if (resolved.encounterId) {
          next.encounterId = resolved.encounterId;
          next.resolveReason = resolved.reason || null;
        } else if (
          resolved.reason === "named_worklist_ambiguous" ||
          resolved.reason === "named_patient_not_in_worklist" ||
          resolved.reason === "named_conflicts_sticky_context"
        ) {
          next.resolveReason = resolved.reason;
          next.resolveMatches = resolved.matches || [];
          next.resolveExtracted = resolved.extracted || null;
        }
      }

      delete next.hintPrompt;
      delete next.intentSeen;
      delete next.collectionRef;
      delete next.lastWorklistCollection;
      return next;
    },

    async preview({ args, clinicalContext, pool }) {
      return previewEncounterSeenChange(pool, clinicalContext, {
        encounterId: args.encounterId,
        seen: args.seen,
      });
    },

    // Production: methodRegistry.executeMethod → backend HTTP via method.backend
    async beforeBackendExecute({ args, clinicalContext, pool, authToken = null }) {
      const {
        loadAuthorizedEncounter,
        resolveRoundingSeenRoleFromAuth,
      } = require("../../actions/encounterSeenAction");
      await loadAuthorizedEncounter(pool, clinicalContext, args.encounterId);
      // Mirror Rounding List: pass UI role so backend auto-assigns provider
      if (!args.role || String(args.role).trim() === "") {
        const role = resolveRoundingSeenRoleFromAuth(authToken);
        if (role) args.role = role;
      }
    },

    async afterBackendExecute({ args, clinicalContext, pool, api }) {
      const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
      const after = await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId,
      );
      const targetSeen = Boolean(args.seen);
      const detailed = targetSeen
        ? `Encounter ${after.date_of_service || after.id} marked as seen (${after.visit_status}).`
        : `Encounter ${after.date_of_service || after.id} marked as unseen (${after.visit_status}).`;
      // Prefer our detailed line over generic backend "Encounter status updated"
      const backendMsg = String(api?.message || "").trim();
      const message =
        !backendMsg ||
        /encounter status updated/i.test(backendMsg) ||
        /updated successfully/i.test(backendMsg)
          ? detailed
          : backendMsg;
      return {
        ok: true,
        via: "backend_api",
        encounterId: String(after.id),
        visitStatus: after.visit_status,
        isNotSeen: Boolean(after.is_not_seen),
        seenAt: after.seen_at,
        dateOfService: after.date_of_service,
        targetSeen,
        backend: api?.data || null,
        message,
      };
    },

    // Offline/unit fallback only (CHATBOT_WRITE_VIA_BACKEND=0)
    async execute({ args, clinicalContext, pool, authToken = null }) {
      return commitEncounterSeenChange(pool, clinicalContext, {
        encounterId: args.encounterId,
        seen: args.seen,
        role: args.role,
        authToken,
      });
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureEncounterSeenMethod,
};
