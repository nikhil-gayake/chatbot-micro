/**
 * Phase 3 — note-sourced medication / diagnosis fact readers
 *
 * Usage:
 *   node scripts/test-clinical-fact-reader.js
 */

require("dotenv").config();

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  extractSectionItems,
  looksLikeMedicationLine,
  looksLikeDiagnosisLine,
  getDocumentedMedications,
  getDocumentedDiagnoses,
  MEDICATION_SECTION_RE,
  DIAGNOSIS_SECTION_RE,
} = require("../services/clinicalFactReader");
const {
  ensureRegistered,
} = require("../services/tools/readOnlyClinicalTools");
const {
  clearRegistryForTests,
  executeTool,
  getTool,
} = require("../services/toolRegistry");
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
Patient with cough.

Medications:
- Lisinopril 10 mg daily
- Metformin 500 mg BID

Assessment:
- Hypertension
- Type 2 diabetes mellitus

Plan
Continue current therapy.
`,
    is_original_deleted: false,
    is_summary_deleted: false,
    ...overrides,
  };
}

function noteAwarePool({
  authorizePatient = true,
  row = sampleNoteRow(),
} = {}) {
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
  console.log("\n=== UNIT: section extraction ===");

  {
    const text = sampleNoteRow().summarized_text;
    const meds = extractSectionItems(
      text,
      MEDICATION_SECTION_RE,
      looksLikeMedicationLine,
    );
    const dx = extractSectionItems(
      text,
      DIAGNOSIS_SECTION_RE,
      looksLikeDiagnosisLine,
    );
    pass(
      "1 extracts medications from Medications section",
      meds.some((m) => /lisinopril/i.test(m)) &&
        meds.some((m) => /metformin/i.test(m)),
      meds.join(" | "),
    );
    pass(
      "2 extracts diagnoses from Assessment section",
      dx.some((d) => /hypertension/i.test(d)) &&
        dx.some((d) => /diabetes/i.test(d)),
      dx.join(" | "),
    );
  }

  {
    const empty = extractSectionItems(
      "HPI\nNo sections here.",
      MEDICATION_SECTION_RE,
      looksLikeMedicationLine,
    );
    pass("3 missing section → empty (not invented)", empty.length === 0);
  }

  console.log("\n=== UNIT: authorized readers ===");

  {
    const r = await getDocumentedMedications(
      noteAwarePool(),
      authorizedContext(),
    );
    pass(
      "4 getDocumentedMedications returns sourced items",
      r.found &&
        r.items.length >= 2 &&
        r.items.every((i) => i.evidenceId && i.factType === "medication") &&
        r.items[0].noteId === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      `count=${r.count}`,
    );
  }

  {
    const r = await getDocumentedDiagnoses(
      noteAwarePool(),
      authorizedContext(),
    );
    pass(
      "5 getDocumentedDiagnoses returns sourced items",
      r.found &&
        r.items.length >= 2 &&
        r.items.every((i) => i.evidenceId && i.factType === "diagnosis"),
      `count=${r.count}`,
    );
  }

  {
    const r = await getDocumentedMedications(
      noteAwarePool({
        row: sampleNoteRow({
          summarized_text: "HPI only. No med list.",
          raw_transcript: "",
        }),
      }),
      authorizedContext(),
    );
    pass(
      "6 notes without med section → found:false message",
      r.found === false &&
        /medication section/i.test(r.message || "") &&
        r.items.length === 0,
    );
  }

  {
    let denied = false;
    let status = null;
    try {
      await getDocumentedMedications(
        noteAwarePool({ authorizePatient: false }),
        authorizedContext({ patientId: patientB }),
      );
    } catch (err) {
      status = err.status;
      denied =
        (err.status === 403 || err.status === 404) &&
        !String(err.message || "").includes("Lisinopril");
    }
    pass(
      "7 cross-patient denied without leaking chart facts",
      denied,
      `status=${status}`,
    );
  }

  console.log("\n=== UNIT: tools + focus hints ===");

  clearRegistryForTests();
  ensureRegistered();

  {
    pass(
      "8 tools registered",
      Boolean(getTool("get_documented_medications")) &&
        Boolean(getTool("get_documented_diagnoses")),
    );
  }

  {
    const r = await executeTool(
      "get_documented_medications",
      {},
      {
        clinicalContext: authorizedContext(),
        pool: noteAwarePool(),
        expectedEpoch: 1,
        assertContextActive: async () => ({ ok: true }),
      },
    );
    pass(
      "9 get_documented_medications tool",
      r.ok && r.result.found && r.result.items.length >= 2,
      `ok=${r.ok} err=${r.error}`,
    );
  }

  {
    const r = await executeTool(
      "get_documented_diagnoses",
      {},
      {
        clinicalContext: authorizedContext(),
        pool: noteAwarePool(),
        expectedEpoch: 1,
        assertContextActive: async () => ({ ok: true }),
      },
    );
    pass(
      "10 get_documented_diagnoses tool",
      r.ok && r.result.found && r.result.items.length >= 2,
    );
  }

  {
    const u = understandClinicalQuestion("What medications is the patient on?", {
      hasSelectedPatient: true,
    });
    pass(
      "11 meds focus prefers get_documented_medications",
      u.primaryFocus === CLINICAL_FOCUSES.MEDICATIONS &&
        u.preferredTools[0] === "get_documented_medications",
    );
  }

  {
    const ev = evidenceFromProgressNoteRow(sampleNoteRow(), {
      patientId: patientA,
      practiceId: practiceA,
    });
    pass(
      "12 evidence id remains resolvable",
      String(ev.evidenceId).includes("clinical_note:") &&
        ev.noteId === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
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
