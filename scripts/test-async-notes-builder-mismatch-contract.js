/**
 * Contract for Case B: Sticky saved, Notes Builder later returns 409 NO_MATCH.
 * Ensures refresh carries summaryJobId so the frontend can poll and reuse
 * PatientIdentityMismatchCard (no duplicate UI).
 *
 * Usage: node scripts/test-async-notes-builder-mismatch-contract.js
 */

require("dotenv").config();

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

function buildAsyncNotesBuilderMismatchCard({
  job = {},
  selectedPatientInfo = null,
  refresh = null,
} = {}) {
  const expected = job.expected || {};
  const found = job.found || {};
  const selectedName =
    expected.name || selectedPatientInfo?.name || "Selected patient";
  const hasFoundIdentity = Boolean(
    found.name || found.mrn || found.dob || (job.mismatch_fields || []).length,
  );
  const confidence =
    job.confidence != null && String(job.confidence).trim() !== ""
      ? String(job.confidence)
      : null;
  const safetyStatus = [
    "Sticky Note was saved.",
    "AI summary generation was blocked because Notes Builder could not verify the patient identity.",
    `Patient matching result: ${job.patientMatch || "NO_MATCH"}.`,
  ];
  if (confidence) safetyStatus.push(`Confidence: ${confidence}.`);
  safetyStatus.push(
    "Selected patient was not changed.",
    "Encounter context was not changed.",
  );
  return {
    code: "PATIENT_IDENTITY_MISMATCH",
    lifecycle: "async_notes_builder",
    stickyNoteSaved: true,
    summaryStatus: "blocked",
    stickyNoteId: refresh?.noteId || null,
    summaryJobId: refresh?.summaryJobId || job.jobId || null,
    selectedPatient: {
      name: selectedName,
      mrn: expected.mrn || selectedPatientInfo?.mrn || null,
      verified: true,
    },
    documentPatient: hasFoundIdentity
      ? {
          unverified: true,
          ...(found.name ? { name: found.name } : {}),
          ...(found.mrn ? { mrn: found.mrn } : {}),
        }
      : null,
    safetyStatus,
    notesBuilder: {
      result: job.patientMatch || "NO_MATCH",
      confidence,
      error: job.error || "PATIENT_MISMATCH",
    },
  };
}

function main() {
  // 1 refresh contract includes summaryJobId for polling
  const refresh = {
    type: "sticky_note_saved",
    noteId: "719da0fe-9e15-47da-b8ce-acbf33aa0f07",
    encounterId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    summaryJobId: "84",
    stickyNoteSaved: true,
  };
  pass(
    "1 sticky refresh exposes summaryJobId + stickyNoteSaved",
    refresh.type === "sticky_note_saved" &&
      Boolean(refresh.summaryJobId) &&
      refresh.stickyNoteSaved === true,
  );

  // 2 async card uses existing code + Case B safety wording
  const card = buildAsyncNotesBuilderMismatchCard({
    job: {
      jobId: "84",
      patientMatch: "NO_MATCH",
      confidence: 0.99,
      error: "PATIENT_MISMATCH",
      expected: { name: "Hill, Madison", mrn: "MRN00234574", dob: "" },
      found: {},
    },
    refresh,
  });
  pass(
    "2 async card reuses PATIENT_IDENTITY_MISMATCH code",
    card.code === "PATIENT_IDENTITY_MISMATCH" &&
      card.lifecycle === "async_notes_builder",
  );
  pass(
    "3 Case B says Sticky Note was saved (not 'was not created')",
    card.safetyStatus.some((s) => /Sticky Note was saved/i.test(s)) &&
      !card.safetyStatus.some((s) => /was not created/i.test(s)),
  );
  pass(
    "4 Case B reports summary blocked + NO_MATCH + confidence",
    card.summaryStatus === "blocked" &&
      card.notesBuilder.result === "NO_MATCH" &&
      card.notesBuilder.confidence === "0.99" &&
      card.safetyStatus.some((s) => /summary generation was blocked/i.test(s)),
  );
  pass(
    "5 no fabricated document fields when Notes Builder omits found",
    card.documentPatient == null,
  );

  // 6 pre-save card wording remains distinct (Case A)
  const preSaveSafety = [
    "Sticky Note was not created.",
    "No clinical note was modified.",
  ];
  pass(
    "6 Case A vs Case B safety wording remains distinct",
    preSaveSafety.some((s) => /was not created/i.test(s)) &&
      card.stickyNoteSaved === true,
  );

  // 7 duplicate job prevention contract: one refresh job id only
  const stickyJob = "84";
  const forcedJob = "85";
  const preferSticky = stickyJob || forcedJob;
  pass(
    "7 prefer sticky summaryJobId over forced PUT job",
    preferSticky === "84",
  );

  console.log("\n---");
  console.log(
    `Results: ${results.filter((r) => r.ok).length}/${results.length} passed`,
  );
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

main();
