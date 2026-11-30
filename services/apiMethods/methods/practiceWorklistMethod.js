// =====================================================
// Practice worklist reads (Phase 1 — READ ONLY)
// =====================================================

const { registerMethod, getMethod } = require("../methodRegistry");
const {
  detectPracticeWorklistIntent,
  getPracticeEncounterWorklist,
  getPracticeWorklistSummary,
  SEEN_FILTER,
  SIDELIST_FILTER,
  ASSIGNMENT_FILTER,
  NOTE_FILTER,
  WORKLIST_KIND,
  clampLimit,
  clampOffset,
} = require("../../practiceWorklistService");

const ENCOUNTER_METHOD = "get_practice_encounter_worklist";
const NOTE_METHOD = "get_practice_note_worklist";
const SUMMARY_METHOD = "get_practice_worklist_summary";

function payloadFromDetected(hit) {
  if (!hit) return {};
  return {
    dos: hit.dos || null,
    dateFrom: hit.dateFrom || null,
    dateTo: hit.dateTo || null,
    seen: hit.seen || SEEN_FILTER.ANY,
    sidelist: hit.sidelist || SIDELIST_FILTER.ANY,
    assignment: hit.assignment || ASSIGNMENT_FILTER.ANY,
    noteFilter: hit.noteFilter || NOTE_FILTER.ANY,
    mineOnly: Boolean(hit.mineOnly),
    otherPhysiciansOnly: Boolean(hit.otherPhysiciansOnly),
    physicianName: hit.physicianName || null,
    locationName: hit.locationName || null,
    search: hit.patientScopeRequired ? null : hit.search || null,
    patientId: hit.patientId || null,
    patientScopeRequired: Boolean(
      hit.patientScopeRequired || hit.patientId,
    ),
    limit: clampLimit(hit.limit),
    offset: clampOffset(hit.offset),
    countOnly: Boolean(hit.countOnly),
  };
}

function ensurePracticeWorklistMethods() {
  if (!getMethod(ENCOUNTER_METHOD)) {
    registerMethod({
      name: ENCOUNTER_METHOD,
      title: "Show practice encounter worklist",
      description:
        "List practice-scoped encounters without selecting a patient first. " +
        "Examples: show today's encounters; today encounters assigned to me; " +
        "my encounters today; my patients today; show my unseen encounters; " +
        "today's encounters assigned to another physician; " +
        "show unassigned encounters; show sidelisted encounters; " +
        "show encounters assigned to Dr. Smith; find encounter by MRN or patient name. " +
        "Read-only — does NOT mark seen, assign, sidelist, sign, or modify notes.",
      riskLevel: "R0",
      writeCapable: false,
      requiresConfirm: false,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectPracticeWorklistIntent(prompt);
        if (!hit) return null;
        if (hit.kind === WORKLIST_KIND.SUMMARY || hit.countOnly) return null;
        if (hit.kind === WORKLIST_KIND.NOTES) return null;
        return {
          matched: true,
          payload: payloadFromDetected(hit),
          confidence: 0.92,
        };
      },

      payloadSchema: {
        required: [],
        properties: {
          dos: { type: "string", ask: "Which date of service (YYYY-MM-DD)?" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          seen: { type: "string" },
          sidelist: { type: "string" },
          assignment: { type: "string" },
          noteFilter: { type: "string" },
          mineOnly: { type: "boolean" },
          otherPhysiciansOnly: { type: "boolean" },
          physicianName: { type: "string" },
          locationName: { type: "string" },
          locationId: { type: "uuid" },
          providerId: { type: "uuid" },
          search: { type: "string" },
          patientId: { type: "uuid" },
          patientScopeRequired: { type: "boolean" },
          limit: { type: "number" },
          offset: { type: "number" },
        },
      },

      async resolvePayload({ payload, clinicalContext }) {
        const next = { ...payload };
        const hint = String(next.hintPrompt || "").trim();
        if (hint) {
          const hit = detectPracticeWorklistIntent(hint);
          if (hit) {
            const detected = payloadFromDetected(hit);
            for (const [k, v] of Object.entries(detected)) {
              if (next[k] == null || next[k] === "") next[k] = v;
            }
          }
        }
        if (!next.dos && !next.dateFrom && !next.dateTo) {
          // Default "today" only when the prompt implied today; otherwise leave open
        }
        if (next.patientScopeRequired || next.patientId) {
          next.patientScopeRequired = true;
          next.search = null;
          if (!next.patientId && clinicalContext?.patientId) {
            next.patientId = String(clinicalContext.patientId);
          }
        }
        next.limit = clampLimit(next.limit);
        next.offset = clampOffset(next.offset);
        delete next.hintPrompt;
        delete next.countOnly;
        return next;
      },

      async execute({ args, clinicalContext, pool }) {
        return getPracticeEncounterWorklist(pool, clinicalContext, args);
      },
    });
  }

  if (!getMethod(NOTE_METHOD)) {
    registerMethod({
      name: NOTE_METHOD,
      title: "Show practice note worklist",
      description:
        "List practice encounters filtered by note state without a selected patient. " +
        "Examples: show unsigned notes; show notes waiting for signature; " +
        "show encounters without clinical notes; how many notes are pending today. " +
        "Read-only — does NOT sign or modify notes. " +
        "Encounter signed flag (is_signed_notes) is distinct from clinical_notes.status Final.",
      riskLevel: "R0",
      writeCapable: false,
      requiresConfirm: false,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectPracticeWorklistIntent(prompt);
        if (!hit || hit.kind !== WORKLIST_KIND.NOTES) return null;
        return {
          matched: true,
          payload: payloadFromDetected(hit),
          confidence: 0.92,
        };
      },

      payloadSchema: {
        required: [],
        properties: {
          dos: { type: "string" },
          noteFilter: { type: "string" },
          seen: { type: "string" },
          sidelist: { type: "string" },
          mineOnly: { type: "boolean" },
          search: { type: "string" },
          limit: { type: "number" },
          offset: { type: "number" },
        },
      },

      async resolvePayload({ payload }) {
        const next = { ...payload };
        const hint = String(next.hintPrompt || "").trim();
        if (hint) {
          const hit = detectPracticeWorklistIntent(hint);
          if (hit) {
            const detected = payloadFromDetected(hit);
            for (const [k, v] of Object.entries(detected)) {
              if (next[k] == null || next[k] === "") next[k] = v;
            }
          }
        }
        if (!next.noteFilter || next.noteFilter === NOTE_FILTER.ANY) {
          next.noteFilter = NOTE_FILTER.UNSIGNED;
        }
        next.limit = clampLimit(next.limit);
        next.offset = clampOffset(next.offset);
        delete next.hintPrompt;
        return next;
      },

      async execute({ args, clinicalContext, pool }) {
        return getPracticeEncounterWorklist(pool, clinicalContext, {
          ...args,
          kind: WORKLIST_KIND.NOTES,
        });
      },
    });
  }

  if (!getMethod(SUMMARY_METHOD)) {
    registerMethod({
      name: SUMMARY_METHOD,
      title: "Practice worklist summary counts",
      description:
        "Return counts for practice worklist buckets (total, seen, unseen, sidelist, unassigned, pending notes) " +
        "without selecting a patient. Examples: how many encounters do I have today; how many unseen encounters. " +
        "Read-only.",
      riskLevel: "R0",
      writeCapable: false,
      requiresConfirm: false,
      requiresPatient: false,
      requiresPractice: true,
      chatRoutable: true,

      fastMatch(prompt) {
        const hit = detectPracticeWorklistIntent(prompt);
        if (!hit || !(hit.countOnly || hit.kind === WORKLIST_KIND.SUMMARY)) {
          return null;
        }
        return {
          matched: true,
          payload: payloadFromDetected(hit),
          confidence: 0.93,
        };
      },

      payloadSchema: {
        required: [],
        properties: {
          dos: { type: "string" },
          seen: { type: "string" },
          sidelist: { type: "string" },
          mineOnly: { type: "boolean" },
          search: { type: "string" },
        },
      },

      async resolvePayload({ payload }) {
        const next = { ...payload };
        const hint = String(next.hintPrompt || "").trim();
        if (hint) {
          const hit = detectPracticeWorklistIntent(hint);
          if (hit) {
            const detected = payloadFromDetected(hit);
            for (const [k, v] of Object.entries(detected)) {
              if (next[k] == null || next[k] === "") next[k] = v;
            }
          }
        }
        delete next.hintPrompt;
        return next;
      },

      async execute({ args, clinicalContext, pool }) {
        return getPracticeWorklistSummary(pool, clinicalContext, args);
      },
    });
  }

  return [ENCOUNTER_METHOD, NOTE_METHOD, SUMMARY_METHOD];
}

module.exports = {
  ENCOUNTER_METHOD,
  NOTE_METHOD,
  SUMMARY_METHOD,
  ensurePracticeWorklistMethods,
};
