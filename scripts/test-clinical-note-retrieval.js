/**
 * Clinical note retrieval for selected encounter — regression tests
 *
 * Usage:
 *   node scripts/test-clinical-note-retrieval.js
 */

require("dotenv").config();

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  detectNoteRetrievalRequest,
  resolveRequestedNoteFilter,
  retrieveClinicalNotesForPrompt,
  IMC_CONSULT_NOTE_TYPES,
} = require("../services/clinicalNoteRetrieval");
const {
  buildProgressNoteFilters,
  buildQueryParams,
  listClinicalNotes,
} = require("../services/progressNoteService");
const { classifyQuestion, INTENTS } = require("../router/questionRouter");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const noteProgress = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const noteImc = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const noteOtherEnc = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function ctx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId: encounterA,
    epoch: 1,
    ...overrides,
  });
}

function sampleNotes() {
  return [
    {
      note_id: noteProgress,
      encounter_id: encounterA,
      note_type: "progress_note",
      specialty: "Neurology",
      dos: "2026-11-28",
      status: "Final",
      source: null,
      updated_at: "2026-11-28T12:00:00Z",
      created_at: "2026-11-28T10:00:00Z",
      patient_id: patientA,
      encounter_fin: "FIN56789022",
      encounter_mrn: "MRN00123466",
      encounter_dos: "2026-11-28",
      is_signed_notes: true,
      practice_id: practiceA,
      transcription_session_id: "ts-progress",
      raw_transcript:
        "<p>Progress note documented cough only. No full ROS performed.</p>",
      summarized_text: "<p>Summary: cough.</p>",
      is_original_deleted: false,
      is_summary_deleted: false,
    },
    {
      note_id: noteImc,
      encounter_id: encounterA,
      note_type: "imc_consult_note",
      specialty: "Neurology",
      dos: "2026-11-28",
      status: "Final",
      source: null,
      updated_at: "2026-11-28T14:00:00Z",
      created_at: "2026-11-28T13:00:00Z",
      patient_id: patientA,
      encounter_fin: "FIN56789022",
      encounter_mrn: "MRN00123466",
      encounter_dos: "2026-11-28",
      is_signed_notes: true,
      practice_id: practiceA,
      transcription_session_id: "ts-imc",
      raw_transcript:
        "<p>IMC Consult Note</p><p>Reason: headache evaluation.</p><p>Exam: nonfocal.</p>",
      summarized_text: "<p>IMC consult for headache.</p>",
      is_original_deleted: false,
      is_summary_deleted: false,
    },
    {
      note_id: noteOtherEnc,
      encounter_id: encounterB,
      note_type: "imc_consult_note",
      specialty: "Neurology",
      dos: "2026-10-01",
      status: "Final",
      source: null,
      updated_at: "2026-10-01T12:00:00Z",
      created_at: "2026-10-01T10:00:00Z",
      patient_id: patientA,
      encounter_fin: "FIN-OTHER",
      encounter_mrn: "MRN00123466",
      encounter_dos: "2026-10-01",
      is_signed_notes: false,
      practice_id: practiceA,
      transcription_session_id: "ts-other",
      raw_transcript: "<p>Older IMC on another encounter UNIQUE_OTHER_ENC</p>",
      summarized_text: "",
      is_original_deleted: false,
      is_summary_deleted: false,
    },
  ];
}

function memoryPool(notes = sampleNotes()) {
  return {
    async execute(sql, params = []) {
      const text = String(sql);
      if (
        /SELECT\s+1\s+AS\s+ok/i.test(text) &&
        text.includes("FROM public.encounters")
      ) {
        const patientId = params[0];
        const known = new Set([patientA, patientB]);
        return known.has(patientId) ? [[{ ok: 1 }]] : [[]];
      }
      if (text.includes("FROM public.patients") && text.includes("WHERE id")) {
        return [[{ id: params[0] }]];
      }
      if (!text.includes("FROM public.clinical_notes")) {
        return [[]];
      }

      const patientId = params[0];
      const practiceId = params[1];
      let rows = notes.filter(
        (n) => n.patient_id === patientId && n.practice_id === practiceId,
      );

      let idx = 2;
      if (text.includes("cn.note_type = ANY")) {
        const types = params[idx++];
        rows = rows.filter((n) => types.includes(n.note_type));
      } else if (text.includes("cn.note_type = 'progress_note'")) {
        rows = rows.filter((n) => n.note_type === "progress_note");
      }

      if (text.includes("cn.status = ANY")) {
        const statuses = params[idx++];
        rows = rows.filter((n) => statuses.includes(n.status));
      }

      if (text.includes("cn.encounter_id = ?")) {
        const eid = params[idx++];
        rows = rows.filter((n) => n.encounter_id === eid);
      }

      if (text.includes("LOWER(TRIM(COALESCE(e.fin")) {
        const fin = params[idx++];
        rows = rows.filter(
          (n) =>
            String(n.encounter_fin || "").toLowerCase() ===
            String(fin || "").toLowerCase(),
        );
      }

      const limit = params[params.length - 1];
      rows = rows
        .slice()
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
        .slice(0, Number(limit) || 10);

      return [rows];
    },
  };
}

async function main() {
  pass(
    "detect: Provide me clinical note",
    detectNoteRetrievalRequest("Provide me clinical note") === true,
  );
  pass(
    "detect: Give me IMC consult note",
    detectNoteRetrievalRequest("Give me IMC consult note") === true,
  );
  pass(
    "detect NOT: Generate a clinical note and save",
    detectNoteRetrievalRequest(
      "Generate a clinical note for this encounter and save without signing",
    ) === false,
  );

  const imc = resolveRequestedNoteFilter("Give me IMC consult note");
  pass(
    "IMC filter maps to imc_* types",
    imc.label.includes("IMC") &&
      IMC_CONSULT_NOTE_TYPES.every((t) => imc.noteTypes.includes(t)),
  );

  const filtersImc = buildProgressNoteFilters({
    noteTypes: ["imc_consult_note"],
    includeDraft: true,
  });
  pass(
    "SQL uses note_type ANY (not progress_note only)",
    filtersImc.some((f) => f.includes("note_type = ANY")) &&
      !filtersImc.some((f) => f.includes("= 'progress_note'")),
  );

  // 1. Selected encounter with ONE saved clinical note
  const singlePool = memoryPool(
    sampleNotes().filter((n) => n.note_id === noteImc),
  );
  const rSingle = await retrieveClinicalNotesForPrompt({
    pool: singlePool,
    clinicalContext: ctx(),
    prompt: "Provide me clinical note",
  });
  pass(
    "1 one saved note → original content returned",
    rSingle.found === true &&
      !rSingle.multiple &&
      /Original note content \(saved\)/i.test(rSingle.message) &&
      /headache evaluation/i.test(rSingle.message) &&
      !/14-system|Assessment:|PLAN:/i.test(rSingle.message) &&
      !/AI-generated replacement|could not produce a grounded/i.test(
        rSingle.message,
      ),
    rSingle.message.slice(0, 180),
  );

  // 2. Selected encounter with MULTIPLE saved notes → ask, do not auto-pick
  const rMulti = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx(),
    prompt: "Provide me clinical note",
  });
  pass(
    "2 multiple notes → list/ask (no arbitrary selection)",
    rMulti.found === true &&
      rMulti.multiple === true &&
      /Which one do you want/i.test(rMulti.message) &&
      /imc_consult_note/i.test(rMulti.message) &&
      /progress_note/i.test(rMulti.message) &&
      !/Retrieved the most recent/i.test(rMulti.message),
    rMulti.message.slice(0, 200),
  );

  // 3. Selected encounter with no saved note
  const rNone = await retrieveClinicalNotesForPrompt({
    pool: memoryPool([]),
    clinicalContext: ctx(),
    prompt: "Provide me clinical note",
  });
  pass(
    "3 no saved note → exact not-found",
    rNone.found === false &&
      rNone.message ===
        "No saved clinical note was found for the selected encounter.",
  );

  // 4. Patient with multiple encounters — active encounter only
  const rEncA = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx({ encounterId: encounterA }),
    prompt: "Give me IMC consult note",
  });
  const rEncB = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx({ encounterId: encounterB }),
    prompt: "Give me IMC consult note",
  });
  pass(
    "4 multi-encounter: encounter A gets headache IMC",
    rEncA.found &&
      /headache evaluation/i.test(rEncA.message) &&
      !/UNIQUE_OTHER_ENC/i.test(rEncA.message),
  );
  pass(
    "4b multi-encounter: encounter B gets other IMC only",
    rEncB.found &&
      /UNIQUE_OTHER_ENC/i.test(rEncB.message) &&
      !/headache evaluation/i.test(rEncB.message),
  );

  // 5. Specific IMC consult note
  const rImc = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx(),
    prompt: "Give me IMC consult note",
  });
  pass(
    "5 IMC consult note within selected encounter",
    rImc.found === true &&
      /imc_consult_note/i.test(rImc.message) &&
      /headache evaluation/i.test(rImc.message),
  );

  // 6. Switch selected encounter and request again
  pass(
    "6 switch encounter changes retrieved note",
    /headache evaluation/i.test(rEncA.message) &&
      /UNIQUE_OTHER_ENC/i.test(rEncB.message) &&
      rEncA.notes[0].noteId !== rEncB.notes[0].noteId,
  );

  // 7. Request without selected encounter
  const rNoEnc = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx({ encounterId: null }),
    prompt: "Provide me clinical note",
  });
  pass(
    "7 no selected encounter → ask to select",
    rNoEnc.found === false && /No encounter is selected/i.test(rNoEnc.message),
  );

  // 8. Original stored content unchanged (HTML stripped for display only)
  pass(
    "8 original content preserved",
    /Reason: headache evaluation/i.test(rImc.message) &&
      /Exam: nonfocal/i.test(rImc.message) &&
      !/Review of Systems:\s*Negative/i.test(rImc.message),
  );

  // 9. No AI-generated replacement wording / structure
  pass(
    "9 response is retrieved-from-database, not generated",
    /retrieved from database, not AI-generated/i.test(rImc.message) &&
      !/ENCOUNTER SUMMARY|ACTIVE ISSUES/i.test(rImc.message),
  );

  // 10. Read-only path uses listClinicalNotes / SELECT only (no write APIs)
  const writes = [];
  const readPool = memoryPool();
  const spyPool = {
    async execute(sql, params) {
      const t = String(sql).trim().toUpperCase();
      if (
        t.startsWith("INSERT") ||
        t.startsWith("UPDATE") ||
        t.startsWith("DELETE") ||
        t.startsWith("MERGE")
      ) {
        writes.push(t.slice(0, 40));
      }
      return readPool.execute(sql, params);
    },
  };
  await retrieveClinicalNotesForPrompt({
    pool: spyPool,
    clinicalContext: ctx(),
    prompt: "Provide me clinical note",
  });
  pass("10 no database writes", writes.length === 0, writes.join("|"));

  // Missing type-specific note
  const rMissingImc = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(
      sampleNotes().filter((n) => n.note_type !== "imc_consult_note"),
    ),
    clinicalContext: ctx(),
    prompt: "Give me IMC consult note",
  });
  pass(
    "missing IMC → no matching saved note (no generate)",
    rMissingImc.found === false &&
      /No matching saved IMC consult note was found for the selected encounter/i.test(
        rMissingImc.message,
      ) &&
      /did not generate/i.test(rMissingImc.message),
  );

  // Progress note specific
  const rProg = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx(),
    prompt: "Provide me progress note",
  });
  pass(
    "progress note request returns progress only",
    rProg.found &&
      /progress_note/i.test(rProg.message) &&
      /cough only/i.test(rProg.message),
  );

  // Explicit latest with multiples
  const rLatest = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx(),
    prompt: "Show my latest clinical note",
  });
  pass(
    "latest with multiples returns most recent saved note",
    rLatest.found &&
      !rLatest.multiple &&
      /imc_consult_note/i.test(rLatest.message),
  );

  // Cross-patient isolation
  const rOther = await retrieveClinicalNotesForPrompt({
    pool: memoryPool(),
    clinicalContext: ctx({ patientId: patientB }),
    prompt: "Provide me clinical note",
  });
  pass("cross-patient isolation", rOther.found === false);

  // Classification still routes as NOTE
  pass(
    "classify Provide me clinical note as NOTE",
    classifyQuestion("Provide me clinical note") === INTENTS.NOTE,
  );

  // listClinicalNotes can still list across encounters when encounterId null
  // (service-level); retrieval path itself requires encounter.
  const listed = await listClinicalNotes(memoryPool(), ctx({ encounterId: null }), {
    anyNoteType: true,
    includeDraft: true,
    statuses: ["Final", "Signed", "Draft"],
    limit: 10,
  });
  pass(
    "service list without encounter still works for tools",
    listed.length >= 2,
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `Results: ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name} — ${f.detail || ""}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
