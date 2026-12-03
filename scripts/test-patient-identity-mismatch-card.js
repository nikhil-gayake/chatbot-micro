/**
 * Patient identity mismatch card payload + marker encoding
 *
 * Usage:
 *   node scripts/test-patient-identity-mismatch-card.js
 */

require("dotenv").config();

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const {
  extractIdentityHintsFromClinicalText,
  evaluateClinicalIdentityMatch,
  buildPatientIdentityMismatchCard,
  encodeIdentityMismatchMarker,
  previewClinicalNoteDraftSave,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  previewStickyNoteSave,
} = require("../services/actions/stickyNoteSaveAction");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";

function ctx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId,
    epoch: 1,
    ...overrides,
  });
}

function memoryPool() {
  const patients = new Map();
  patients.set(patientA, {
    id: patientA,
    first_name: "Madison",
    last_name: "Hill",
    dob: "1978-01-12",
    gender: "F",
    mrn: "MRN00234574",
  });
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    practice_id: practiceA,
    location_name: "TEST LOC",
    location_id: "loc-a",
    mrn: "MRN00234574",
  });
  return {
    patients,
    encounters,
    notes: new Map(),
    async execute(sql, params = []) {
      const text = String(sql);
      if (text.includes("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      if (text.includes("FROM public.patients")) {
        const id = params[params.length - 1];
        const row = patients.get(id);
        return [row ? [row] : []];
      }
      if (text.includes("FROM public.encounters e") && text.includes("WHERE e.id")) {
        const row = encounters.get(params[0]);
        if (
          row &&
          row.patient_id === params[1] &&
          row.practice_id === params[2]
        ) {
          return [[row]];
        }
        return [[]];
      }
      if (text.includes("FROM public.clinical_notes")) return [[]];
      return [[]];
    },
  };
}

async function main() {
  const matching = evaluateClinicalIdentityMatch(
    {
      first_name: "Madison",
      last_name: "Hill",
      mrn: "MRN00234574",
      dob: "1978-01-12",
    },
    "Patient Name: Hill, Madison\nMRN: MRN00234574\nChief complaint: headache.",
  );
  pass("1 matching identity continues (ok)", matching.ok === true);

  const nameMismatch = evaluateClinicalIdentityMatch(
    {
      first_name: "Madison",
      last_name: "Hill",
      mrn: "MRN00234574",
    },
    "Ronald C Oster is a 79-year-old male with atrial fibrillation.\nChief Complaint: Stroke",
  );
  pass(
    "2 different name → mismatch",
    nameMismatch.ok === false && /Ronald C Oster/i.test(nameMismatch.message),
  );

  const mrnMismatch = evaluateClinicalIdentityMatch(
    {
      first_name: "Madison",
      last_name: "Hill",
      mrn: "MRN00234574",
    },
    "Patient Name: Someone Else\nMRN: ZZ-99999\nChief complaint: cough.",
  );
  pass(
    "3 different MRN → mismatch",
    mrnMismatch.ok === false && /ZZ-99999/i.test(mrnMismatch.message),
  );

  const hints = extractIdentityHintsFromClinicalText(
    "Ronald C Oster is a 79-year-old male with atrial fibrillation.",
  );
  pass(
    "4 extract age/gender from intro",
    hints?.fullName === "Ronald C Oster" &&
      hints.age === 79 &&
      hints.gender === "Male",
    JSON.stringify(hints),
  );

  const card = buildPatientIdentityMismatchCard({
    identity: nameMismatch,
    encounter: {
      date_of_service: "2026-11-19",
      location_name: "TEST LOC",
    },
  });
  pass(
    "5 card contract shape",
    card.code === "PATIENT_IDENTITY_MISMATCH" &&
      card.actionBlocked === true &&
      card.verificationRequired === true &&
      card.selectedPatient?.name === "Hill, Madison" &&
      card.selectedPatient?.badge === "TiaMD Selected Patient" &&
      card.documentPatient?.unverified === true &&
      card.documentPatient?.name === "Ronald C Oster" &&
      card.documentPatient?.age === 79 &&
      !Object.prototype.hasOwnProperty.call(card, "patientId") &&
      Array.isArray(card.actions) &&
      card.actions.some((a) => a.id === "change_selected_patient") &&
      card.actions.some((a) => a.id === "review_clinical_text") &&
      !/Continue Anyway/i.test(JSON.stringify(card)),
    JSON.stringify({
      selected: card.selectedPatient?.name,
      document: card.documentPatient?.name,
      age: card.documentPatient?.age,
    }),
  );

  const marker = encodeIdentityMismatchMarker(card);
  pass(
    "6 marker encodes/decodes",
    marker.startsWith("<<CHATBOT_IDENTITY_MISMATCH:") &&
      marker.includes("PATIENT_IDENTITY_MISMATCH"),
  );

  const incompleteCard = buildPatientIdentityMismatchCard({
    identity: {
      ok: false,
      message: "mismatch",
      active: { firstName: "Madison", lastName: "Hill", mrn: "MRN1" },
      hints: { fullName: "Only Name" },
    },
  });
  pass(
    "7 incomplete document demographics omit empty fields",
    incompleteCard.documentPatient?.name === "Only Name" &&
      incompleteCard.documentPatient?.mrn == null &&
      incompleteCard.documentPatient?.dob == null &&
      incompleteCard.documentPatient?.age == null,
  );

  const unclearCard = buildPatientIdentityMismatchCard({
    identity: {
      ok: false,
      message: "unable",
      active: { firstName: "Madison", lastName: "Hill" },
      hints: {},
    },
  });
  pass(
    "8 no reliable document identity → clarification copy",
    unclearCard.documentPatient == null &&
      /Unable to verify the patient identity/i.test(unclearCard.description),
  );

  const aiChatEngine = require("../services/aiChatEngine");
  aiChatEngine.runChatEngine = async () => "Chief Complaint\nCough.";

  const stickyPreview = await previewStickyNoteSave(memoryPool(), ctx(), {
    encounterId,
    clinicalFacts:
      "Ronald C Oster is a 79-year-old male with cough for 3 days. Plan: supportive care and follow up if worsens. Exam alert.",
    hintPrompt: "Generate an IMC Consult Note",
  });
  pass(
    "9 sticky preview mismatch includes card + no write",
    stickyPreview.noop === true &&
      stickyPreview.identityMismatch === true &&
      stickyPreview.identityMismatchCard?.code ===
        "PATIENT_IDENTITY_MISMATCH" &&
      stickyPreview.payload == null,
  );

  const draftPreview = await previewClinicalNoteDraftSave(
    memoryPool(),
    ctx(),
    {
      encounterId,
      noteType: "progress_note",
      clinicalFacts:
        "Patient Name: Ronald C Oster\nMRN: ZZ-1\nChief complaint: cough for several days with fatigue.",
      hintPrompt: "Generate a progress note and save without signing",
    },
  );
  pass(
    "10 draft preview mismatch includes card + no write",
    draftPreview.noop === true &&
      draftPreview.identityMismatch === true &&
      draftPreview.identityMismatchCard?.selectedPatient?.mrn ===
        "MRN00234574",
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `Results: ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    for (const f of failed) console.log(`FAIL detail: ${f.name} — ${f.detail || ""}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
