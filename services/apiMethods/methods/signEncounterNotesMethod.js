// =====================================================
// Backend API method: POST /patients/encounters/signNotes
// =====================================================
// Individual Rounding List encounter-level Sign Notes
// (Phase 3.4 / Scenario 6B). Preview → confirm → existing API.
// Sets encounters.is_signed_notes — not clinical Final / signature insert.

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  METHOD_NAME,
  detectSignEncounterNotesIntent,
  resolveEncounterTargetForWrite,
  assertSignStillValid,
  previewSignEncounterNotes,
  applySignBackendArgs,
  commitSignEncounterNotesLocal,
} = require("../../actions/signEncounterNotesAction");

function ensureSignEncounterNotesMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Sign Notes (encounter-level Rounding List)",
    description:
      "Sign Notes for THIS patient's authorized encounter (Rounding List encounter-level flag). " +
      "Examples: sign this encounter; Sign Notes for this patient; sign the selected encounter; " +
      "sign the Rounding List encounter. " +
      "Preview + confirm required. Sets encounters.is_signed_notes and related seen/provider fields " +
      "via POST /patients/encounters/signNotes. " +
      "Does NOT finalize clinical notes, does NOT insert NoteEditor signatures, " +
      "does NOT unsign, does NOT bulk-sign. " +
      "NOT for mark seen/unseen.",
    backend: {
      method: "POST",
      path: "/patients/encounters/signNotes",
      body: {
        id: "uuid",
        dos: "string",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectSignEncounterNotesIntent(prompt);
      if (!hit || hit.matched === false) return null;
      return {
        matched: true,
        payload: {},
        confidence: 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should I Sign Notes for? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        id: { type: "uuid" },
        dos: { type: "string" },
        sourceFingerprint: { type: "string" },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (!next.encounterId && next.id) {
        next.encounterId = next.id;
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
        } else if (resolved.reason === "ambiguous_date") {
          // Multiple same-day encounters/notes — ask the clinician to pick.
          const targetDate =
            (/\btoday\b/i.test(hint)
              ? (() => {
                  try {
                    return require("../../practiceWorklistService").clinicTodayYmd();
                  } catch {
                    return null;
                  }
                })()
              : null) ||
            (hint.match(/\b(20\d{2}-\d{2}-\d{2})\b/) || [])[1];
          const sameDay = targetDate
            ? encounters.filter(
                (e) =>
                  String(e.dateOfService || e.date_of_service || "").slice(
                    0,
                    10,
                  ) === String(targetDate).slice(0, 10),
              )
            : [];
          if (sameDay.length > 1) {
            const lines = sameDay.map((e, i) => {
              const id = e.encounterId || e.id;
              const dos = String(
                e.dateOfService || e.date_of_service || "",
              ).slice(0, 10);
              const vs = e.visitStatus || e.visit_status || "unknown";
              return `${i + 1}. Encounter ID: ${id} | DOS: ${dos} | Status: ${vs}`;
            });
            next._clarificationAsk = [
              `Multiple encounters match ${targetDate || "that date"}. Which note should I Sign Notes for?`,
              ...lines,
              "Reply with the Encounter ID (UUID).",
            ].join("\n");
          }
        } else if (resolved.reason === "no_encounter_on_date") {
          next._clarificationAsk =
            "No encounter was found for today for this patient. Provide an Encounter ID (UUID) or another visit date (YYYY-MM-DD).";
        }
      }

      delete next.hintPrompt;
      return next;
    },

    async preview({ args, clinicalContext, pool, authToken }) {
      return previewSignEncounterNotes(pool, clinicalContext, {
        ...args,
        authToken,
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool, authToken }) {
      args.authToken = authToken;
      await assertSignStillValid(pool, clinicalContext, args);
      applySignBackendArgs(args);
      // Body allow-list: id + dos only
      delete args.authToken;
      delete args.encounterId;
      delete args.sourceFingerprint;
      delete args.patientId;
      delete args.practiceId;
      delete args.previousIsSignedNotes;
      delete args.previousVisitStatus;
      delete args.previousProviderId;
      delete args.methodName;
    },

    async afterBackendExecute({ args, clinicalContext, pool, api }) {
      const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
      const encounterId = args.id || args.encounterId;
      const after = await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        encounterId,
      );
      if (after.is_signed_notes !== true) {
        throw new Error(
          "After Sign Notes API call, is_signed_notes is not true. A concurrent toggle may have occurred. Please refresh Rounding List and verify.",
        );
      }
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        // Encounter sign does not rewrite progress-note text; assess/ensure without force.
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "encounter_notes_signed",
          force: false,
        });
      } catch {
        // Best-effort; sign already succeeded.
      }
      return {
        ok: true,
        via: "backend_api",
        encounterId: String(after.id),
        isSignedNotes: true,
        visitStatus: after.visit_status,
        noteSignedBy: after.note_signed_by || null,
        message: [
          api?.data?.message || api?.message || "Encounter signed successfully.",
          `Encounter ID: ${after.id}`,
          "is_signed_notes is now true.",
          "Clinical note status / is_finalize were NOT changed by this API.",
          "This was encounter-level signing — not a NoteEditor signature insert.",
        ].join("\n"),
        refresh: {
          type: "encounter_notes_signed",
          encounterId: String(after.id),
          patientId: String(clinicalContext.patientId),
          practiceId: String(clinicalContext.practiceId),
        },
        backend: api?.data || null,
      };
    },

    async execute({ args, clinicalContext, pool, authToken }) {
      const result = await commitSignEncounterNotesLocal(pool, clinicalContext, {
        ...args,
        authToken,
      });
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "encounter_notes_signed",
          force: false,
        });
      } catch {
        // Best-effort; sign already succeeded.
      }
      return result;
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureSignEncounterNotesMethod,
};
