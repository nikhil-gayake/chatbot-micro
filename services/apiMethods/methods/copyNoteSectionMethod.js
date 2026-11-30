// =====================================================
// Method: show/copy original | summarized | attestation (read-only)
// =====================================================
// Returns labeled note section text for the existing chat Copy button.
// Never writes, signs, or finalizes. Does not rewrite clinical content.

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  getMainClinicalNoteForEncounter,
} = require("../../clinicalNoteSourceService");
const {
  resolveEncounterTargetForWrite,
} = require("../../actions/clinicalNoteDraftAction");
const {
  SECTION,
  detectCopyNoteSectionIntent,
  buildCopySectionMessage,
} = require("../../noteSectionCopy");
const { AuthorizationError } = require("../../authorizationService");
const {
  loadAuthorizedEncounter,
} = require("../../actions/encounterSeenAction");

const METHOD_NAME = "get_encounter_note_section_for_copy";

function ensureCopyNoteSectionMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Show note section for copying",
    description:
      "Retrieve THIS encounter's Original Note, Summarized Note, or Attestation " +
      "and display it in chat so the clinician can use the Copy button. " +
      "Examples: copy the original note; copy the summarized note; copy the attestation; " +
      "show me the original note so I can copy it; extract and show the attestation. " +
      "Read-only — does NOT save, update, sign, finalize, or copy to another chart.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectCopyNoteSectionIntent(prompt);
      if (!hit) return null;
      const payload = {};
      if (hit.section) payload.section = hit.section;
      return {
        matched: true,
        payload,
        confidence: hit.ambiguous ? 0.7 : 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId", "section"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter's note should I show? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        section: {
          type: "string",
          ask: 'Which section? Reply "original", "summarized", or "attestation".',
        },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (!next.section && hint) {
        const hit = detectCopyNoteSectionIntent(hint);
        if (hit?.section) next.section = hit.section;
      }

      // Normalize aliases
      if (next.section) {
        const s = String(next.section).toLowerCase().trim();
        if (s === "original" || s === "raw" || s === "original_note") {
          next.section = SECTION.ORIGINAL;
        } else if (
          s === "summary" ||
          s === "summarized" ||
          s === "summarized_note" ||
          s === "summarised"
        ) {
          next.section = SECTION.SUMMARY;
        } else if (s === "attestation" || s === "attest") {
          next.section = SECTION.ATTESTATION;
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

    async execute({ args, clinicalContext, pool }) {
      const section = args.section;
      if (
        section !== SECTION.ORIGINAL &&
        section !== SECTION.SUMMARY &&
        section !== SECTION.ATTESTATION
      ) {
        return {
          ok: false,
          message:
            'Which section should I show for copying? Reply "original note", "summarized note", or "attestation".\nNo chart write was performed.',
        };
      }

      // Encounter must belong to the authorized patient + practice
      await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId,
      );

      let note;
      try {
        note = await getMainClinicalNoteForEncounter(
          pool,
          clinicalContext,
          args.encounterId,
        );
      } catch (err) {
        if (err instanceof AuthorizationError) throw err;
        throw err;
      }

      if (!note) {
        return {
          ok: false,
          via: "note_section_copy",
          section,
          encounterId: String(args.encounterId),
          message:
            `No clinical note was found for encounter ${args.encounterId}.\n` +
            "No chart write was performed.",
        };
      }

      const built = buildCopySectionMessage({
        section,
        originalText: note.rawTranscript,
        summaryText: note.summarizedText,
        summaryHtml: note.summarizedTextHtml || note.summarizedText,
        noteId: note.noteId,
        encounterId: note.encounterId || args.encounterId,
      });

      return {
        ...built,
        via: "note_section_copy",
        section,
        encounterId: String(note.encounterId || args.encounterId),
        noteId: note.noteId,
        readOnly: true,
      };
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureCopyNoteSectionMethod,
};
