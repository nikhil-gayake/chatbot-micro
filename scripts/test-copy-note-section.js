/**
 * Scenario 8A — copy/show original, summarized, attestation (read-only)
 *
 * Usage:
 *   node scripts/test-copy-note-section.js
 */

require("dotenv").config();
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const encounterOther = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  SECTION,
  detectCopyNoteSectionIntent,
  extractAttestationSection,
  buildCopySectionMessage,
} = require("../services/noteSectionCopy");
const {
  detectSaveClinicalNoteDraftIntent,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  clearMethodsForTests,
  getMethod,
  prepareMethodCall,
  executeMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  METHOD_NAME,
  ensureCopyNoteSectionMethod,
} = require("../services/apiMethods/methods/copyNoteSectionMethod");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("../services/apiMethods/methods/saveClinicalNoteDraftMethod");
const {
  ensureSummarizeStickyNoteMethod,
  detectSummarizeStickyIntent,
} = require("../services/apiMethods/methods/summarizeStickyNoteMethod");
const {
  handleSupportedWorkflowAction,
} = require("../handlers/actionHandler");

function ctx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    encounterId,
    ...overrides,
  });
}

function memoryPool({ withNote = true, noteOverrides = {} } = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Not Seen",
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceA,
    location_name: "TEST",
  });
  encounters.set(encounterOther, {
    id: encounterOther,
    patient_id: patientB,
    visit_status: "Not Seen",
    date_of_service: "2026-11-18",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceA,
    location_name: "TEST",
  });

  const noteRow = withNote
    ? {
        note_id: "note-1",
        encounter_id: encounterId,
        note_type: "progress_note",
        specialty: "General Medicine",
        dos: "2026-11-19",
        status: "Draft",
        source: null,
        updated_at: "2026-11-19T12:00:00Z",
        patient_id: patientA,
        encounter_mrn: "MRN1",
        encounter_dos: "2026-11-19",
        visit_status: "Not Seen",
        practice_id: practiceA,
        transcription_session_id: "ts1",
        raw_transcript:
          noteOverrides.raw_transcript ??
          "<p>ORIGINAL: cough for 3 days. Plan supportive care.</p>",
        summarized_text:
          noteOverrides.summarized_text ??
          [
            "<p>SUMMARY: Viral URI symptoms.</p>",
            "<p>Plan: supportive care.</p>",
            "<p>ATTENDING PHYSICIAN ATTESTATION</p>",
            "<p>I personally saw and examined the patient.</p>",
          ].join(""),
        is_original_deleted: noteOverrides.is_original_deleted ?? false,
        is_summary_deleted: noteOverrides.is_summary_deleted ?? false,
      }
    : null;

  let writeAttempts = 0;

  return {
    encounters,
    noteRow,
    get writeAttempts() {
      return writeAttempts;
    },
    async execute(sql, params = []) {
      const text = String(sql);

      if (
        /\b(INSERT|UPDATE|DELETE)\b/i.test(text) &&
        !/chatbot_action/i.test(text)
      ) {
        writeAttempts += 1;
      }

      if (text.includes("FROM public.encounters e") && text.includes("WHERE e.id")) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const row = encounters.get(id);
        if (
          row &&
          row.patient_id === patientId &&
          row.practice_id === practiceId &&
          !row.is_delete
        ) {
          return [[row]];
        }
        return [[]];
      }

      if (text.includes("FROM public.clinical_notes cn")) {
        if (!noteRow) return [[]];
        const eid = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        if (
          noteRow.encounter_id === eid &&
          noteRow.patient_id === patientId &&
          noteRow.practice_id === practiceId
        ) {
          return [[noteRow]];
        }
        return [[]];
      }

      if (text.includes("SELECT 1 AS ok")) {
        const patientId = params[0];
        const practiceId = params[1];
        const ok = [...encounters.values()].some(
          (e) => e.patient_id === patientId && e.practice_id === practiceId,
        );
        return [ok ? [{ ok: 1 }] : []];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureSaveClinicalNoteDraftMethod();
  ensureCopyNoteSectionMethod();
  ensureSummarizeStickyNoteMethod();

  // --- Intent detection ---
  pass(
    "1 detect copy original",
    detectCopyNoteSectionIntent("Copy the original note")?.section ===
      SECTION.ORIGINAL,
  );
  pass(
    "2 detect copy summarized",
    detectCopyNoteSectionIntent(
      "Give me the summarized note for copying",
    )?.section === SECTION.SUMMARY,
  );
  pass(
    "3 detect copy attestation",
    detectCopyNoteSectionIntent("Extract and show the attestation")
      ?.section === SECTION.ATTESTATION,
  );
  pass(
    "4 show original for copy",
    detectCopyNoteSectionIntent(
      "Show me the original note so I can copy it",
    )?.section === SECTION.ORIGINAL,
  );
  pass(
    "5 save draft not stolen by copy",
    detectCopyNoteSectionIntent(
      "Generate and save the clinical note without signing",
    ) == null &&
      Boolean(
        detectSaveClinicalNoteDraftIntent(
          "Generate and save the clinical note without signing",
        ),
      ),
  );
  pass(
    "6 summarize not stolen by copy intent",
    detectCopyNoteSectionIntent("Summarize the sticky note") == null &&
      Boolean(detectSummarizeStickyIntent("Summarize the sticky note")),
  );

  // --- Attestation extraction ---
  const htmlWithAttestation = [
    "<p>Summary body before.</p>",
    "<p>ATTENDING PHYSICIAN ATTESTATION</p>",
    "<p>I personally examined the patient.</p>",
  ].join("");
  const att = extractAttestationSection(htmlWithAttestation);
  pass(
    "7 extract attestation from HTML",
    att.found &&
      /ATTENDING PHYSICIAN ATTESTATION/i.test(att.text) &&
      /personally examined/i.test(att.text) &&
      !/Summary body before/i.test(att.text),
    att.text.slice(0, 80),
  );

  const plainAtt = extractAttestationSection(
    "HPI ok.\nRESIDENT ATTESTATION\nSeen and agreed.",
  );
  pass(
    "8 extract resident attestation plain",
    plainAtt.found &&
      /RESIDENT ATTESTATION/i.test(plainAtt.text) &&
      !/^HPI ok/i.test(plainAtt.text),
  );

  pass(
    "9 missing attestation",
    extractAttestationSection("<p>Only summary, no attest.</p>").found ===
      false,
  );

  pass(
    "10 empty / malformed",
    extractAttestationSection("").found === false &&
      extractAttestationSection("<p></p>").found === false,
  );

  const malformed = extractAttestationSection(
    "<div><span>ATTENDING PHYSICIAN ATTESTATION</span><span>Signed.</span></div>",
  );
  pass(
    "11 nested HTML attestation",
    malformed.found && /ATTENDING PHYSICIAN ATTESTATION/i.test(malformed.text),
  );

  // --- Message builder ---
  const origMsg = buildCopySectionMessage({
    section: SECTION.ORIGINAL,
    originalText: "ORIGINAL BODY",
    encounterId,
    noteId: "note-1",
  });
  pass(
    "12 original message labeled",
    origMsg.ok &&
      /ORIGINAL NOTE/.test(origMsg.message) &&
      /ORIGINAL BODY/.test(origMsg.message) &&
      /Copy button/i.test(origMsg.message),
  );

  const missSum = buildCopySectionMessage({
    section: SECTION.SUMMARY,
    summaryText: "",
    encounterId,
  });
  pass("13 missing summary message", missSum.ok === false);

  const missAtt = buildCopySectionMessage({
    section: SECTION.ATTESTATION,
    summaryHtml: "<p>No attest here</p>",
    encounterId,
  });
  pass(
    "14 missing attestation message",
    missAtt.ok === false && /not present/i.test(missAtt.message),
  );

  // --- Method registration / execute ---
  pass("15 method registered", Boolean(getMethod(METHOD_NAME)));

  const pool = memoryPool();
  const clinicalContext = ctx();

  const prepared = await prepareMethodCall(METHOD_NAME, {
    clinicalContext,
    payload: {
      section: SECTION.ORIGINAL,
      hintPrompt: "Copy the original note",
    },
    history: [],
    pool,
  });
  pass(
    "16 prepare resolves encounter from context",
    prepared.ok && prepared.payload.encounterId === encounterId,
  );

  const execOrig = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.ORIGINAL },
    pool,
  });
  pass(
    "17 copy original note",
    execOrig.ok &&
      /ORIGINAL NOTE/.test(execOrig.result.message) &&
      /cough for 3 days/i.test(execOrig.result.message) &&
      execOrig.result.readOnly === true,
  );

  const execSum = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.SUMMARY },
    pool,
  });
  pass(
    "18 copy summarized note",
    execSum.ok &&
      /SUMMARIZED NOTE/.test(execSum.result.message) &&
      /Viral URI/i.test(execSum.result.message),
  );

  const execAtt = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.ATTESTATION },
    pool,
  });
  pass(
    "19 copy attestation only",
    execAtt.ok &&
      /ATTENDING PHYSICIAN ATTESTATION/.test(execAtt.result.message) &&
      !/Viral URI/i.test(execAtt.result.message) &&
      /personally saw/i.test(execAtt.result.message),
  );

  // Missing note
  const poolEmpty = memoryPool({ withNote: false });
  const execMissing = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.ORIGINAL },
    pool: poolEmpty,
  });
  pass(
    "20 missing note",
    execMissing.ok &&
      execMissing.result.ok === false &&
      /No clinical note/i.test(execMissing.result.message),
  );

  // Missing original
  const poolNoOrig = memoryPool({
    noteOverrides: { raw_transcript: "", is_original_deleted: true },
  });
  const execNoOrig = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.ORIGINAL },
    pool: poolNoOrig,
  });
  pass(
    "21 missing original content",
    execNoOrig.result.ok === false &&
      /No original note content/i.test(execNoOrig.result.message),
  );

  // Missing summary
  const poolNoSum = memoryPool({
    noteOverrides: { summarized_text: "", is_summary_deleted: true },
  });
  const execNoSum = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.SUMMARY },
    pool: poolNoSum,
  });
  pass(
    "22 missing summary",
    execNoSum.result.ok === false &&
      /No summarized note content/i.test(execNoSum.result.message),
  );

  // Missing attestation
  const poolNoAtt = memoryPool({
    noteOverrides: {
      summarized_text: "<p>Summary only without attestation heading.</p>",
    },
  });
  const execNoAtt = await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.ATTESTATION },
    pool: poolNoAtt,
  });
  pass(
    "23 missing attestation section",
    execNoAtt.result.ok === false &&
      /not present/i.test(execNoAtt.result.message),
  );

  // Ambiguous / missing encounter
  const prepAmb = await prepareMethodCall(METHOD_NAME, {
    clinicalContext: ctx({ encounterId: null }),
    payload: {
      section: SECTION.ORIGINAL,
      hintPrompt: "Copy the original note",
    },
    history: [],
    pool: memoryPool(),
  });
  // sole encounter in listPatientEncounters — our memory pool doesn't implement list;
  // resolve may leave encounter missing → needsInput
  pass(
    "24 missing encounter needs input or resolves",
    prepAmb.ok === true || prepAmb.needsInput === true,
    prepAmb.ok ? "resolved" : "needsInput",
  );

  // Wrong patient encounter
  let crossPatient = false;
  try {
    await executeMethod(METHOD_NAME, {
      clinicalContext: ctx({ patientId: patientA }),
      payload: { encounterId: encounterOther, section: SECTION.ORIGINAL },
      pool: memoryPool(),
    });
  } catch (err) {
    crossPatient = /not found|403|404|access denied/i.test(
      String(err.message),
    );
  }
  pass("25 patient/encounter mismatch rejected", crossPatient);

  // Wrong practice
  let wrongPractice = false;
  try {
    await executeMethod(METHOD_NAME, {
      clinicalContext: ctx({ practiceId: practiceB }),
      payload: { encounterId, section: SECTION.ORIGINAL },
      pool: memoryPool(),
    });
  } catch (err) {
    wrongPractice = /not found|403|404|access denied/i.test(
      String(err.message),
    );
  }
  pass("26 unauthorized practice rejected", wrongPractice);

  // Read-only: no clinical writes
  const poolWriteWatch = memoryPool();
  await executeMethod(METHOD_NAME, {
    clinicalContext,
    payload: { encounterId, section: SECTION.SUMMARY },
    pool: poolWriteWatch,
  });
  pass(
    "27 read-only no POST/PUT/sign writes",
    poolWriteWatch.writeAttempts === 0,
    `writes=${poolWriteWatch.writeAttempts}`,
  );

  // Handler end-to-end
  const reply = await handleSupportedWorkflowAction({
    pool: memoryPool(),
    clinicalContext,
    prompt: "Copy the attestation",
    history: [],
    contextEpoch: 1,
    forceRoute: true,
    preRouted: {
      methodName: METHOD_NAME,
      payload: { encounterId, section: SECTION.ATTESTATION },
      source: "test",
    },
  });
  pass(
    "28 handler returns attestation text",
    typeof reply === "string" &&
      /ATTENDING PHYSICIAN ATTESTATION/.test(reply) &&
      /Copy button/i.test(reply),
  );

  // Copy button content is plain assistant text — already verified labels.
  // Existing MsgActions copies message content; no chatbot change required.
  pass(
    "29 copy-button-ready response (labeled plain text)",
    /-----\n[\s\S]+\n-----/.test(String(reply)),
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
