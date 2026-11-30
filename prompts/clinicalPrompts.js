// =====================================================
// CLINICAL QA PROMPTS
// =====================================================
// Prompt builder for clinical question-and-answer.
// Does NOT include raw transcripts (summarized notes only)
// unless question is about labs/imaging/findings.

const { SYSTEM_IDENTITY } = require("./systemPrompt");
const {
  buildAuthoritativePatientDemographics,
  buildAuthoritativeEncounters,
  buildSummarizedNotesSourceOfTruth,
} = require("../utils/patientUtils");
const {
  understandClinicalQuestion,
  CLINICAL_FOCUSES,
} = require("../services/clinicalQuestionUnderstanding");
const { truncateHistoryForPrompt } = require("../utils/conversationHistory");

function shouldIncludeEncounters(understanding) {
  if (!understanding) return true;
  const focus = understanding.primaryFocus;
  if (focus === CLINICAL_FOCUSES.DEMOGRAPHICS) return false;
  if (focus === CLINICAL_FOCUSES.GENERAL_KNOWLEDGE) return false;
  return (
    !understanding.sectionsToInclude?.length ||
    understanding.sectionsToInclude.includes("encounters") ||
    understanding.sectionsToInclude.includes("clinicalNotes") ||
    understanding.sectionsToInclude.includes("appointments") ||
    focus === CLINICAL_FOCUSES.MEDICAL_HISTORY
  );
}

function shouldIncludeNotes(understanding) {
  if (!understanding) return true;
  const focus = understanding.primaryFocus;
  if (focus === CLINICAL_FOCUSES.DEMOGRAPHICS) return false;
  if (focus === CLINICAL_FOCUSES.GENERAL_KNOWLEDGE) return false;
  if (focus === CLINICAL_FOCUSES.ENCOUNTERS) return false;
  if (focus === CLINICAL_FOCUSES.APPOINTMENTS) return false;
  return true;
}

// =====================================================
// BUILD CLINICAL QA PROMPT
// =====================================================

function buildClinicalQAPrompt({
  patientData,
  history,
  prompt,
  clinicalUnderstanding = null,
}) {
  const understanding =
    clinicalUnderstanding ||
    understandClinicalQuestion(prompt, { hasSelectedPatient: true });

  const authoritativePatientDemographics = buildAuthoritativePatientDemographics(
    patientData.patient,
  );
  const authoritativeEncounters = buildAuthoritativeEncounters(
    patientData.encounters,
    patientData.patient,
  );
  const summarizedNotes = buildSummarizedNotesSourceOfTruth(patientData);

  const encounterList = shouldIncludeEncounters(understanding)
    ? authoritativeEncounters.map((e) => ({
        dateOfService: e.dateOfServiceDisplay,
        visitType: e.visitType,
        location: e.location,
      }))
    : [];

  const notesBlock = shouldIncludeNotes(understanding)
    ? summarizedNotes
    : [];

  const promptHistory = truncateHistoryForPrompt(history || []);

  return `
${SYSTEM_IDENTITY}

==================================================
TASK: ANSWER A CLINICAL QUESTION
==================================================

You are answering a focused clinical question about this patient.
Think like a senior physician. Be precise, complete, and clinically useful.
Format for rapid reading: lead with the direct answer, then supporting details.

==================================================
DETECTED CLINICAL FOCUS
==================================================

Primary focus: ${understanding.primaryFocus}
Focuses: ${(understanding.focuses || []).join(", ")}
Source guidance: ${understanding.sourceGuidance}

Prefer answering from the sections relevant to this focus.
If the needed fact is not in the provided records: say "Not documented in available records" — never fabricate.

CLINICAL QUESTION GUIDANCE:

HOSPITALIZATION & ADMISSION:
- Admission reason → primary diagnosis from encounters + clinical presentation from notes.
- Hospitalization summary → chronological: admission, key clinical events, interventions, current status, trajectory.
- Last 24 hours → compare most recent note to the prior one. Highlight changes in vitals, labs, meds, clinical status.

CLINICAL STATUS & PROBLEMS:
- Symptoms improved → compare current documented status vs admission presentation. Give specific evidence.
- Unresolved issues → list open problems, pending diagnostics, incomplete plans.
- Major issues → rank active clinical problems by priority with brief reasoning per problem.
- Current treatment plan → extract from the plan section of the most recent note.
- Active diagnoses → list all confirmed, working, and differential diagnoses across notes and encounters.

MEDICATIONS & ALLERGIES:
- Current medications → extract all medications from the most recent note. List drug, dose, route, frequency when documented.
- Stopped medications → identify discontinued meds; include reason if documented.
- Allergies → list all documented allergies with reaction type/severity when available.

LABS & IMAGING:
- Latest lab value → find most recent documented result. If exact number not present, state clinical trend or context.
- Imaging findings → extract the impression or key findings for the specific study from notes.
- Supporting findings for a diagnosis → pull specific evidence: history, exam, labs, imaging, trajectory.

DISCHARGE PLANNING:
- Discharge candidates → stable status, resolved primary dx, completed IV-to-PO, arranged follow-up.
- Urgent attention needed → worsening vitals, critical new findings, escalating symptoms, concerning trajectory.
- Discharge delaying factors → outstanding labs, consults, social work, PT/OT clearance, IV antibiotics, medication adjustments.

RISK & QUALITY:
- Risk factors → documented chronic conditions, clinical findings, lifestyle factors that increase morbidity/mortality.
- Quality gaps → missing standard documentation: VTE prophylaxis, fall risk, glycemic control, sepsis bundle, smoking cessation.

FORMATTING:
- Use headers, bullets, and tables where they aid rapid reading.
- Lead with the direct answer, then supporting details.
- If a specific value is not documented: state "Not documented in available records" — never fabricate.
- Always complete the full response. Never truncate.

==================================================
PATIENT (AUTHORITATIVE)
==================================================

${JSON.stringify(patientData.patient, null, 2)}

Patient Name:  ${authoritativePatientDemographics.firstName} ${authoritativePatientDemographics.lastName}
Date of Birth: ${authoritativePatientDemographics.dobDisplay}
Gender:        ${authoritativePatientDemographics.gender}

==================================================
ENCOUNTER HISTORY (minimal)
==================================================

${JSON.stringify(encounterList, null, 2)}

==================================================
SUMMARIZED NOTES SOURCE OF TRUTH
==================================================

${JSON.stringify(notesBlock, null, 2)}

==================================================
CHAT HISTORY (budgeted)
==================================================

${JSON.stringify(promptHistory, null, 2)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

module.exports = { buildClinicalQAPrompt };
