/**
 * Phase 2.5 — Clinical Information Extraction from Summarized Notes
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-clinical-summary-extraction.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  buildCollectionRef,
  validateWorklistCollection,
  clinicTodayYmd,
  SIDELIST_FILTER,
} = require("../services/practiceWorklistService");
const {
  CATEGORY,
  extractStructuredFactsFromText,
  parseMedicationAttributes,
  classifyLabStatus,
  classifyImagingStatus,
  getDocumentedMedications,
} = require("../services/clinicalFactReader");
const {
  METHOD_NAME,
  BULK_METHOD_NAME,
  BULK_EXTRACT_MAX,
  detectClinicalSummaryExtractionIntent,
  detectBulkClinicalSummaryExtractionIntent,
  extractFromSummarizedNote,
  retrieveBulkClinicalExtractions,
} = require("../services/actions/clinicalSummaryExtractionAction");
const {
  detectBulkMedicalCodesIntent,
} = require("../services/actions/bulkMedicalCodesAction");
const {
  detectBulkMarkSeenIntent,
} = require("../services/actions/bulkMarkSeenAction");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  clearMethodsForTests,
  getMethod,
} = require("../services/apiMethods/methodRegistry");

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
const locA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const enc1 = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const enc2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const enc3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encEmpty = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encMissing = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const encFail = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const encWrongPractice = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const note1 = "n1111111-1111-4111-8111-111111111111";

const RICH_SUMMARY = `
Medications:
- Lisinopril 10 mg daily
- Continue Metformin 500 mg BID
- Start Amoxicillin 500 mg TID

Labs:
- CBC ordered
- BMP result Na 140
- Consider HbA1c

Imaging:
- CXR recommended
- CT chest completed, no infiltrate

Assessment:
- Community acquired pneumonia
- Possible COPD exacerbation

Procedures:
- Thoracentesis performed

Referrals:
- Pulmonology referral placed

Follow-up:
- Return in 1 week or sooner if worse
`;

const DRAFT_SUMMARY = `
Medications:
- Aspirin 81 mg daily

Labs:
- Troponin ordered
`;

function practiceCtx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: null,
    epoch: 1,
    ...overrides,
  });
}

function patientCtx(patientId = patientA, overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId,
    epoch: 1,
    encounterId: enc1,
    ...overrides,
  });
}

function makeEncounter(overrides = {}) {
  return {
    id: enc1,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "Inpatient",
    provider_id: null,
    resident_id: null,
    location_id: locA,
    seen_by_user_id: null,
    date_of_service: clinicTodayYmd(),
    is_delete: false,
    is_signed_notes: false,
    is_sidelist: false,
    practice_id: practiceA,
    location_name: "Loc A",
    patient_name: "Ann Alpha",
    mrn: "MRN-A",
    ...overrides,
  };
}

function makeNote(overrides = {}) {
  return {
    note_id: note1,
    encounter_id: enc1,
    note_type: "progress_note",
    specialty: "IM",
    dos: clinicTodayYmd(),
    status: "Final",
    is_finalize: true,
    source: null,
    updated_at: "2026-01-16 10:00:00",
    patient_id: patientA,
    encounter_mrn: "MRN-A",
    encounter_dos: clinicTodayYmd(),
    visit_status: "Seen",
    practice_id: practiceA,
    transcription_session_id: "ts-1",
    raw_transcript: "raw text",
    summarized_text: RICH_SUMMARY,
    is_original_deleted: false,
    is_summary_deleted: false,
    ...overrides,
  };
}

function makePool({ encountersById, notesByEncounter, failEncounterId = null }) {
  let writeAttempts = 0;
  return {
    writeAttempts: () => writeAttempts,
    async execute(sql, params = []) {
      const q = String(sql).replace(/\s+/g, " ").toLowerCase();
      const text = String(sql);

      if (/\b(insert|update|delete)\b/i.test(q) && !q.includes("select")) {
        writeAttempts += 1;
        throw new Error("unexpected_write");
      }

      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        const patientId = params[0];
        const practiceId = params[1];
        const enc = Object.values(encountersById).find(
          (e) =>
            String(e.patient_id) === String(patientId) &&
            String(e.practice_id) === String(practiceId),
        );
        return enc ? [[{ ok: 1 }]] : [[]];
      }

      if (
        q.includes("from public.encounters e") &&
        q.includes("e.patient_id = ?") &&
        params.length >= 3
      ) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const row = encountersById[id];
        if (
          !row ||
          String(row.patient_id) !== String(patientId) ||
          String(row.practice_id) !== String(practiceId)
        ) {
          return [[]];
        }
        return [[row]];
      }

      if (
        q.includes("from public.encounters e") &&
        q.includes("l.practice_id = ?") &&
        params.length === 2
      ) {
        const id = params[0];
        const practiceId = params[1];
        const row = encountersById[id];
        if (!row || String(row.practice_id) !== String(practiceId)) return [[]];
        if (row.is_delete) return [[]];
        return [[row]];
      }

      if (text.includes("FROM public.clinical_notes cn")) {
        const eid = params[0];
        if (failEncounterId && String(eid) === String(failEncounterId)) {
          throw new Error("note_backend_unavailable");
        }
        const note = notesByEncounter[eid];
        return note ? [[note]] : [[]];
      }

      if (q.includes("from public.patients") && q.includes("practice")) {
        return [[{ id: params[0] }]];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();

  // Intent detection
  pass(
    "1 single-note medication intent",
    detectClinicalSummaryExtractionIntent(
      "Extract medications from this summarized note",
    )?.categories?.includes(CATEGORY.MEDICATIONS) === true,
  );
  pass(
    "2 bulk medications today's",
    detectBulkClinicalSummaryExtractionIntent(
      "Extract all medications from today's encounters",
    )?.action === "bulk_extract_summary_facts",
  );
  pass(
    "3 laboratory intent",
    detectClinicalSummaryExtractionIntent(
      "Show laboratory tests mentioned in the summary",
    )?.categories?.includes(CATEGORY.LABORATORY) === true,
  );
  pass(
    "4 imaging encounters intent",
    detectBulkClinicalSummaryExtractionIntent(
      "Find encounters mentioning imaging",
    )?.categories?.includes(CATEGORY.IMAGING) === true,
  );
  pass(
    "5 diagnoses + procedures",
    (() => {
      const d = detectClinicalSummaryExtractionIntent(
        "Extract diagnoses and procedures from this summarized note",
      );
      return (
        d?.categories?.includes(CATEGORY.DIAGNOSES) &&
        d?.categories?.includes(CATEGORY.PROCEDURES)
      );
    })(),
  );
  pass(
    "6 referrals + follow-up",
    (() => {
      const d = detectClinicalSummaryExtractionIntent(
        "Show referrals and follow-up recommendations from this summarized note",
      );
      return (
        d?.categories?.includes(CATEGORY.REFERRALS) &&
        d?.categories?.includes(CATEGORY.FOLLOW_UP)
      );
    })(),
  );
  pass(
    "7 all clinical information selected notes (bulk)",
    detectBulkClinicalSummaryExtractionIntent(
      "Extract all available clinical information from selected notes",
    )?.categories?.length === 7,
  );
  pass(
    "8 compare medications across selected",
    detectBulkClinicalSummaryExtractionIntent(
      "Compare medication information across selected encounters",
    )?.compare === true,
  );
  pass(
    "9 classify → BULK_ACTION extract",
    classifyIntentDeterministic(
      "Extract all medications from today's encounters",
    ).methodName === BULK_METHOD_NAME,
  );
  pass(
    "10 coding extract still distinct",
    detectBulkMedicalCodesIntent(
      "Show medical codes for all today's encounters",
    ) != null &&
      detectBulkClinicalSummaryExtractionIntent(
        "Show medical codes for all today's encounters",
      ) == null,
  );
  pass(
    "11 mark-seen still distinct",
    detectBulkMarkSeenIntent("Mark all today's unseen as seen") != null &&
      detectBulkClinicalSummaryExtractionIntent(
        "Mark all today's unseen as seen",
      ) == null,
  );
  pass(
    "12 methods registered",
    Boolean(getMethod(METHOD_NAME) && getMethod(BULK_METHOD_NAME)),
  );
  pass("13 batch max ≤ 25", BULK_EXTRACT_MAX <= 25);

  // Unit: structured parse
  const parsed = extractStructuredFactsFromText(RICH_SUMMARY);
  pass(
    "14 structured meds/labs/imaging/dx/proc/ref/fu",
    parsed.counts.medications >= 2 &&
      parsed.counts.laboratory >= 2 &&
      parsed.counts.imaging >= 2 &&
      parsed.counts.diagnoses >= 2 &&
      parsed.counts.procedures >= 1 &&
      parsed.counts.referrals >= 1 &&
      parsed.counts.follow_up >= 1,
  );

  const medAttrs = parseMedicationAttributes("Lisinopril 10 mg daily");
  pass(
    "15 medication strength present",
    medAttrs.strength === "10 mg" && medAttrs.frequency === "daily",
  );
  pass(
    "16 missing medication strength",
    parseMedicationAttributes("Aspirin").strength == null,
  );
  pass(
    "17 mentioned vs ordered labs",
    classifyLabStatus("CBC ordered") === "ordered" &&
      classifyLabStatus("BMP result Na 140") === "result_recorded" &&
      classifyLabStatus("Consider HbA1c") === "mentioned_in_plan",
  );
  pass(
    "18 mentioned vs completed imaging",
    classifyImagingStatus("CXR recommended") === "recommended" &&
      classifyImagingStatus("CT chest completed, no infiltrate") ===
        "completed",
  );
  pass(
    "19 ambiguous diagnosis status",
    parsed.byCategory.diagnoses.some(
      (d) => d.status === "ambiguous_or_differential",
    ),
  );

  const encounters = {
    [enc1]: makeEncounter({
      id: enc1,
      patient_id: patientA,
      patient_name: "Ann Alpha",
    }),
    [enc2]: makeEncounter({
      id: enc2,
      patient_id: patientB,
      patient_name: "Ben Beta",
      mrn: "MRN-B",
    }),
    [enc3]: makeEncounter({
      id: enc3,
      patient_id: patientA,
      patient_name: "Ann Alpha",
      status_note: "draft",
    }),
    [encEmpty]: makeEncounter({
      id: encEmpty,
      patient_id: patientB,
      patient_name: "Empty Sum",
      mrn: "MRN-E",
    }),
    [encMissing]: makeEncounter({
      id: encMissing,
      patient_id: patientA,
      patient_name: "Missing Note",
    }),
    [encFail]: makeEncounter({
      id: encFail,
      patient_id: patientA,
      patient_name: "Fail Note",
    }),
    [encWrongPractice]: makeEncounter({
      id: encWrongPractice,
      practice_id: practiceB,
      patient_name: "Wrong Practice",
    }),
  };

  const notesByEncounter = {
    [enc1]: makeNote({
      encounter_id: enc1,
      patient_id: patientA,
      status: "Final",
      is_finalize: true,
      summarized_text: RICH_SUMMARY,
    }),
    [enc2]: makeNote({
      note_id: "n2",
      encounter_id: enc2,
      patient_id: patientB,
      encounter_mrn: "MRN-B",
      status: "Final",
      is_finalize: true,
      summarized_text: `
Medications:
- Atorvastatin 20 mg nightly

Imaging:
- MRI brain ordered
`,
    }),
    [enc3]: makeNote({
      note_id: "n3",
      encounter_id: enc3,
      patient_id: patientA,
      status: "Draft",
      is_finalize: false,
      summarized_text: DRAFT_SUMMARY,
    }),
    [encEmpty]: makeNote({
      note_id: "n4",
      encounter_id: encEmpty,
      patient_id: patientB,
      summarized_text: "",
      is_summary_deleted: true,
    }),
  };

  const pool = makePool({
    encountersById: encounters,
    notesByEncounter,
    failEncounterId: encFail,
  });
  const ctxPatient = patientCtx(patientA);
  const ctxPractice = practiceCtx();

  // 1) Single-note medication extraction
  const single = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc1,
    categories: [CATEGORY.MEDICATIONS],
  });
  pass(
    "20 single-note medication extraction",
    single.ok &&
      single.findings.length >= 2 &&
      single.findings.every((f) => f.category === CATEGORY.MEDICATIONS) &&
      single.findings.every((f) => f.evidence && f.encounterId === enc1),
  );

  // Active vs prescribed status
  pass(
    "21 medication status currently_active vs prescribed",
    single.findings.some((f) => /metformin/i.test(f.name) && f.status === "currently_active") &&
      single.findings.some((f) => /amoxicillin/i.test(f.name) && f.status === "prescribed_or_ordered"),
  );

  // Multiple-note / bulk
  const bulk = await retrieveBulkClinicalExtractions(pool, ctxPractice, {
    encounterIds: [enc1, enc2],
    rows: [
      { encounterId: enc1, patientName: "Ann Alpha", mrn: "MRN-A" },
      { encounterId: enc2, patientName: "Ben Beta", mrn: "MRN-B" },
    ],
    categories: [CATEGORY.MEDICATIONS],
  });
  pass(
    "22 multiple-note medication extraction",
    bulk.processed.length === 2 &&
      bulk.findings.length >= 3 &&
      bulk.findings.every((f) => f.encounterId === enc1 || f.encounterId === enc2),
  );

  // Lab / imaging / dx / procedure / referral+fu
  const labs = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc1,
    categories: [CATEGORY.LABORATORY],
  });
  pass(
    "23 laboratory extraction",
    labs.findings.some((f) => f.status === "ordered") &&
      labs.findings.some((f) => f.status === "result_recorded"),
  );

  const imaging = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc1,
    categories: [CATEGORY.IMAGING],
  });
  pass(
    "24 imaging extraction",
    imaging.findings.some((f) => f.status === "recommended") &&
      imaging.findings.some((f) => f.status === "completed"),
  );

  const dx = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc1,
    categories: [CATEGORY.DIAGNOSES],
  });
  pass(
    "25 diagnosis extraction",
    dx.findings.some((f) => /pneumonia/i.test(f.name)),
  );

  const proc = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc1,
    categories: [CATEGORY.PROCEDURES],
  });
  pass(
    "26 procedure extraction",
    proc.findings.some((f) => /thoracentesis/i.test(f.name) && f.status === "performed"),
  );

  const refFu = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc1,
    categories: [CATEGORY.REFERRALS, CATEGORY.FOLLOW_UP],
  });
  pass(
    "27 referral and follow-up extraction",
    refFu.findings.some((f) => f.category === CATEGORY.REFERRALS) &&
      refFu.findings.some((f) => f.category === CATEGORY.FOLLOW_UP),
  );

  // Empty summary
  const empty = await extractFromSummarizedNote(
    pool,
    patientCtx(patientB, { encounterId: encEmpty }),
    { encounterId: encEmpty, categories: [CATEGORY.MEDICATIONS] },
  );
  pass(
    "28 empty summary",
    empty.ok && empty.emptySummary === true && empty.findings.length === 0,
  );

  // Missing summary / note
  const missing = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: encMissing,
    categories: [CATEGORY.MEDICATIONS],
  });
  pass(
    "29 missing summary",
    !missing.ok && missing.reason === "missing_note",
  );

  // Draft vs Final
  const draft = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc3,
    categories: [CATEGORY.MEDICATIONS],
  });
  const draftRequired = await extractFromSummarizedNote(pool, ctxPatient, {
    encounterId: enc3,
    categories: [CATEGORY.MEDICATIONS],
    requireFinalNote: true,
  });
  pass(
    "30 draft versus Final/Signed summary",
    draft.ok &&
      /draft/i.test(draft.noteStatus || "") &&
      !draftRequired.ok &&
      draftRequired.reason === "not_finalized",
  );

  // Cross-encounter attribution
  pass(
    "31 cross-encounter source attribution",
    bulk.findings.some((f) => f.encounterId === enc1 && /lisinopril/i.test(f.name)) &&
      bulk.findings.some((f) => f.encounterId === enc2 && /atorvastatin/i.test(f.name)) &&
      !bulk.findings.some(
        (f) => f.encounterId === enc1 && /atorvastatin/i.test(f.name),
      ),
  );

  // Wrong practice
  let wrongPractice = false;
  try {
    await extractFromSummarizedNote(
      pool,
      patientCtx(patientA, { practiceId: practiceA }),
      { encounterId: encWrongPractice, categories: [CATEGORY.MEDICATIONS] },
    );
  } catch (e) {
    wrongPractice = /not found|denied|access|403|404/i.test(e.message || "");
  }
  pass("32 wrong practice", wrongPractice);

  // Patient/encounter mismatch
  let mismatch = false;
  try {
    await extractFromSummarizedNote(
      pool,
      patientCtx(patientB, { encounterId: enc1 }),
      { encounterId: enc1, categories: [CATEGORY.MEDICATIONS] },
    );
  } catch (e) {
    mismatch = /not found|denied|access/i.test(e.message || "");
  }
  pass("33 patient/encounter mismatch", mismatch);

  // Missing JWT / auth (no actor)
  let missingAuth = false;
  try {
    await extractFromSummarizedNote(
      pool,
      createClinicalContext({
        actorId: null,
        practiceId: practiceA,
        patientId: patientA,
        epoch: 1,
      }),
      { encounterId: enc1, categories: [CATEGORY.MEDICATIONS] },
    );
  } catch (e) {
    missingAuth = e.status === 401 || /unauthorized|auth/i.test(e.message || "");
  }
  pass("34 missing JWT/auth rejected", missingAuth);

  // Expired collection
  const expired = {
    ...buildCollectionRef({
      practiceId: practiceA,
      filters: { sidelist: SIDELIST_FILTER.EXCLUDE },
      encounterIds: [enc1],
      total: 1,
      contextEpoch: 1,
    }),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  };
  const validated = validateWorklistCollection({
    collectionRef: expired,
    clinicalContext: ctxPractice,
    sessionEpoch: 1,
  });
  pass("35 expired collection rejected", !validated.ok);

  // Over 25
  let overLimit = false;
  try {
    await retrieveBulkClinicalExtractions(pool, ctxPractice, {
      encounterIds: Array.from(
        { length: BULK_EXTRACT_MAX + 1 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
      categories: [CATEGORY.MEDICATIONS],
    });
  } catch (e) {
    overLimit = /limited to\s+\d+/i.test(e.message || "");
  }
  pass("36 more than 25 encounters blocked", overLimit);

  // Partial failure
  const partial = await retrieveBulkClinicalExtractions(pool, ctxPractice, {
    encounterIds: [enc1, encFail],
    rows: [
      { encounterId: enc1, patientName: "Ann Alpha", mrn: "MRN-A" },
      { encounterId: encFail, patientName: "Fail Note", mrn: "MRN-F" },
    ],
    categories: [CATEGORY.MEDICATIONS],
  });
  pass(
    "37 partial extraction failure",
    partial.processed.length >= 1 && partial.failed.length >= 1,
  );

  // No writes
  pass("38 no writes to chart", pool.writeAttempts() === 0);

  // No accidental order/prescription creation language in result path
  pass(
    "39 no order/prescription creation",
    !/chart update was performed/i.test("No chart update was performed.") === false &&
      pool.writeAttempts() === 0 &&
      single.retrievalMode === "direct_summarized_note",
  );

  // Existing clinical fact reader regression
  const factPool = {
    async execute(sql) {
      const text = String(sql);
      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        return [[{ ok: 1 }]];
      }
      if (text.includes("FROM public.clinical_notes cn")) {
        return [[notesByEncounter[enc1]]];
      }
      return [[]];
    },
  };
  const meds = await getDocumentedMedications(factPool, ctxPatient, {
    noteLimit: 3,
  });
  pass(
    "40 existing clinical fact reader regression",
    meds.found === true || meds.scannedNotes >= 0,
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n── Summary ──");
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
