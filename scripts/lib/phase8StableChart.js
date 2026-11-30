// Stable Phase 8 evaluation chart selection. Prefer explicit env ids.
// Never print patient or practice identifiers.

const { createHash } = require("node:crypto");

const DEFAULT_FINGERPRINT =
  "6e95651e06c1549a5034d1bf96768089b64ba300d0e7abcc33f7e866ab979a7a";

function chartFingerprint(notes) {
  const rows = (notes || []).map((note) => ({
    status: note.noteStatus || "",
    type: note.noteType || "",
    summaryLen: String(note.generatedSummary || "").length,
    rawLen: String(note.originalTranscript || "").length,
    summaryHash: createHash("sha256")
      .update(String(note.generatedSummary || ""))
      .digest("hex")
      .slice(0, 12),
    rawHash: createHash("sha256")
      .update(String(note.originalTranscript || ""))
      .digest("hex")
      .slice(0, 12),
  }));
  rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    noteCount: rows.length,
    summaryChars: rows.reduce((sum, row) => sum + row.summaryLen, 0),
    rawChars: rows.reduce((sum, row) => sum + row.rawLen, 0),
    shapeHash: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
  };
}

function expectedFingerprint() {
  return process.env.PHASE8_CHART_FINGERPRINT || DEFAULT_FINGERPRINT;
}

function assertFingerprint(notes) {
  const actual = chartFingerprint(notes);
  const expected = expectedFingerprint();
  if (actual.shapeHash !== expected) {
    const error = new Error("phase8_chart_fingerprint_mismatch");
    error.code = "PHASE8_FINGERPRINT_MISMATCH";
    error.meta = {
      expectedPrefix: expected.slice(0, 16),
      actualPrefix: actual.shapeHash.slice(0, 16),
      noteCount: actual.noteCount,
      summaryChars: actual.summaryChars,
      rawChars: actual.rawChars,
    };
    throw error;
  }
  return actual;
}

async function loadPhase8ChartIds(db) {
  const practiceId = process.env.PHASE8_PRACTICE_ID;
  const patientId = process.env.PHASE8_PATIENT_ID;
  if (practiceId && patientId) {
    return {
      practiceId,
      patientId,
      selection: "env",
    };
  }
  const [row] = await db.query(`
    WITH patients AS (
      SELECT e.patient_id, l.practice_id
        FROM public.encounters e
        JOIN public.locations l ON l.id = e.location_id
        JOIN public.clinical_notes cn ON cn.encounter_id = e.id
       WHERE COALESCE(e.is_delete, false) = false AND cn.status IN ('Final', 'Signed')
       GROUP BY e.patient_id, l.practice_id
      HAVING COUNT(DISTINCT cn.id) = 12
    )
    SELECT p.patient_id::text AS patient_id, p.practice_id::text AS practice_id
      FROM patients p
      JOIN public.encounters e ON e.patient_id = p.patient_id
      JOIN public.locations l ON l.id = e.location_id AND l.practice_id = p.practice_id
      JOIN public.clinical_notes cn ON cn.encounter_id = e.id AND cn.status IN ('Final', 'Signed')
      LEFT JOIN public.transcription_sessions ts ON ts.note_id = cn.id
     GROUP BY p.patient_id, p.practice_id
     ORDER BY SUM(LENGTH(COALESCE(ts.summarized_text, ''))) DESC,
              SUM(LENGTH(COALESCE(ts.raw_transcript, ''))) DESC,
              p.patient_id
     LIMIT 1
  `);
  if (!row) {
    throw new Error("phase8_chart_not_found");
  }
  return {
    practiceId: row.practice_id,
    patientId: row.patient_id,
    selection: "largest_summary_12_notes",
  };
}

module.exports = {
  DEFAULT_FINGERPRINT,
  chartFingerprint,
  expectedFingerprint,
  assertFingerprint,
  loadPhase8ChartIds,
};
