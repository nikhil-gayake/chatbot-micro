// =====================================================
// ENCOUNTER LIST HANDLER
// =====================================================
// Deterministic encounter listing — never falls through to generic Gemini.

const { executeTool } = require("../services/toolRegistry");
require("../services/tools/readOnlyClinicalTools");

const NO_PATIENT_MESSAGE =
  "Please select a patient first to view their encounter list.";

const EMPTY_MESSAGE =
  "No encounters were found in the retrieved records for this patient.";

function formatEncounterListResult(payload) {
  if (!payload?.found || !Array.isArray(payload.encounters) || !payload.encounters.length) {
    return EMPTY_MESSAGE;
  }

  const blocks = payload.encounters.map((e, index) => {
    const date = e.dateOfService || "Date unknown";
    const status = e.visitStatus || null;
    const headline = status ? `${index + 1}. ${date} · ${status}` : `${index + 1}. ${date}`;

    const detailBits = [
      e.visitType || null,
      e.location || null,
    ].filter(Boolean);
    const detailLine = detailBits.length ? `   ${detailBits.join(" · ")}` : null;
    const providerLine = e.providerName ? `   Provider: ${e.providerName}` : null;
    // Keep "Encounter ID:" label — action resolver reads it from chat history
    const idLine = e.encounterId ? `   Encounter ID: ${e.encounterId}` : null;

    return [headline, detailLine, providerLine, idLine].filter(Boolean).join("\n");
  });

  const header =
    `Encounters — ${payload.count} shown` +
    (payload.limit ? ` (limit ${payload.limit})` : "");

  return [header, "", ...blocks].join("\n\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * Run get_patient_encounters under trusted ClinicalContext and format text.
 * Does not call Gemini for the list itself.
 */
async function handleEncounterList({
  clinicalContext,
  pool,
  expectedEpoch = null,
  assertContextActive = null,
  args = {},
}) {
  if (!clinicalContext?.patientId || !clinicalContext?.practiceId) {
    return NO_PATIENT_MESSAGE;
  }

  const exec = await executeTool("get_patient_encounters", args, {
    clinicalContext,
    pool,
    expectedEpoch,
    assertContextActive,
  });

  if (!exec.ok) {
    if (exec.status === 409) {
      return "Clinical context changed. Please refresh the patient session and try again.";
    }
    if (exec.status === 401 || exec.status === 403 || exec.status === 404) {
      return "Access denied for this patient encounter list.";
    }
    return "Unable to retrieve encounters for this patient right now.";
  }

  return formatEncounterListResult(exec.result);
}

module.exports = {
  handleEncounterList,
  formatEncounterListResult,
  NO_PATIENT_MESSAGE,
  EMPTY_MESSAGE,
};
