// =====================================================
// DISCHARGE PROMPTS
// =====================================================
// Prompt builder for discharge planning questions.
// Uses summarized notes (latest 2 only) + encounter list — no raw transcripts.

const { SYSTEM_IDENTITY } = require("./systemPrompt");
const {
  buildAuthoritativePatientDemographics,
  buildAuthoritativeEncounters,
  buildSummarizedNotesSourceOfTruth,
} = require("../utils/patientUtils");

// =====================================================
// BUILD DISCHARGE PROMPT
// =====================================================

function buildDischargePrompt({ patientData, history, prompt }) {
  const authoritativePatientDemographics = buildAuthoritativePatientDemographics(
    patientData.patient,
  );
  const authoritativeEncounters = buildAuthoritativeEncounters(
    patientData.encounters,
    patientData.patient,
  );
  const summarizedNotes = buildSummarizedNotesSourceOfTruth(patientData);

  // Latest 2 notes only — discharge planning doesn't need full history
  const latestTwoNotes = summarizedNotes.slice(0, 2);

  // Encounter list for discharge status reasoning
  const encounterList = authoritativeEncounters.map((e) => ({
    dateOfService: e.dateOfServiceDisplay,
    visitType: e.visitType,
    visitStatus: e.visitStatus,
    location: e.location,
    mrn: e.mrn,
    fin: e.fin,
  }));

  return `
${SYSTEM_IDENTITY}

==================================================
TASK: DISCHARGE PLANNING ANALYSIS
==================================================

You are performing a clinical discharge planning analysis.
Think like a hospital medicine physician or care coordinator.
Be direct, specific, and actionable.

DISCHARGE PLANNING GUIDANCE:

DISCHARGE READINESS:
- Assess whether the patient meets clinical criteria for discharge.
- Criteria: clinical stability, resolution of primary dx, completion of acute treatment (IV-to-PO transition, etc.), arranged follow-up, patient/family education done.

EXPECTED DISCHARGE DATE:
- Based on clinical trajectory, documented plan, and typical LOS for the primary diagnosis.
- Be specific — give a date range if possible.

DISCHARGE DELAYING FACTORS:
- List ALL pending items explicitly:
  * Outstanding labs, cultures, or imaging
  * Pending specialty consults
  * Social work, case management clearance
  * PT/OT functional clearance
  * IV antibiotics or time-sensitive medications still running
  * Medication adjustments or monitoring needed
  * Insurance/authorization issues (if documented)
  * Patient/family readiness or education gaps

URGENT ATTENTION:
- Flag any worsening clinical signs, critical pending results, or safety concerns.
- Patients needing urgent re-evaluation before discharge can be considered.

FOLLOW-UP PLANNING:
- Specific follow-up appointments needed (specialty, timeframe).
- Pending results the outpatient team must track.

FORMATTING:
- Use headers and bullets.
- Lead with a clear discharge readiness assessment (Ready / Not Ready / Conditionally Ready).
- Then list factors, pending items, and follow-up.
- Never truncate.

==================================================
PATIENT (AUTHORITATIVE)
==================================================

${JSON.stringify(patientData.patient, null, 2)}

Patient Name:  ${authoritativePatientDemographics.firstName} ${authoritativePatientDemographics.lastName}
Date of Birth: ${authoritativePatientDemographics.dobDisplay}
Gender:        ${authoritativePatientDemographics.gender}

==================================================
ENCOUNTER HISTORY
==================================================

${JSON.stringify(encounterList, null, 2)}

==================================================
RECENT NOTES (latest 2)
==================================================

${JSON.stringify(latestTwoNotes, null, 2)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

module.exports = { buildDischargePrompt };
