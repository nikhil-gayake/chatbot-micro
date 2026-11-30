// Synthetic clinical backend for Phase 10 live Gemini evaluation.
// Registers fixture-backed read-only tools. Does not write to the database.

const { createHash } = require("node:crypto");
const {
  clearRegistryForTests,
  registerTool,
  listTools,
} = require("../../services/toolRegistry");
const { ensureRegistered } = require("../../services/tools/readOnlyClinicalTools");
const { passagesFromEvidence } = require("../../services/bm25/clinicalPassageExtractor");
const { rankPassages } = require("../../services/bm25/clinicalBm25SearchService");
const { annotatePassageMentionContext } = require("../../services/clinicalMentionContext");
const {
  extractSectionItems,
  MEDICATION_SECTION_RE,
  DIAGNOSIS_SECTION_RE,
  looksLikeMedicationLine,
  looksLikeDiagnosisLine,
} = require("../../services/clinicalFactReader");
const summaryRag = require("../../services/vector/clinicalSummaryRagService");

const originalSummariesStillCurrent = summaryRag.summariesStillCurrent;

let activeNotes = [];
let sqlCount = 0;

function fingerprintNotes(notes) {
  const rows = (notes || []).map((note) => ({
    noteId: note.noteId,
    dateOfService: note.dateOfService || "",
    status: note.noteStatus || "Final",
    textHash: createHash("sha256")
      .update(String(note.originalTranscript || note.passageText || ""))
      .digest("hex")
      .slice(0, 16),
  }));
  rows.sort((a, b) => a.noteId.localeCompare(b.noteId));
  return {
    noteCount: rows.length,
    shapeHash: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
    rows,
  };
}

function toEvidenceNote(raw, index, scope = {}) {
  const noteId = raw.noteId || `note-synth-${index + 1}`;
  return {
    noteId,
    encounterId: raw.encounterId || `enc-${noteId}`,
    evidenceId: raw.evidenceId || `clinical_note:${noteId}`,
    noteStatus: raw.noteStatus || "Final",
    noteType: "progress_note",
    dateOfService: raw.dateOfService || "2026-01-15",
    originalTranscript: raw.passageText || raw.originalTranscript || "",
    generatedSummary: raw.generatedSummary || "",
    transcriptionSessionId: raw.transcriptionSessionId || `ts-${noteId}`,
    sourceType: "progress_note",
    patientId: scope.patientId || raw.patientId || null,
    practiceId: scope.practiceId || raw.practiceId || null,
  };
}

function noteText(note) {
  return `${note.generatedSummary || ""}\n${note.originalTranscript || ""}`.trim();
}

function sourceRef(note) {
  return {
    evidenceId: note.evidenceId || null,
    noteId: note.noteId || null,
    encounterId: note.encounterId || null,
    dateOfService: note.dateOfService || null,
    noteStatus: note.noteStatus || null,
    sourceType: note.sourceType || null,
  };
}

function extractFacts(sectionRe, lineFilter, factType) {
  const items = [];
  const seen = new Set();
  for (const note of activeNotes) {
    const lines = extractSectionItems(noteText(note), sectionRe, lineFilter);
    for (const line of lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ text: line, factType, ...sourceRef(note) });
    }
  }
  return items;
}

function registerSyntheticTools() {
  clearRegistryForTests();

  registerTool({
    name: "get_latest_progress_note",
    description: "Retrieve the latest eligible progress note for the active patient.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: { type: "object", properties: {}, additionalProperties: false },
    validate() {},
    async execute() {
      const note = activeNotes[0] || null;
      return {
        found: Boolean(note),
        evidence: note || null,
        message: note ? undefined : "No eligible progress notes were found.",
      };
    },
  });

  registerTool({
    name: "get_recent_progress_notes",
    description: "Retrieve recent eligible progress notes for the active patient.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: { limit: { type: "integer" }, signedOnly: { type: "boolean" } },
      additionalProperties: false,
    },
    validate() {},
    async execute({ args }) {
      const limit = Math.min(Number(args.limit) || 10, 20);
      const evidence = activeNotes.slice(0, limit);
      return { found: evidence.length > 0, limit, count: evidence.length, evidence };
    },
  });

  registerTool({
    name: "get_patient_encounters",
    description: "List recent encounters for the active patient.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: { limit: { type: "integer" } },
      additionalProperties: false,
    },
    validate() {},
    async execute() {
      const encounters = activeNotes.map((note) => ({
        encounterId: note.encounterId,
        dateOfService: note.dateOfService,
        noteId: note.noteId,
      }));
      return { found: encounters.length > 0, encounters };
    },
  });

  registerTool({
    name: "get_patient_clinical_summary",
    description: "Retrieve a bounded clinical summary projection for the active patient.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: { type: "object", properties: {}, additionalProperties: false },
    validate() {},
    async execute({ clinicalContext }) {
      return {
        found: activeNotes.length > 0,
        summary: {
          patientId: clinicalContext.patientId,
          practiceId: clinicalContext.practiceId,
          noteCount: activeNotes.length,
          recentNoteIds: activeNotes.map((note) => note.noteId),
        },
      };
    },
  });

  registerTool({
    name: "get_documented_medications",
    description: "Extract medication lines from recent authorized progress notes.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: { noteLimit: { type: "integer" } },
      additionalProperties: false,
    },
    validate() {},
    async execute() {
      const items = extractFacts(MEDICATION_SECTION_RE, looksLikeMedicationLine, "medication");
      return {
        found: items.length > 0,
        scannedNotes: activeNotes.length,
        count: items.length,
        items,
        message: items.length ? undefined : "No medication section was found in the retrieved progress notes.",
      };
    },
  });

  registerTool({
    name: "get_documented_diagnoses",
    description:
      "Extract diagnosis / assessment lines documented in recent authorized progress notes. " +
      "Does not cover denials, family history, or incidental mentions outside assessment sections — " +
      "also call search_clinical_notes_keyword before affirming a present diagnosis.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: { noteLimit: { type: "integer" } },
      additionalProperties: false,
    },
    validate() {},
    async execute() {
      const items = extractFacts(DIAGNOSIS_SECTION_RE, looksLikeDiagnosisLine, "diagnosis");
      return {
        found: items.length > 0,
        scannedNotes: activeNotes.length,
        count: items.length,
        items,
        message: items.length ? undefined : "No assessment/diagnosis section was found in the retrieved progress notes.",
      };
    },
  });

  registerTool({
    name: "search_clinical_notes_keyword",
    description:
      "Keyword search over authorized progress-note passages. " +
      "Returns ranked passages with note/evidence source IDs and mentionContext hints. " +
      "A keyword or search-token match is a mention, not a confirmed diagnosis.",
    riskLevel: "R0",
    writeCapable: false,
    requiresPatient: true,
    requiresPractice: true,
    parametersJsonSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        topK: { type: "integer" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    validate(args) {
      if (!String(args.query || "").trim()) throw new Error("query is required");
    },
    async execute({ args, clinicalContext }) {
      const passages = activeNotes.flatMap((note) =>
        passagesFromEvidence(note, {
          patientId: clinicalContext.patientId,
          practiceId: clinicalContext.practiceId,
        }),
      );
      if (!passages.length) {
        return {
          found: false,
          results: [],
          scannedNotes: activeNotes.length,
          passageCount: 0,
          algorithm: "okapi_bm25",
          source: "synthetic_live",
          message: "No eligible progress notes were retrieved for keyword search.",
        };
      }
      const ranked = rankPassages(args.query, passages, { topK: args.topK });
      return {
        found: ranked.length > 0,
        results: ranked.map((item) => annotatePassageMentionContext(item, args.query)),
        scannedNotes: activeNotes.length,
        passageCount: passages.length,
        algorithm: "okapi_bm25",
        source: "synthetic_live",
        evidenceInterpretation:
          "mentionContext labels how the query term appears in the original passage text. " +
          "They are interpretation hints, not structured diagnoses.",
      };
    },
  });

  if (process.env.CLINICAL_VECTOR_ENABLED === "true") {
    registerTool({
      name: "search_clinical_summaries_hybrid",
      description:
        "Hybrid search over saved clinical note summaries. " +
        "mentionContext labels are interpretation hints, not structured diagnoses.",
      riskLevel: "R0",
      writeCapable: false,
      requiresPatient: true,
      requiresPractice: true,
      parametersJsonSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      validate(args) {
        if (!String(args.query || "").trim()) throw new Error("query is required");
      },
      async execute() {
        // Synthetic fixtures are raw-transcript backed; summary hybrid returns empty.
        return {
          found: false,
          source: "saved_clinical_note_summary_hybrid",
          requestedK: 5,
          candidateCount: 0,
          passages: [],
          message:
            "No saved clinical note summaries matched. " +
            "Also call search_clinical_notes_keyword for raw progress-note text " +
            "(denials, family history, and incidental mentions may only appear there).",
          evidenceInterpretation:
            "mentionContext labels how the query term appears in the original passage text.",
        };
      },
    });
  }
}

function installSyntheticBackend(notes, scope = {}) {
  activeNotes = (notes || []).map((note, index) => toEvidenceNote(note, index, scope));
  sqlCount = 0;
  registerSyntheticTools();
  summaryRag.summariesStillCurrent = async () => true;
  return {
    notes: activeNotes,
    fingerprint: fingerprintNotes(activeNotes),
    toolNames: listTools().map((tool) => tool.name),
  };
}

function uninstallSyntheticBackend() {
  summaryRag.summariesStillCurrent = originalSummariesStillCurrent;
  clearRegistryForTests();
  ensureRegistered();
  activeNotes = [];
}

function getActiveNoteIds() {
  return activeNotes.map((note) => note.noteId);
}

function getSqlCount() {
  return sqlCount;
}

function createCountingPool() {
  return {
    execute: async () => {
      sqlCount += 1;
      throw new Error("synthetic_backend_unexpected_sql");
    },
  };
}

module.exports = {
  fingerprintNotes,
  toEvidenceNote,
  installSyntheticBackend,
  uninstallSyntheticBackend,
  getActiveNoteIds,
  getSqlCount,
  createCountingPool,
};
