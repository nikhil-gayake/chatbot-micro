// =====================================================
// Backend API method: PUT /notes/:id (summarized text only)
// =====================================================
// Free-prompt modify Draft summarized note → preview → confirm → PUT.
// Updates transcription_sessions.summarized_text only; preserves raw_transcript.

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  METHOD_NAME,
  detectModifySummarizedNoteIntent,
  extractModificationInstruction,
  resolveEncounterTargetForWrite,
  assertEncounterEligibleForSummaryModify,
  assertSummaryModifyStillValid,
  previewModifySummarizedNote,
  applySummarizedOnlyBackendArgs,
  commitModifySummarizedNoteLocal,
} = require("../../actions/modifySummarizedNoteAction");

function ensureModifySummarizedNoteMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Modify summarized clinical note (Draft)",
    description:
      "Modify an existing Draft summarized clinical note using the clinician's free-prompt instructions. " +
      "Examples: add this information to the summarized note; update the assessment in the summarized note; " +
      "modify the plan in the summarized note; add follow-up recommendations; " +
      "rewrite the summary in clearer clinical language; correct an existing summarized-note statement. " +
      "Preview + confirm required. Draft notes only — never Final/Signed. " +
      "Updates summarized text only via PUT /notes/:id — never overwrites raw_transcript, never signs. " +
      "NOT for original-note draft generation, sticky digest, extract, or bulk edits.",
    backend: {
      method: "PUT",
      path: "/notes/:id",
      body: {
        encounter_id: "uuid",
        note_type: "string",
        specialty: "string?",
        dos: "string",
        transcription_source: "string",
        status: "string",
        raw_transcript: "string",
        summarized_text: "string",
        is_finalize: "boolean",
        is_autosave: "boolean",
        trigger_summary: "boolean",
        edited_section: "string",
        is_addendum: "boolean?",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectModifySummarizedNoteIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          instruction: hit.instruction || extractModificationInstruction(prompt),
        },
        confidence: 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId", "instruction"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter's summarized note should I modify? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        instruction: {
          type: "string",
          ask: "What should I change in the summarized note? (I will not invent clinical facts.)",
        },
        proposedSummary: { type: "string" },
        noteId: { type: "string" },
        id: { type: "string" },
        baseSummaryHash: { type: "string" },
        clinicalEvidence: { type: "string" },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (!next.instruction && hint) {
        next.instruction = extractModificationInstruction(hint);
      }
      if (!next.instruction && Array.isArray(history)) {
        for (let i = history.length - 1; i >= 0; i -= 1) {
          const turn = history[i];
          if (!turn || turn.role !== "user") continue;
          const prev = String(turn.content || "").trim();
          if (!prev || prev === hint) continue;
          if (detectModifySummarizedNoteIntent(prev)) {
            next.instruction = extractModificationInstruction(prev);
            break;
          }
        }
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

    async preview({ args, clinicalContext, pool }) {
      return previewModifySummarizedNote(pool, clinicalContext, {
        ...args,
        instruction: args.instruction || "",
        hintPrompt: args.instruction || "",
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool }) {
      await assertSummaryModifyStillValid(pool, clinicalContext, args);
      applySummarizedOnlyBackendArgs(args);
      if (!args.summarized_text) {
        throw new Error("Summarized text missing after summary-only enforcement");
      }
      if (args.raw_transcript === undefined || args.raw_transcript === null) {
        throw new Error("Original transcript missing — refusing summary PUT that would wipe raw_transcript");
      }
      // Re-check eligibility (signed / Final)
      await assertEncounterEligibleForSummaryModify(
        pool,
        clinicalContext,
        args.encounterId,
      );
    },

    async afterBackendExecute({ args, clinicalContext, pool, api }) {
      const note =
        api?.data?.data ||
        api?.data?.note ||
        api?.data ||
        null;
      const noteId =
        note?.id ||
        note?.note_id ||
        args.noteId ||
        args.id ||
        null;
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        // Draft-only edits do not change the Final/Signed eligible set.
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "summarized_note_modified",
          force: false,
        });
      } catch {
        // Durable enqueue best-effort; note write already succeeded.
      }
      return {
        ok: true,
        via: "backend_api",
        encounterId: String(args.encounterId || args.encounter_id),
        noteId: noteId == null ? null : String(noteId),
        status: "Draft",
        signed: false,
        editedSection: "summary",
        message:
          `Updated Draft summarized note for encounter ${args.encounterId || args.encounter_id}. ` +
          "Original transcript was preserved. Refresh NoteEditor to view the change.",
        refresh: {
          type: "summarized_note_modified",
          encounterId: String(args.encounterId || args.encounter_id),
          noteId: noteId == null ? null : String(noteId),
          patientId: String(clinicalContext.patientId),
          status: "Draft",
          editedSection: "summary",
        },
        backend: api?.data || null,
      };
    },

    async execute({ args, clinicalContext, pool }) {
      const result = await commitModifySummarizedNoteLocal(pool, clinicalContext, args);
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "summarized_note_modified",
          force: false,
        });
      } catch {
        // Index refresh is best-effort; note write already succeeded.
      }
      return result;
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureModifySummarizedNoteMethod,
};
