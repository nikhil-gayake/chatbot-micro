// =====================================================
// ANALYTICS PROMPTS
// =====================================================
// Prompt builder for population/stats questions.
// Uses ONLY encounter history — no notes, no transcripts.

const { SYSTEM_IDENTITY } = require("./systemPrompt");
const {
  buildAuthoritativeEncounters,
} = require("../utils/patientUtils");

// =====================================================
// BUILD ANALYTICS PROMPT
// =====================================================

function buildAnalyticsPrompt({ patientData, history, prompt }) {
  const authoritativeEncounters = buildAuthoritativeEncounters(
    patientData.encounters,
    patientData.patient,
  );

  return `
${SYSTEM_IDENTITY}

==================================================
TASK: ANALYTICS / POPULATION QUESTION
==================================================

You are answering a population-level or statistical question about this patient's encounter history.
Be honest about data limitations — you only have the encounters listed below.
Calculate, count, and reason from available data. Do not fabricate statistics.

ANALYTICS GUIDANCE:

DATA AVAILABLE:
- You have access to the encounter list below (dates, visit types, locations, statuses).
- You do NOT have access to lab values, medication lists, or clinical notes for this query.
- Be explicit about the time range you are using for any calculation.

WHAT YOU CAN DO:
- Count encounters by type, date range, location, or status.
- Identify readmissions (encounters within N days of a prior discharge for related diagnosis).
- Calculate length-of-stay estimates from admission/discharge dates in the encounter data.
- Identify patterns across multiple encounters.
- Flag quality measure gaps based on documented visit information.

WHAT YOU CANNOT DO:
- Report specific lab values (not available in encounter data).
- Confirm diagnoses not documented in encounter fields.
- Generate statistics beyond what the encounter list supports.

FORMATTING:
- Lead with the direct answer (number, percentage, or finding).
- Show your calculation or reasoning.
- State the data source and time range explicitly.
- If the data is insufficient to answer accurately, say so clearly.
- Never truncate.

==================================================
ENCOUNTER HISTORY (complete — use this for all calculations)
==================================================

${JSON.stringify(
  authoritativeEncounters.map((e) => ({
    id: e.id,
    dateOfService: e.dateOfServiceDisplay,
    visitType: e.visitType,
    visitStatus: e.visitStatus,
    location: e.location,
    mrn: e.mrn,
    fin: e.fin,
    ageAtEncounter: e.ageAtEncounter,
  })),
  null,
  2,
)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

module.exports = { buildAnalyticsPrompt };
