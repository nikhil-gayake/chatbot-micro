// =====================================================
// Backend API method: POST /notes/sticky-note (Pending only)
// =====================================================
// Generate IMC Consult Sticky Note → preview → confirm → Pend create.
// Mirrors StickyNoteModal handleSave (action=pend, is_autosave=false).

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
const {
  METHOD_NAME,
  NOTE_TYPE_IMC,
  detectSaveStickyNoteIntent,
  previewStickyNoteSave,
  applyStickyPendBackendArgs,
  resolveEncounterTargetForWrite,
} = require("../../actions/stickyNoteSaveAction");
const {
  collectClinicalFactsFromPromptAndHistory,
} = require("../../actions/clinicalNoteDraftAction");

function ensureSaveEncounterStickyNoteMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Save Pending Sticky Note",
    description:
      "Organize clinician-supplied clinical text into an IMC Consult Note and " +
      "CREATE it as a PENDING Sticky Note (source=sticky_note, action=pend, " +
      "note_type=imc_consult_note) on the selected encounter. " +
      "Examples: Generate IMC Consult Note; Create IMC Consult Note; " +
      "Prepare an IMC consultation note; Convert this into a consult note; " +
      "create a sticky note; save as Sticky Note. " +
      "Uses Sticky Note API (not save_encounter_clinical_note_draft). " +
      "NOT for sticky summarize-only, progress/SOAP draft, Finalize, or Addendum. " +
      "Backend: POST /notes/sticky-note { action: pend, is_autosave: false }.",
    backend: {
      method: "POST",
      path: "/notes/sticky-note",
      body: {
        encounter_id: "uuid",
        note_type: "string",
        specialty: "string?",
        dos: "string",
        raw_transcript: "string",
        action: "string",
        is_autosave: "boolean",
        created_by: "uuid?",
        location: "string?",
        author: "string?",
        practice: "string?",
        patient_name: "string?",
        patient_mrn: "string?",
        patient_fin: "string?",
        patient_dob: "string?",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectSaveStickyNoteIntent(prompt);
      if (!hit?.matched) return null;
      return {
        matched: true,
        payload: {
          noteType: NOTE_TYPE_IMC,
          wantsFinalize: hit.wantsFinalize,
        },
        confidence: 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask:
            "Select an encounter for this patient before I can create a Sticky Note. " +
            "Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        stickyText: {
          type: "string",
          ask: "Provide the clinical text for the Sticky Note.",
        },
        clinicalFacts: {
          type: "string",
          ask: "Paste clinical information to organize into the Sticky Note.",
        },
        specialty: { type: "string" },
        dos: { type: "string" },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (!next.clinicalFacts) {
        const facts = collectClinicalFactsFromPromptAndHistory(hint, history);
        if (facts && facts.length >= 40) next.clinicalFacts = facts;
      }

      if (!next.encounterId && clinicalContext?.encounterId) {
        next.encounterId = String(clinicalContext.encounterId);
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

      next.history =
        Array.isArray(history) && history.length
          ? history
          : Array.isArray(next.history)
            ? next.history
            : [];
      next.hintPrompt = hint || next.hintPrompt || "";
      next.note_type = NOTE_TYPE_IMC;
      return next;
    },

    async preview({ args, clinicalContext, pool, history }) {
      return previewStickyNoteSave(pool, clinicalContext, {
        ...args,
        clinicalFacts: args.clinicalFacts || "",
        hintPrompt: args.hintPrompt || args.clinicalFacts || "",
        history: args.history || history || [],
        stickyText: args.stickyText || "",
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool }) {
      // Re-validate ownership immediately before write
      await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId || args.encounter_id,
      );
      applyStickyPendBackendArgs(args, clinicalContext);
      if (!args.raw_transcript) {
        throw new Error("Sticky Note content missing after pend enforcement");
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
        null;
      return {
        ok: true,
        via: "backend_api",
        operation: "create",
        encounterId: String(args.encounter_id || args.encounterId),
        noteId: noteId == null ? null : String(noteId),
        status: "Draft",
        source: "sticky_note",
        action: "pend",
        message:
          `Created Pending Sticky Note (IMC Consult Note) for encounter ` +
          `${args.encounter_id || args.encounterId}. ` +
          `Open the Sticky Note modal or refresh to view it.`,
        refresh: {
          type: "sticky_note_saved",
          encounterId: String(args.encounter_id || args.encounterId),
          noteId: noteId == null ? null : String(noteId),
          patientId: String(clinicalContext.patientId),
          status: "Draft",
          source: "sticky_note",
        },
        backend: api?.data || null,
        summaryJobId: api?.data?.summaryJobId || null,
      };
    },

    // Offline/unit fallback only (CHATBOT_WRITE_VIA_BACKEND=0)
    async execute({ args, clinicalContext, pool }) {
      await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId || args.encounter_id,
      );
      applyStickyPendBackendArgs(args, clinicalContext);
      const noteId = `sticky-${args.encounter_id}`;
      if (pool?.notes instanceof Map) {
        pool.notes.set(noteId, {
          noteId,
          encounterId: String(args.encounter_id),
          source: "sticky_note",
          status: "Draft",
          action: "pend",
          sticky_note_text: args.raw_transcript,
          raw_transcript: args.raw_transcript,
          note_type: args.note_type,
          dos: args.dos,
        });
      }
      if (pool?.sessions instanceof Map) {
        pool.sessions.set(noteId, {
          id: `ts-${noteId}`,
          sticky_note_text: args.raw_transcript,
          raw_transcript: args.raw_transcript,
          note_id: noteId,
          encounter_id: String(args.encounter_id),
        });
      }
      return {
        ok: true,
        via: "local_execute",
        operation: "create",
        encounterId: String(args.encounter_id),
        noteId,
        status: "Draft",
        source: "sticky_note",
        action: "pend",
        message: `Created Pending Sticky Note for encounter ${args.encounter_id} (local).`,
        refresh: {
          type: "sticky_note_saved",
          encounterId: String(args.encounter_id),
          noteId,
          patientId: String(clinicalContext.patientId),
          status: "Draft",
          source: "sticky_note",
        },
      };
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureSaveEncounterStickyNoteMethod,
};
