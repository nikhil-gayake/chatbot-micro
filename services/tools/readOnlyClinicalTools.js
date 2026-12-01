// =====================================================
// READ-ONLY CLINICAL TOOLS
// =====================================================
// Gemini-callable tools. Identity/scope always from trusted ClinicalContext.

const {
  registerTool,
  getTool,
  listTools,
} = require("../toolRegistry");
const {
  assertPatientInPractice,
} = require("../authorizationService");
const {
  getLatestProgressNote,
  listProgressNotes,
  listClinicalNotes,
  clampLimit,
  DEFAULT_LIST_LIMIT,
  ELIGIBLE_STATUSES,
} = require("../progressNoteService");
const {
  resolveRequestedNoteFilter,
  formatEvidenceNote,
} = require("../clinicalNoteRetrieval");
const {
  listPatientEncounters,
  DEFAULT_LIST_LIMIT: ENCOUNTER_DEFAULT_LIMIT,
  MAX_LIST_LIMIT: ENCOUNTER_HARD_MAX,
  clampLimit: clampEncounterLimit,
} = require("../encounterService");
const {
  getDocumentedMedications,
  getDocumentedDiagnoses,
  DEFAULT_NOTE_SCAN,
} = require("../clinicalFactReader");
const {
  searchLexical,
  DEFAULT_TOP_K,
} = require("../bm25/clinicalBm25SearchService");
const { searchHybridCurrentSummaries } = require("../vector/clinicalHybridRagService");
const { chooseTopK, selectSemanticEvidence } = require("../vector/clinicalRagEvidenceSelector");
const { noteRetrieval } = require("../evidenceDiagnostics");
const { annotatePassageMentionContext } = require("../clinicalMentionContext");
const { getPatientData } = require("../sessionService");
const {
  fetchFullPatientData,
  chartMatchesAuthorizedContext,
} = require("../../utils/patientFetch");

const TOOL_RECENT_DEFAULT = 5;
const TOOL_RECENT_HARD_MAX = 10;
const SUMMARY_PREVIEW_MAX = 6000;
const MAX_RECENT_ENCOUNTERS = 8;
const MAX_NOTE_PREVIEWS = 5;

const EMPTY_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

/**
 * Serialize EvidenceRecord for Gemini without flattening channels.
 */
function evidencePayload(ev) {
  if (!ev) return null;
  return {
    evidenceId: ev.evidenceId,
    evidenceType: ev.evidenceType,
    noteId: ev.noteId,
    encounterId: ev.encounterId,
    noteType: ev.noteType,
    specialty: ev.specialty,
    noteStatus: ev.noteStatus,
    dateOfService: ev.dateOfService,
    updatedAt: ev.updatedAt,
    sourceType: ev.sourceType,
    originalTranscript: ev.originalTranscript,
    generatedSummary: ev.generatedSummary,
    originalDeleted: ev.originalDeleted,
    summaryDeleted: ev.summaryDeleted,
    encounterSigned: ev.encounterSigned,
    transcriptionSessionId: ev.transcriptionSessionId,
    // Trusted scope from EvidenceRecord (backend-authored)
    patientId: ev.patientId,
    practiceId: ev.practiceId,
  };
}

/**
 * Bounded chart projection — not unrestricted full-chart dump.
 * Does not invent missing clinical information.
 */
function projectBoundedClinicalSummary(patientData, clinicalContext) {
  const patient = patientData?.patient || {};
  const encounters = Array.isArray(patientData?.encounters)
    ? patientData.encounters
    : [];
  const notes = Array.isArray(patientData?.notes) ? patientData.notes : [];

  return {
    source: "authorized_patient_chart_projection",
    scope: {
      patientId: clinicalContext.patientId,
      practiceId: clinicalContext.practiceId,
      epoch: clinicalContext.epoch,
    },
    demographics: {
      id: patient.id || clinicalContext.patientId,
      firstName: patient.first_name || null,
      lastName: patient.last_name || null,
      dob: patient.dob || patient.date_of_birth || null,
      gender: patient.gender || patient.sex || null,
      mrn: patient.mrn || null,
    },
    encounterCount: encounters.length,
    recentEncounters: encounters.slice(0, MAX_RECENT_ENCOUNTERS).map((e) => ({
      id: e.id || null,
      dateOfService: e.date_of_service || e.dateOfService || null,
      location: e.location_name || e.location || null,
      visitStatus: e.visit_status || e.visitStatus || null,
      visitType: e.visit_type || e.visitType || null,
    })),
    noteCount: notes.length,
    recentNotePreviews: notes.slice(0, MAX_NOTE_PREVIEWS).map((n) => ({
      encounterId: n.encounter_id || null,
      dateOfService: n.date_of_service || null,
      location: n.location_name || null,
      summaryPreview: String(n.summarized_text || "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 800) || null,
      hasTranscript: Boolean(n.raw_transcript),
    })),
    compressedSummaryPreview: String(patientData?.compressedSummary || "")
      .slice(0, SUMMARY_PREVIEW_MAX),
    limitations: [
      "Bounded projection — not the full raw chart",
      "Missing fields mean not present in retrieved records",
      "Use get_latest_progress_note or get_recent_progress_notes for structured note evidence",
    ],
  };
}

async function loadAuthorizedChartForTool(pool, clinicalContext, authorizedPatientData) {
  await assertPatientInPractice(
    pool,
    clinicalContext.patientId,
    clinicalContext.practiceId,
  );

  if (chartMatchesAuthorizedContext(authorizedPatientData, clinicalContext)) {
    return authorizedPatientData;
  }

  let patientData = await getPatientData(
    clinicalContext.practiceId,
    clinicalContext.patientId,
  );

  if (!chartMatchesAuthorizedContext(patientData, clinicalContext)) {
    patientData = await fetchFullPatientData(
      pool,
      clinicalContext.patientId,
      clinicalContext.practiceId,
    );
  }

  return patientData;
}

function ensureRegistered() {
  if (
    getTool("get_latest_progress_note") &&
    getTool("get_clinical_note") &&
    getTool("get_patient_encounters") &&
    getTool("get_documented_medications") &&
    getTool("get_documented_diagnoses") &&
    getTool("search_clinical_notes_keyword")
  ) {
    return;
  }

  if (!getTool("get_clinical_note")) {
    registerTool({
      name: "get_clinical_note",
      description:
        "Retrieve a stored clinical note for the active authorized patient by note type. " +
        "Supports IMC consult notes, consultation notes, SOAP, progress notes, H&P, discharge, " +
        "or the latest clinical note of any type. Returns original transcript and generated summary separately. " +
        "Use for 'give me IMC consult note', 'show clinical note', 'latest progress note'. " +
        "Does not invent note content. Prefer this over progress-note-only tools when the type is not progress_note.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "The clinician's note request text (e.g. 'IMC consult note', 'progress note', 'clinical note').",
          },
          includeDraft: {
            type: "boolean",
            description: "When true (default), include Draft notes as well as Final/Signed.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      validate(args) {
        if (!String(args.query || "").trim()) {
          throw new Error("query is required");
        }
      },
      async execute({ args, clinicalContext, pool }) {
        const filter = resolveRequestedNoteFilter(args.query);
        const encounterId = clinicalContext.encounterId
          ? String(clinicalContext.encounterId)
          : null;
        if (!encounterId) {
          return {
            found: false,
            label: filter.label,
            noteTypes: filter.noteTypes,
            evidence: [],
            message:
              "No encounter is selected. Select an encounter for this patient, then ask for the clinical note again.",
          };
        }
        const includeDraft = args.includeDraft !== false;
        const notes = await listClinicalNotes(pool, clinicalContext, {
          includeDraft,
          statuses: includeDraft
            ? [...ELIGIBLE_STATUSES, "Draft"]
            : ELIGIBLE_STATUSES,
          noteTypes: filter.noteTypes,
          anyNoteType: filter.anyNoteType,
          encounterId,
          limit: 5,
        });
        if (!notes.length) {
          return {
            found: false,
            label: filter.label,
            noteTypes: filter.noteTypes,
            evidence: [],
            message: filter.anyNoteType
              ? "No saved clinical note was found for the selected encounter."
              : `No matching saved ${filter.label} was found for the selected encounter.`,
          };
        }
        if (notes.length > 1) {
          return {
            found: true,
            multiple: true,
            label: filter.label,
            noteTypes: filter.noteTypes,
            count: notes.length,
            evidence: notes.map(evidencePayload),
            message:
              `Found ${notes.length} saved notes for the selected encounter. ` +
              `Ask which note type to return (do not invent content).`,
          };
        }
        return {
          found: true,
          label: filter.label,
          noteTypes: filter.noteTypes,
          count: 1,
          evidence: notes.map(evidencePayload),
          formattedNote: formatEvidenceNote(notes[0], filter),
        };
      },
    });
  }

  if (!getTool("get_patient_encounters")) {
    registerTool({
      name: "get_patient_encounters",
      description:
        "Retrieve a bounded list of clinical encounters (visits) for the active authorized patient, " +
        "newest first. Use for encounter list, visit history, or previous visits. " +
        "Returns EMR encounter metadata only — not tabletop/RPG encounters.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            description: `Max encounters to return (default ${ENCOUNTER_DEFAULT_LIMIT}, max ${ENCOUNTER_HARD_MAX}).`,
          },
        },
        additionalProperties: false,
      },
      validate(args) {
        if (args.limit !== undefined && !Number.isFinite(Number(args.limit))) {
          throw new Error("limit must be a number");
        }
      },
      async execute({ args, clinicalContext, pool }) {
        const limit = clampEncounterLimit(
          args.limit != null ? Number(args.limit) : ENCOUNTER_DEFAULT_LIMIT,
          ENCOUNTER_DEFAULT_LIMIT,
        );
        const encounters = await listPatientEncounters(pool, clinicalContext, {
          limit,
        });
        return {
          found: encounters.length > 0,
          limit,
          count: encounters.length,
          encounters,
          message:
            encounters.length === 0
              ? "No encounters were found in the retrieved records for this patient."
              : undefined,
        };
      },
    });
  }

  if (!getTool("get_latest_progress_note")) {
  registerTool({
    name: "get_latest_progress_note",
    description:
      "Retrieve the latest eligible progress note for the active authorized patient. " +
      "Returns structured evidence with original transcript and generated summary kept separate. " +
      "Use when the doctor asks about the most recent note, latest visit documentation, or current status from notes.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: {
        signedOnly: {
          type: "boolean",
          description:
            "When true, only notes on encounters with signed notes are returned.",
        },
      },
      additionalProperties: false,
    },
    validate(args) {
      if (
        args.signedOnly !== undefined &&
        typeof args.signedOnly !== "boolean"
      ) {
        throw new Error("signedOnly must be a boolean");
      }
    },
    async execute({ args, clinicalContext, pool }) {
      const note = await getLatestProgressNote(pool, clinicalContext, {
        signedOnly: Boolean(args.signedOnly),
      });
      if (!note) {
        return {
          found: false,
          evidence: null,
          message:
            "No eligible progress note was found in the retrieved records for this patient.",
        };
      }
      return {
        found: true,
        evidence: evidencePayload(note),
      };
    },
  });

  registerTool({
    name: "get_recent_progress_notes",
    description:
      "Retrieve a limited list of recent eligible progress notes for the active authorized patient, " +
      "ordered newest-first. Returns structured evidence records. " +
      "Use for trends across recent visits. Do not request more than needed.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: `Number of recent notes (default ${TOOL_RECENT_DEFAULT}, max ${TOOL_RECENT_HARD_MAX}).`,
        },
        signedOnly: {
          type: "boolean",
          description:
            "When true, only notes on encounters with signed notes are returned.",
        },
      },
      additionalProperties: false,
    },
    validate(args) {
      if (args.limit !== undefined && !Number.isFinite(Number(args.limit))) {
        throw new Error("limit must be a number");
      }
      if (
        args.signedOnly !== undefined &&
        typeof args.signedOnly !== "boolean"
      ) {
        throw new Error("signedOnly must be a boolean");
      }
    },
    async execute({ args, clinicalContext, pool }) {
      const limit = Math.min(
        clampLimit(
          args.limit != null ? Number(args.limit) : TOOL_RECENT_DEFAULT,
          TOOL_RECENT_DEFAULT,
        ),
        TOOL_RECENT_HARD_MAX,
      );
      const evidence = await listProgressNotes(pool, clinicalContext, {
        limit,
        signedOnly: Boolean(args.signedOnly),
      });
      return {
        found: evidence.length > 0,
        limit,
        count: evidence.length,
        evidence: evidence.map(evidencePayload),
        message:
          evidence.length === 0
            ? "No eligible progress notes were found in the retrieved records for this patient."
            : undefined,
      };
    },
  });

  registerTool({
    name: "get_patient_clinical_summary",
    description:
      "Retrieve a concise, authorized clinical summary projection for the active patient " +
      "(demographics, recent encounters, note previews, compressed summary excerpt). " +
      "Not a full unrestricted chart dump. Prefer progress-note tools when specific note evidence is needed.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: EMPTY_SCHEMA,
    validate() {},
    async execute({ clinicalContext, pool, authorizedPatientData }) {
      const patientData = await loadAuthorizedChartForTool(
        pool,
        clinicalContext,
        authorizedPatientData,
      );
      if (!patientData) {
        return {
          found: false,
          summary: null,
          message:
            "No clinical summary was available in the retrieved records for this patient.",
        };
      }
      return {
        found: true,
        summary: projectBoundedClinicalSummary(patientData, clinicalContext),
      };
    },
  });
  }

  if (!getTool("get_documented_medications")) {
    registerTool({
      name: "get_documented_medications",
      description:
        "Extract medication lines documented in recent authorized progress notes " +
        "(Medications / Current Medications sections). Returns source-linked items only. " +
        "If no medication section is present, reports not found — never invents drugs.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: {
          noteLimit: {
            type: "integer",
            description: `How many recent notes to scan (default ${DEFAULT_NOTE_SCAN}).`,
          },
        },
        additionalProperties: false,
      },
      validate(args) {
        if (
          args.noteLimit !== undefined &&
          !Number.isFinite(Number(args.noteLimit))
        ) {
          throw new Error("noteLimit must be a number");
        }
      },
      async execute({ args, clinicalContext, pool }) {
        return getDocumentedMedications(pool, clinicalContext, {
          noteLimit: args.noteLimit != null ? Number(args.noteLimit) : undefined,
        });
      },
    });
  }

  if (!getTool("get_documented_diagnoses")) {
    registerTool({
      name: "get_documented_diagnoses",
      description:
        "Extract diagnosis / assessment lines documented in recent authorized progress notes. " +
        "Returns source-linked items only. If no assessment section is present, reports not found. " +
        "Does not cover denials, family history, or incidental mentions outside assessment sections — " +
        "also call search_clinical_notes_keyword for those before affirming a present diagnosis.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: {
          noteLimit: {
            type: "integer",
            description: `How many recent notes to scan (default ${DEFAULT_NOTE_SCAN}).`,
          },
        },
        additionalProperties: false,
      },
      validate(args) {
        if (
          args.noteLimit !== undefined &&
          !Number.isFinite(Number(args.noteLimit))
        ) {
          throw new Error("noteLimit must be a number");
        }
      },
      async execute({ args, clinicalContext, pool }) {
        return getDocumentedDiagnoses(pool, clinicalContext, {
          noteLimit: args.noteLimit != null ? Number(args.noteLimit) : undefined,
        });
      },
    });
  }

  if (!getTool("search_clinical_notes_keyword")) {
    registerTool({
      name: "search_clinical_notes_keyword",
      description:
        "Keyword search (Okapi BM25) over recent authorized progress-note passages for the active patient. " +
        "Use for historical clinical terms, symptoms, or phrases that may appear across notes. " +
        "Returns ranked passages with note/evidence source IDs and mentionContext hints. " +
        "A keyword or search-token match is a mention, not a confirmed diagnosis. " +
        "Does not invent matches.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Clinical keyword or short phrase to search.",
          },
          topK: {
            type: "integer",
            description: `Max ranked passages (default ${DEFAULT_TOP_K}).`,
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      validate(args) {
        if (!String(args.query || "").trim()) {
          throw new Error("query is required");
        }
        if (args.topK !== undefined && !Number.isFinite(Number(args.topK))) {
          throw new Error("topK must be a number");
        }
      },
      async execute({ args, clinicalContext, pool }) {
        return searchLexical(pool, clinicalContext, args.query, {
          topK: args.topK != null ? Number(args.topK) : undefined,
        });
      },
    });
  }

  if (process.env.CLINICAL_VECTOR_ENABLED === "true" &&
      !getTool("search_clinical_summaries_hybrid")) {
    registerTool({
      name: "search_clinical_summaries_hybrid",
      description:
        "Hybrid meaning and keyword search over saved clinical note summaries for the selected patient. " +
        "Use for historical chart questions phrased differently from the note. " +
        "Each result is a dated note-summary passage, not a current structured medication or allergy record. " +
        "Returns only passages rechecked against the current source.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Clinical concept to find in saved note summaries." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      validate(args) {
        if (!String(args.query || "").trim()) throw new Error("query is required");
      },
      async execute({ args, clinicalContext, pool }) {
        const topK = chooseTopK(args.query);
        const evidence = await searchHybridCurrentSummaries(pool, clinicalContext, args.query, {
          limit: Math.min(topK * 3, 30),
        });
        const selected = selectSemanticEvidence(evidence, args.query);
        const passages = selected.passages.map((item) =>
          annotatePassageMentionContext(item, args.query),
        );
        noteRetrieval({
          method: "hybrid_rrf",
          candidates: Array.isArray(evidence) ? evidence.length : 0,
          accepted: passages.length,
        });
        return {
          found: passages.length > 0,
          source: "saved_clinical_note_summary_hybrid",
          requestedK: selected.k,
          candidateCount: selected.candidateCount,
          passages,
          evidenceInterpretation:
            "mentionContext labels how the query term appears in the original passage text. " +
            "They are interpretation hints, not structured diagnoses.",
        };
      },
    });
  }
}

// Register on require
ensureRegistered();

module.exports = {
  ensureRegistered,
  projectBoundedClinicalSummary,
  evidencePayload,
  TOOL_RECENT_DEFAULT,
  TOOL_RECENT_HARD_MAX,
  SUMMARY_PREVIEW_MAX,
  ENCOUNTER_DEFAULT_LIMIT,
  ENCOUNTER_HARD_MAX,
  listRegisteredToolNames: () => listTools().map((t) => t.name),
  DEFAULT_LIST_LIMIT,
};
