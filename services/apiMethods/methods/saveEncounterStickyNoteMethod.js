// =====================================================
// Backend API method: Sticky Note Pend/Save
// =====================================================
// Preview → confirm → StickyNoteModal handleSave:
//   create → POST /notes/sticky-note
//   update → PUT  /notes/sticky-note/:id
// Always action=pend, is_autosave=false.

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
const {
  METHOD_NAME,
  detectSaveStickyNoteIntent,
  previewStickyNoteSave,
  applyStickyPendBackendArgs,
  resolveEncounterTargetForWrite,
  resolveStickyNoteType,
  stickyNoteTypeAskMessage,
} = require("../../actions/stickyNoteSaveAction");
const {
  collectClinicalFactsFromPromptAndHistory,
} = require("../../actions/clinicalNoteDraftAction");
const { getStickyNoteForEncounter } = require("../../stickyNoteService");

const STICKY_PEND_BODY = {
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
};

function ensureSaveEncounterStickyNoteMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Save Pending Sticky Note",
    description:
      "Pend/Save clinician-supplied clinical text as a Sticky Note " +
      "(source=sticky_note, action=pend, is_autosave=false) on the selected " +
      "encounter — same as StickyNoteModal Pend/Save. Creates via POST or " +
      "updates an existing Draft sticky via PUT. Text goes to raw_transcript; " +
      "summary job fills summarized_text. Ask for note_type when not stated. " +
      "NOT for sticky summarize-only, progress/SOAP draft-only, Finalize, or Addendum.",
    backend: {
      method: "POST",
      path: "/notes/sticky-note",
      body: STICKY_PEND_BODY,
    },
    resolveBackend(args) {
      const id = String(args?.id || args?.stickyNoteId || "").trim();
      if (id) {
        return {
          method: "PUT",
          path: "/notes/sticky-note/:id",
          body: STICKY_PEND_BODY,
        };
      }
      return null;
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
      const noteType = resolveStickyNoteType({ prompt, hit });
      return {
        matched: true,
        payload: {
          ...(noteType ? { noteType, note_type: noteType } : {}),
          wantsFinalize: hit.wantsFinalize,
        },
        confidence: 0.94,
      };
    },

    payloadSchema: {
      required: ["encounterId", "noteType"],
      properties: {
        encounterId: {
          type: "uuid",
          ask:
            "Select an encounter for this patient before I can create a Sticky Note. " +
            "Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        noteType: {
          type: "string",
          ask: stickyNoteTypeAskMessage(),
        },
        stickyText: {
          type: "string",
          ask: "Provide the clinical text to add via Sticky Note (goes to raw / original).",
        },
        clinicalFacts: {
          type: "string",
          ask:
            "Paste the clinical text to add. It will be appended to the encounter " +
            "raw / original note; summarization fills the summarized column.",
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

      // Prefer note_type already on an existing Draft sticky (Pend/Save update)
      if ((!next.noteType && !next.note_type) && next.encounterId && pool) {
        try {
          const sticky = await getStickyNoteForEncounter(
            pool,
            clinicalContext,
            next.encounterId,
          );
          if (sticky?.note_type || sticky?.noteType) {
            next.noteType = sticky.note_type || sticky.noteType;
            next.note_type = next.noteType;
            if (sticky.noteId) {
              next.stickyNoteId = String(sticky.noteId);
              next.id = String(sticky.noteId);
            }
          }
        } catch {
          /* ask via schema if unresolved */
        }
      }

      const hit = detectSaveStickyNoteIntent(hint);
      const noteType = resolveStickyNoteType({
        args: next,
        prompt: hint,
        hit,
      });
      if (noteType) {
        next.noteType = noteType;
        next.note_type = noteType;
      } else {
        delete next.noteType;
        delete next.note_type;
      }
      return next;
    },

    async preview({ args, clinicalContext, pool, history }) {
      return previewStickyNoteSave(pool, clinicalContext, {
        ...args,
        clinicalFacts: args.clinicalFacts || "",
        hintPrompt: args.hintPrompt || args.clinicalFacts || "",
        history: args.history || history || [],
        stickyText: args.stickyText || "",
        noteType: args.noteType || args.note_type || "",
        note_type: args.note_type || args.noteType || "",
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

    async afterBackendExecute({ args, clinicalContext, pool, api, authToken }) {
      const note =
        api?.data?.data ||
        api?.data?.note ||
        api?.data ||
        null;
      const noteId =
        note?.id ||
        note?.note_id ||
        args.id ||
        args.stickyNoteId ||
        null;
      const operation =
        args.operation === "update" || args.id || args.stickyNoteId
          ? "update"
          : "create";
      const verb = operation === "update" ? "Pend/Saved" : "Created";

      // Prefer the summary job already enqueued by sticky Pend/Save (Job N).
      // Only fall back to MAIN note trigger_summary when sticky returned no job —
      // avoids duplicate POST+PUT summary jobs for unchanged content.
      let summaryJobId =
        api?.data?.summaryJobId ??
        api?.data?.data?.summaryJobId ??
        null;
      let summaryFallback = null;
      if (!summaryJobId && pool && authToken) {
        try {
          const {
            getMainClinicalNoteForEncounter,
          } = require("../../clinicalNoteSourceService");
          const {
            invokeRegisteredBackendMethod,
          } = require("../../backendApiClient");
          const {
            formatDosForNotesApi,
          } = require("../../actions/clinicalNoteDraftAction");
          const main = await getMainClinicalNoteForEncounter(
            pool,
            clinicalContext,
            args.encounter_id || args.encounterId,
          );
          const mainRaw =
            main?.rawTranscriptHtml ||
            main?.raw_transcript ||
            main?.rawTranscript ||
            "";
          if (main?.noteId && String(mainRaw).trim()) {
            const forced = await invokeRegisteredBackendMethod(
              {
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
                  is_finalize: "boolean",
                  is_autosave: "boolean",
                  trigger_summary: "boolean",
                  edited_section: "string",
                },
              },
              {
                id: String(main.noteId),
                encounter_id: String(args.encounter_id || args.encounterId),
                note_type:
                  args.note_type ||
                  main.noteType ||
                  main.note_type ||
                  "progress_note",
                specialty:
                  args.specialty || main.specialty || "General Medicine",
                dos: formatDosForNotesApi(args.dos || main.dos),
                transcription_source: "manual",
                status: "Draft",
                raw_transcript: mainRaw,
                is_finalize: false,
                is_autosave: false,
                trigger_summary: true,
                edited_section: "original",
              },
              authToken,
            );
            const forcedJob =
              forced?.data?.summaryJobId ??
              forced?.data?.data?.summaryJobId ??
              null;
            if (forcedJob) summaryJobId = forcedJob;
            summaryFallback = forcedJob
              ? "main_note_trigger_summary"
              : "main_note_trigger_summary_no_job";
          } else {
            summaryFallback = "main_note_missing_or_empty_raw";
          }
        } catch (err) {
          summaryFallback = `fallback_failed:${err?.message || "error"}`;
        }
      } else if (summaryJobId) {
        summaryFallback = "sticky_api_summary_job";
      }

      return {
        ok: true,
        via: "backend_api",
        operation,
        encounterId: String(args.encounter_id || args.encounterId),
        noteId: noteId == null ? null : String(noteId),
        status: "Draft",
        source: "sticky_note",
        action: "pend",
        message:
          `${verb} Sticky Note for encounter ` +
          `${args.encounter_id || args.encounterId} (action=pend` +
          `${summaryJobId ? `, summaryJob=${summaryJobId}` : ", summary pending"}). ` +
          `Refresh Note Editor for raw + summarized columns.`,
        refresh: {
          type: "sticky_note_saved",
          encounterId: String(args.encounter_id || args.encounterId),
          noteId: noteId == null ? null : String(noteId),
          patientId: String(clinicalContext.patientId),
          status: "Draft",
          source: "sticky_note",
          noteType: args.note_type || args.noteType || null,
          // Frontend polls this job; Notes Builder 409 → existing mismatch card
          summaryJobId: summaryJobId || null,
          stickyNoteSaved: true,
        },
        backend: api?.data || null,
        summaryJobId: summaryJobId || null,
        summaryFallback,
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
      const isUpdate = Boolean(args.id || args.stickyNoteId);
      const noteId = isUpdate
        ? String(args.id || args.stickyNoteId)
        : `sticky-${args.encounter_id}`;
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
      const verb = isUpdate ? "Pend/Saved" : "Created";
      return {
        ok: true,
        via: "local_execute",
        operation: isUpdate ? "update" : "create",
        encounterId: String(args.encounter_id),
        noteId,
        status: "Draft",
        source: "sticky_note",
        action: "pend",
        message: `${verb} Sticky Note for encounter ${args.encounter_id} (local, action=pend).`,
        refresh: {
          type: "sticky_note_saved",
          encounterId: String(args.encounter_id),
          noteId,
          patientId: String(clinicalContext.patientId),
          status: "Draft",
          source: "sticky_note",
          noteType: args.note_type || null,
          summaryJobId: null,
          stickyNoteSaved: true,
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
