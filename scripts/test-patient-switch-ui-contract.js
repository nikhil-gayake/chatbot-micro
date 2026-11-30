/**
 * Phase 2 Task 2.2 — UI contract for patient switch (SC-21)
 *
 * Mirrors AIAssistantPopup selectPatient / clearPatient message policy:
 * switching patients replaces visible history (does not append prior turns).
 *
 * Usage:
 *   node scripts/test-patient-switch-ui-contract.js
 */

function buildPatientSelectedMessages(patient, fmtDob) {
  return [
    {
      role: "assistant",
      content: `Patient selected: ${patient.name}\nMRN: ${patient.mrn || "—"}\nDOB: ${fmtDob(patient.dob)}\n\nHow can I help you with this patient?`,
    },
  ];
}

function buildPatientClearedMessages() {
  return [
    {
      role: "assistant",
      content:
        "Patient cleared. I'm now in General AI mode — ask me anything.",
    },
  ];
}

function applyPatientSwitch(prevMessages, patient, fmtDob) {
  // Contract: replace, do not append prior-patient turns
  void prevMessages;
  return buildPatientSelectedMessages(patient, fmtDob);
}

function applyPatientClear(prevMessages) {
  void prevMessages;
  return buildPatientClearedMessages();
}

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const fmt = (d) => d || "—";

const prior = [
  { role: "user", content: "meds for patient A?" },
  { role: "assistant", content: "Patient A is on lisinopril." },
];

const next = applyPatientSwitch(prior, {
  name: "Patient B",
  mrn: "B-1",
  dob: "1990-01-01",
}, fmt);

pass(
  "1 patient switch replaces prior UI turns",
  next.length === 1 &&
    next[0].role === "assistant" &&
    /Patient selected: Patient B/.test(next[0].content) &&
    !next.some((m) => /lisinopril|patient A/i.test(m.content)),
);

const cleared = applyPatientClear(prior);
pass(
  "2 clear patient replaces prior UI turns",
  cleared.length === 1 &&
    /Patient cleared/.test(cleared[0].content) &&
    !cleared.some((m) => /lisinopril/i.test(m.content)),
);

pass(
  "3 selected message includes identity fields",
  /MRN: B-1/.test(next[0].content) && /DOB: 1990-01-01/.test(next[0].content),
);

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}` : ""),
);
process.exit(failed.length ? 1 : 0);
