/**
 * Slice 02 Task 3 — Clinical BM25 baseline
 *
 * Usage:
 *   node scripts/test-clinical-bm25.js
 */

require("dotenv").config();

const {
  tokenizeClinicalText,
  scoreDocumentText,
  scoreOkapiBm25,
  termFrequencies,
  idf,
} = require("../services/bm25/clinicalBm25Scorer");
const {
  splitIntoPassages,
  passagesFromEvidence,
  SOURCE_TYPES,
} = require("../services/bm25/clinicalPassageExtractor");
const {
  rankPassages,
  searchLexical,
} = require("../services/bm25/clinicalBm25SearchService");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  clearRegistryForTests,
  executeTool,
  getTool,
} = require("../services/toolRegistry");
const {
  ensureRegistered,
} = require("../services/tools/readOnlyClinicalTools");
const {
  understandClinicalQuestion,
  CLINICAL_FOCUSES,
} = require("../services/clinicalQuestionUnderstanding");
const { evidenceFromProgressNoteRow } = require("../utils/evidenceRecord");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    ...overrides,
  });
}

function sampleNoteRow(overrides = {}) {
  return {
    note_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    encounter_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    note_type: "progress_note",
    specialty: "IM",
    dos: "2026-01-15",
    status: "Final",
    source: null,
    updated_at: "2026-01-16 10:00:00",
    created_at: "2026-01-15 09:00:00",
    patient_id: patientA,
    encounter_dos: "2026-01-15",
    is_signed_notes: false,
    practice_id: practiceA,
    transcription_session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    raw_transcript: "",
    summarized_text: `
HPI
Patient presents with productive cough and fever.

Medications:
- Lisinopril 10 mg daily

Assessment:
- Community acquired pneumonia
- Hypertension

Plan
Start azithromycin. Follow chest x-ray.
`,
    is_original_deleted: false,
    is_summary_deleted: false,
    ...overrides,
  };
}

function noteAwarePool({ authorizePatient = true, row = sampleNoteRow() } = {}) {
  return {
    async execute(sql) {
      const text = String(sql);
      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        return authorizePatient ? [[{ ok: 1 }]] : [[]];
      }
      if (text.includes("FROM public.clinical_notes cn")) {
        return [[row]];
      }
      return [[]];
    },
  };
}

async function main() {
  console.log("\n=== UNIT: Okapi BM25 scorer ===");

  {
    const tokens = tokenizeClinicalText("Lisinopril 10 mg for hypertension");
    pass(
      "1 tokenizer keeps clinical terms / numbers",
      tokens.includes("lisinopril") &&
        tokens.includes("10") &&
        tokens.includes("hypertension") &&
        !tokens.includes("for"),
      tokens.join(","),
    );
  }

  {
    const pneumonia = scoreDocumentText(
      "pneumonia",
      "Assessment: community acquired pneumonia with hypoxia",
      { docCount: 2, avgDocLength: 10, termDocFreq: { pneumonia: 1 } },
    );
    const unrelated = scoreDocumentText(
      "pneumonia",
      "Patient enjoys gardening on weekends",
      { docCount: 2, avgDocLength: 10, termDocFreq: { pneumonia: 1 } },
    );
    pass(
      "2 exact clinical term ranks above unrelated text",
      pneumonia > unrelated && pneumonia > 0 && unrelated === 0,
      `p=${pneumonia} u=${unrelated}`,
    );
  }

  {
    const idfRare = idf(100, 1);
    const idfCommon = idf(100, 80);
    pass("3 rare terms get higher IDF than common", idfRare > idfCommon);
  }

  console.log("\n=== UNIT: passage extraction ===");

  {
    const chunks = splitIntoPassages(sampleNoteRow().summarized_text);
    pass(
      "4 section-aware passages extracted",
      chunks.length >= 2 &&
        chunks.some((c) => /pneumonia/i.test(c.passageText)),
      `n=${chunks.length}`,
    );
  }

  {
    const evidence = evidenceFromProgressNoteRow(sampleNoteRow(), {
      patientId: patientA,
      practiceId: practiceA,
    });
    const passages = passagesFromEvidence(evidence, {
      patientId: patientA,
      practiceId: practiceA,
    });
    pass(
      "5 evidence → passages with source types",
      passages.length >= 1 &&
        passages.every((p) => p.sourceType === SOURCE_TYPES.TRANSCRIPTION_SUMMARY) &&
        passages.every((p) => p.evidenceId && p.contentHash),
    );

    const ranked = rankPassages("pneumonia azithromycin", passages, {
      topK: 3,
    });
    pass(
      "6 rankPassages returns scored source-linked hits",
      ranked.length >= 1 &&
        ranked[0].score > 0 &&
        ranked[0].algorithm === "okapi_bm25" &&
        ranked[0].noteId === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" &&
        /pneumonia|azithromycin/i.test(ranked[0].passageText),
      `top=${ranked[0]?.score}`,
    );
  }

  console.log("\n=== UNIT: scoped searchLexical ===");

  {
    const r = await searchLexical(
      noteAwarePool(),
      authorizedContext(),
      "pneumonia",
      { topK: 5 },
    );
    pass(
      "7 authorized search finds pneumonia passage",
      r.found &&
        r.results[0].score > 0 &&
        r.algorithm === "okapi_bm25" &&
        r.results[0].patientId === patientA,
      `n=${r.results?.length}`,
    );
  }

  {
    let denied = false;
    try {
      await searchLexical(
        noteAwarePool({ authorizePatient: false }),
        authorizedContext({ patientId: patientB, practiceId: practiceB }),
        "pneumonia",
      );
    } catch (err) {
      denied = err.status === 403 || err.status === 404;
    }
    pass("8 cross-patient/practice search denied", denied);
  }

  {
    const r = await searchLexical(
      noteAwarePool({
        row: sampleNoteRow({
          summarized_text: "HPI\nCough only. No pneumonia mentioned.",
        }),
      }),
      authorizedContext(),
      "azithromycin",
    );
    pass(
      "9 missing term → found:false (not invented)",
      r.found === false && (r.results || []).length === 0,
    );
  }

  console.log("\n=== UNIT: tool + focus ===");

  clearRegistryForTests();
  ensureRegistered();

  {
    pass(
      "10 search_clinical_notes_keyword registered",
      Boolean(getTool("search_clinical_notes_keyword")),
    );
  }

  {
    const r = await executeTool(
      "search_clinical_notes_keyword",
      { query: "lisinopril", topK: 3 },
      {
        clinicalContext: authorizedContext(),
        pool: noteAwarePool(),
        expectedEpoch: 1,
        assertContextActive: async () => ({ ok: true }),
      },
    );
    pass(
      "11 tool returns BM25 hits",
      r.ok && r.result.found && /lisinopril/i.test(r.result.results[0].passageText),
      `ok=${r.ok} err=${r.error}`,
    );
  }

  {
    const u = understandClinicalQuestion("search notes for hypoxia history", {
      hasSelectedPatient: true,
    });
    pass(
      "12 history/notes focus prefers keyword search tool",
      u.preferredTools.includes("search_clinical_notes_keyword") ||
        u.primaryFocus === CLINICAL_FOCUSES.CONSULTATION_NOTES ||
        u.primaryFocus === CLINICAL_FOCUSES.MEDICAL_HISTORY,
      `focus=${u.primaryFocus} tools=${u.preferredTools.join(",")}`,
    );
  }

  {
    // Negation-ish: document says "denies chest pain" — query chest pain still matches
    // text (BM25 is lexical). Baseline documents this; do not invent absence claims.
    const passages = passagesFromEvidence(
      evidenceFromProgressNoteRow(
        sampleNoteRow({
          summarized_text: "HPI\nPatient denies chest pain and shortness of breath.",
        }),
        { patientId: patientA, practiceId: practiceA },
      ),
      { patientId: patientA, practiceId: practiceA },
    );
    const ranked = rankPassages("chest pain", passages);
    pass(
      "13 lexical match on negated phrase still returns span (no silent drop)",
      ranked.length >= 1 && /denies chest pain/i.test(ranked[0].passageText),
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed` +
      (failed.length
        ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
