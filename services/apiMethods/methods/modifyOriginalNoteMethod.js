// =====================================================
// Backend API method: PUT /notes/:id (original / raw_transcript only)
// =====================================================
// Free-prompt modify Draft original note → preview → confirm → PUT.
// Updates transcription_sessions.raw_transcript only; omits summarized_text.

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  METHOD_NAME,
  detectModifyOriginalNoteIntent,
  extractModificationInstruction,
  resolveEncounterTargetForWrite,
  assertEncounterEligibleForOriginalModify,
  assertOriginalModifyStillValid,
  previewModifyOriginalNote,
  applyOriginalOnlyBackendArgs,
  commitModifyOriginalNoteLocal,
} = require("../../actions/modifyOriginalNoteAction");

function ensureModifyOriginalNoteMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Modify original clinical note (Draft)",
    description:
      "Modify an existing Draft ORIGINAL clinical note (raw transcript) using free-prompt instructions. " +
      "Examples: add this information to the original note; add these symptoms to the HPI; " +
      "update the examination section in the original note; correct the assessment in the original note; " +
      "add these findings without removing existing documentation; rewrite the HPI using these additional details. " +
      "Preview + confirm required. Draft only — never Final/Signed. " +
      "PUT /notes/:id with edited_section=original; never sends summarized_text; never signs. " +
      "NOT for summarized-note edits, generate+save new drafts, extract, or bulk.",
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
        // summarized_text intentionally NOT allow-listed — must remain omitted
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
      const hit = detectModifyOriginalNoteIntent(prompt);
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
          ask: "Which encounter's original note should I modify? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        instruction: {
          type: "string",
          ask: "What should I change in the original note? (I will not invent clinical facts.)",
        },
        proposedOriginal: { type: "string" },
        noteId: { type: "string" },
        id: { type: "string" },
        baseOriginalHash: { type: "string" },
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
          if (detectModifyOriginalNoteIntent(prev)) {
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
      return previewModifyOriginalNote(pool, clinicalContext, {
        ...args,
        instruction: args.instruction || "",
        hintPrompt: args.instruction || "",
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool }) {
      await assertOriginalModifyStillValid(pool, clinicalContext, args);
      applyOriginalOnlyBackendArgs(args);
      if (!String(args.raw_transcript || "").trim()) {
        throw new Error(
          "raw_transcript missing after original-only enforcement — refusing PUT",
        );
      }
      if (Object.prototype.hasOwnProperty.call(args, "summarized_text")) {
        throw new Error(
          "summarized_text must not be present on original-only PUT",
        );
      }
      await assertEncounterEligibleForOriginalModify(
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
          reason: "original_note_modified",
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
        editedSection: "original",
        message:
          `Updated Draft original note for encounter ${args.encounterId || args.encounter_id}. ` +
          "Summarized note was not modified. Refresh NoteEditor to view the Original Note.",
        refresh: {
          type: "original_note_modified",
          encounterId: String(args.encounterId || args.encounter_id),
          noteId: noteId == null ? null : String(noteId),
          patientId: String(clinicalContext.patientId),
          status: "Draft",
          editedSection: "original",
        },
        backend: api?.data || null,
      };
    },

    async execute({ args, clinicalContext, pool }) {
      const result = await commitModifyOriginalNoteLocal(pool, clinicalContext, args);
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "original_note_modified",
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
  ensureModifyOriginalNoteMethod,
};
