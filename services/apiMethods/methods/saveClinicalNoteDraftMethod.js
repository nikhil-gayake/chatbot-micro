// =====================================================
// Backend API method: POST /notes (unsigned Draft only)
// =====================================================
// Generate → preview → confirm → save/update clinical note draft.
// Uses main-backend createClinicalNote upsert (encounter + DOS).

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  METHOD_NAME,
  detectSaveClinicalNoteDraftIntent,
  detectNoteType,
  extractClinicalFactsFromPrompt,
  collectClinicalFactsFromPromptAndHistory,
  resolveEncounterTargetForWrite,
  assertEncounterEligibleForDraftWrite,
  previewClinicalNoteDraftSave,
  applyDraftOnlyBackendArgs,
  attachPatientHeaderToDraftArgs,
  commitClinicalNoteDraftLocal,
} = require("../../actions/clinicalNoteDraftAction");

function ensureSaveClinicalNoteDraftMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Save / update clinical note draft",
    description:
      "Generate a structured clinical note from clinician-provided facts and " +
      "SAVE or UPDATE it as an UNSIGNED Draft on the target encounter. " +
      "Examples: generate a clinical note and save without signing; " +
      "update the existing clinical note by adding …; save or update the note. " +
      "NOT for summarize-only, sticky digest, mark seen, or signing. " +
      "Backend: POST /notes { status: Draft, is_finalize: false, trigger_summary: false }.",
    backend: {
      method: "POST",
      path: "/notes",
      body: {
        encounter_id: "uuid",
        note_type: "string",
        specialty: "string?",
        dos: "string",
        transcription_source: "string",
        status: "string",
        raw_transcript: "string",
        is_finalize: "boolean",
        is_autosave: "boolean",
        trigger_summary: "boolean",
        edited_section: "string?",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectSaveClinicalNoteDraftIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          noteType: detectNoteType(prompt),
          clinicalFacts: extractClinicalFactsFromPrompt(prompt),
        },
        confidence: 0.93,
      };
    },

    payloadSchema: {
      // draftText is produced in preview() and stored on the action payload
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask:
            "An encounter must be selected for this patient before I can create the note. " +
            "Select an encounter, or send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD). " +
            "I will not guess the encounter.",
        },
        draftText: {
          type: "string",
          ask: "Provide the clinical facts to include in the note draft (I will not invent findings).",
        },
        noteType: {
          type: "string",
          ask: "Which note type? (progress_note, soap, consultation_note, …)",
        },
        clinicalFacts: {
          type: "string",
          ask: "Optional: clinical facts to include.",
        },
        specialty: { type: "string" },
        dos: { type: "string" },
        noteId: { type: "string" },
        operation: { type: "string" },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (!next.noteType && hint) {
        next.noteType = detectNoteType(hint);
      }
      // Same-message paste OR prior-turn raw clinical text in this session
      if (!next.clinicalFacts) {
        const facts = collectClinicalFactsFromPromptAndHistory(hint, history);
        if (facts && facts.length >= 40) next.clinicalFacts = facts;
      }
      if (!next.noteType && Array.isArray(history)) {
        for (let i = history.length - 1; i >= 0; i -= 1) {
          const turn = history[i];
          if (!turn || turn.role !== "user") continue;
          const prev = String(turn.content || "").trim();
          if (!prev) continue;
          if (detectSaveClinicalNoteDraftIntent(prev)) {
            next.noteType = detectNoteType(prev);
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

      // Keep command + history for preview fact recovery / identity checks.
      // prepareMethodCall may run twice; never wipe a previously attached history.
      next.history =
        Array.isArray(history) && history.length
          ? history
          : Array.isArray(next.history)
            ? next.history
            : [];
      next.hintPrompt = hint || next.hintPrompt || "";
      return next;
    },

    async preview({ args, clinicalContext, pool, history }) {
      const previewArgs = {
        ...args,
        draftText: args.draftText || "",
        clinicalFacts: args.clinicalFacts || "",
        hintPrompt: args.hintPrompt || args.clinicalFacts || "",
        history: args.history || history || [],
      };
      return previewClinicalNoteDraftSave(pool, clinicalContext, previewArgs);
    },

    async beforeBackendExecute({ args, clinicalContext, pool }) {
      await assertEncounterEligibleForDraftWrite(
        pool,
        clinicalContext,
        args.encounterId,
      );
      // Guarantee PATIENT INFORMATION header sits above clinical body
      await attachPatientHeaderToDraftArgs(pool, clinicalContext, args);
      applyDraftOnlyBackendArgs(args);
      // Ensure commit still uses the same draft (already in args.draftText)
      if (!args.raw_transcript) {
        throw new Error("Draft text missing after draft-only enforcement");
      }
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
      const operation = args.operation || (args.noteId || noteId ? "update" : "create");
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        // Draft notes are not BM25-eligible (Final/Signed only). Non-force
        // assess catches eligibility transitions without full rebuild.
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "clinical_note_draft_saved",
          force: false,
        });
      } catch {
        // Best-effort; draft write already succeeded.
      }
      return {
        ok: true,
        via: "backend_api",
        operation,
        encounterId: String(args.encounterId),
        noteId: noteId == null ? null : String(noteId),
        status: "Draft",
        signed: false,
        message:
          operation === "update"
            ? `Updated unsigned draft note for encounter ${args.encounterId}. Refresh NoteEditor to view it.`
            : `Created unsigned draft note for encounter ${args.encounterId}. Refresh NoteEditor to view it.`,
        refresh: {
          type: "clinical_note_draft_saved",
          encounterId: String(args.encounterId),
          noteId: noteId == null ? null : String(noteId),
          patientId: String(clinicalContext.patientId),
          status: "Draft",
        },
        backend: api?.data || null,
      };
    },

    // Offline/unit fallback only (CHATBOT_WRITE_VIA_BACKEND=0)
    async execute({ args, clinicalContext, pool }) {
      const result = await commitClinicalNoteDraftLocal(pool, clinicalContext, args);
      try {
        const { schedulePatientBm25Refresh } = require("../../bm25/clinicalBm25Indexer");
        schedulePatientBm25Refresh(pool, clinicalContext, {
          reason: "clinical_note_draft_saved",
          force: false,
        });
      } catch {
        // Best-effort; draft write already succeeded.
      }
      return result;
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureSaveClinicalNoteDraftMethod,
};
