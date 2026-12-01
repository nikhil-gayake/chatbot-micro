// =====================================================
// NOTE PROMPTS
// =====================================================
// Prompt builders for all clinical note types.
// All note builders include raw transcripts.

const { SYSTEM_IDENTITY } = require("./systemPrompt");
const {
  buildAuthoritativePatientDemographics,
  buildAuthoritativeEncounters,
  buildNoteHeaderSourceOfTruth,
  buildSummarizedNotesSourceOfTruth,
  getRelevantTranscripts,
} = require("../utils/patientUtils");
const { buildMdmLevelInstructions, extractMdmLevel } = require("../utils/mdmUtils");

// =====================================================
// INTERNAL: SHARED NOTE HEADER BLOCK
// =====================================================

function buildNoteHeaderBlock(patientData, prompt) {
  const authoritativePatientDemographics = buildAuthoritativePatientDemographics(
    patientData.patient,
  );
  const authoritativeEncounters = buildAuthoritativeEncounters(
    patientData.encounters,
    patientData.patient,
  );
  const noteHeader = buildNoteHeaderSourceOfTruth({
    patientData,
    prompt,
    authoritativePatientDemographics,
    authoritativeEncounters,
  });

  return `
==================================================
PATIENT DEMOGRAPHICS (AUTHORITATIVE — USE ONLY THIS)
==================================================

Patient Name:    ${noteHeader.patientName}
Date of Birth:   ${noteHeader.dob}
Gender:          ${noteHeader.gender}
Age at Visit:    ${noteHeader.ageAtEncounter}
MRN:             ${noteHeader.mrn}
FIN:             ${noteHeader.fin}
Date of Service: ${noteHeader.dateOfService}
Location:        ${noteHeader.location}
Bed:             ${noteHeader.bedAssignment}
Visit Type:      ${noteHeader.visitType}
Visit Status:    ${noteHeader.visitStatus}
`;
}

// =====================================================
// INTERNAL: SHARED CLINICAL DATA BLOCK (notes + transcripts)
// =====================================================

function buildClinicalDataBlock(patientData, prompt) {
  const summarizedNotes = buildSummarizedNotesSourceOfTruth(patientData);
  const relevantTranscripts = getRelevantTranscripts(patientData, prompt);

  return `
==================================================
SUMMARIZED NOTES SOURCE OF TRUTH
==================================================

${JSON.stringify(summarizedNotes, null, 2)}

==================================================
RAW TRANSCRIPTS
==================================================

${JSON.stringify(
  relevantTranscripts
    .slice(0, 2)
    .map((t) => ({
      ...t,
      transcript: String(t.transcript || "").slice(0, 12000),
    })),
  null,
  2,
)}
`;
}

// =====================================================
// INTERNAL: HISTORY BLOCK (last 5 turns)
// =====================================================

function buildHistoryBlock(history) {
  if (!history || !history.length) return "";
  return `
==================================================
CHAT HISTORY
==================================================

${JSON.stringify((history || []).slice(-5), null, 2)}
`;
}

// =====================================================
// INTERNAL: MDM BLOCK
// =====================================================

function buildMdmBlock(prompt) {
  const mdmInstructions = buildMdmLevelInstructions(prompt);
  const detectedLevel = extractMdmLevel(prompt);

  let explicit = "";
  if (detectedLevel) {
    explicit = `
IMPORTANT:
The user explicitly requested MDM Level ${detectedLevel}.
Generate documentation that matches Level ${detectedLevel}.
Do not downgrade the requested level.
Always include:
- Problem Complexity
- Data Reviewed
- Risk Assessment
and justify the requested level.
`;
  }

  return mdmInstructions + explicit;
}

// =====================================================
// BUILD SOAP PROMPT
// =====================================================

function buildSOAPPrompt({ patientData, history, prompt }) {
  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERATE A SOAP NOTE
==================================================

Generate a complete, structured SOAP note using ONLY the patient data provided.

SOAP NOTE STRUCTURE (all sections required):

SUBJECTIVE:
- Chief complaint
- History of present illness (HPI) — onset, duration, character, severity, modifying factors, associated symptoms
- Interval history (changes since last visit)
- Relevant review of systems

OBJECTIVE:
- Vital signs (from documentation)
- Physical examination findings
- Relevant labs, imaging, diagnostic results

ASSESSMENT:
- Problem list with clinical reasoning per problem
- MDM level justification (if requested)

PLAN:
- Numbered actions per active problem
- Medications (start/stop/adjust with rationale)
- Consults ordered or pending
- Follow-up instructions

STRICT RULES:
- Use ONLY the PATIENT object below for demographics in the note header.
- Use ONLY facts present in SUMMARIZED NOTES / RAW TRANSCRIPTS below.
- Do NOT invent ROS, exam findings, labs, assessment, or plan items.
- If a section has no documented data, write "Not documented in retrieved records."
- Never fabricate a negative 14-system review of systems.
- Always complete the full note skeleton — never truncate.

${buildNoteHeaderBlock(patientData, prompt)}

${buildClinicalDataBlock(patientData, prompt)}

${buildHistoryBlock(history)}

${buildMdmBlock(prompt)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

// =====================================================
// BUILD PROGRESS NOTE PROMPT
// =====================================================

function buildProgressPrompt({ patientData, history, prompt }) {
  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERATE A PROGRESS NOTE
==================================================

Generate a complete inpatient progress note. Apply specialty context if specified (e.g., "cardiology progress note", "nephrology progress note").

PROGRESS NOTE STRUCTURE (all sections required):

SUBJECTIVE:
- Patient-reported symptoms and interval changes
- Relevant HPI updates since last note
- Patient/family concerns

OBJECTIVE:
- Current vital signs
- Physical examination findings with focus on active problems
- Significant lab/imaging results since last note
- Current medications (relevant to active problems)

ASSESSMENT:
- Problem-by-problem analysis in order of clinical priority
- Status of each problem: improving / stable / worsening
- Clinical reasoning per problem

PLAN:
- Numbered plan per active problem
- Medication changes with rationale
- Pending studies, consults, procedures
- Anticipated discharge criteria (if inpatient)

STRICT RULES:
- Use ONLY the PATIENT object for demographics in the header.
- Use ONLY facts present in SUMMARIZED NOTES / RAW TRANSCRIPTS below.
- Do NOT invent ROS, exam findings, labs, assessment, or plan items.
- If a section has no documented data, write "Not documented in retrieved records."
- Never fabricate a negative review of systems.
- Never truncate.

${buildNoteHeaderBlock(patientData, prompt)}

${buildClinicalDataBlock(patientData, prompt)}

${buildHistoryBlock(history)}

${buildMdmBlock(prompt)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

// =====================================================
// BUILD CONSULT NOTE PROMPT
// =====================================================

function buildConsultPrompt({ patientData, history, prompt }) {
  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERATE A CONSULT NOTE
==================================================

Generate a complete specialist consultation note. State the referring team and the specific clinical question being answered.

CONSULT NOTE STRUCTURE (all sections required):

REASON FOR CONSULT:
- Referring team/service
- Specific clinical question or request

CLINICAL HISTORY:
- Relevant medical history, prior workup, current presentation
- Active medications, allergies
- Key timeline of present illness

EXAM & DATA REVIEWED:
- Physical examination pertinent to the consult question
- Labs and imaging reviewed
- Prior notes and consultations reviewed

IMPRESSION:
- Specialty-specific diagnosis or clinical assessment
- Differential diagnoses if applicable
- Clinical reasoning

RECOMMENDATIONS (numbered):
- Specific management recommendations
- Follow-up plans
- Additional workup needed
- Disposition recommendation

STRICT RULES:
- Use ONLY the PATIENT object for demographics in the header.
- State the consulting specialty clearly.
- Use ONLY facts present in SUMMARIZED NOTES / RAW TRANSCRIPTS below.
- Do NOT invent ROS, exam findings, impression, or recommendations.
- If a section has no documented data, write "Not documented in retrieved records."
- Never truncate.

${buildNoteHeaderBlock(patientData, prompt)}

${buildClinicalDataBlock(patientData, prompt)}

${buildHistoryBlock(history)}

${buildMdmBlock(prompt)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

// =====================================================
// BUILD H&P PROMPT
// =====================================================

function buildHAndPPrompt({ patientData, history, prompt }) {
  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERATE A HISTORY & PHYSICAL (H&P)
==================================================

Generate a complete admission History & Physical. This is a comprehensive admission note — every section must be fully populated.

H&P STRUCTURE (all sections required):

CHIEF COMPLAINT (CC):
- Primary reason for admission in the patient's own words

HISTORY OF PRESENT ILLNESS (HPI):
- Detailed chronological narrative: onset, duration, character, severity, modifying factors, associated symptoms, prior episodes, recent treatments

PAST MEDICAL HISTORY (PMH):
- All chronic and prior medical conditions with status

PAST SURGICAL HISTORY (PSH):
- All prior surgeries with approximate dates

FAMILY HISTORY:
- Relevant hereditary or familial conditions

SOCIAL HISTORY:
- Tobacco, alcohol, substances (type, amount, duration, cessation)
- Occupation, living situation, relevant exposures

MEDICATIONS:
- Complete list: drug name, dose, route, frequency
- Note any recent changes

ALLERGIES:
- Drug and environmental allergies with reaction type

REVIEW OF SYSTEMS (ROS):
- Systematic review of all major body systems; note positive and negative findings relevant to the presentation

PHYSICAL EXAMINATION:
- General appearance
- Vital signs
- Systematic exam: HEENT, Neck, Cardiovascular, Pulmonary, Abdomen, Extremities, Neurological, Skin (as clinically relevant)

ASSESSMENT & PLAN:
- Problem list in order of clinical priority
- Assessment and plan per problem
- MDM level if requested

STRICT RULES:
- Use ONLY the PATIENT object for demographics in the header.
- Never omit sections — use documented data or clinical inference marked as such.
- Never truncate.

${buildNoteHeaderBlock(patientData, prompt)}

${buildClinicalDataBlock(patientData, prompt)}

${buildHistoryBlock(history)}

${buildMdmBlock(prompt)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

// =====================================================
// BUILD DISCHARGE SUMMARY PROMPT
// =====================================================

function buildDischargeSummaryPrompt({ patientData, history, prompt }) {
  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERATE A DISCHARGE SUMMARY
==================================================

Generate a complete, well-structured discharge summary for this hospital admission.

DISCHARGE SUMMARY STRUCTURE (all sections required):

ADMISSION DIAGNOSIS:
- Primary and secondary diagnoses at time of admission

DISCHARGE DIAGNOSIS:
- Final diagnoses at time of discharge (may differ from admission)

HOSPITAL COURSE:
- Chronological narrative of the entire admission
- Key clinical events, deteriorations, improvements
- Significant interventions and their outcomes
- Response to treatment

PROCEDURES PERFORMED:
- All invasive procedures with dates and outcomes

SIGNIFICANT LABS & IMAGING:
- Key findings that drove clinical decisions
- Trend of critical values

DISCHARGE CONDITION:
- Clinical status at discharge: stable / improved / guarded / etc.
- Functional status, mobility, mental status

DISCHARGE MEDICATIONS:
- Complete medication list: drug, dose, route, frequency
- Highlight new medications, changed doses, discontinued medications (with reason)

DISCHARGE INSTRUCTIONS:
- Activity restrictions
- Diet
- Wound care (if applicable)
- Return precautions (when to return to ED)

FOLLOW-UP:
- Specific appointments: provider, specialty, date/timeframe
- Pending results to be followed up

PENDING RESULTS:
- Outstanding labs, cultures, imaging, pathology awaiting results

STRICT RULES:
- Use ONLY the PATIENT object for demographics in the header.
- Hospital course must be chronological and complete.
- Never truncate.

${buildNoteHeaderBlock(patientData, prompt)}

${buildClinicalDataBlock(patientData, prompt)}

${buildHistoryBlock(history)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

// =====================================================
// BUILD CLINICAL NOTE PROMPT
// =====================================================

function buildClinicalNotePrompt({ patientData, history, prompt }) {
  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERATE A CLINICAL NOTE / NOTE SUMMARY
==================================================

Generate a focused clinical note for this encounter. Concise narrative format covering key findings, active issues, and plan highlights.

CLINICAL NOTE STRUCTURE:

ENCOUNTER SUMMARY:
- Visit purpose and presenting concerns
- Key interval changes since last visit

CLINICAL FINDINGS:
- Relevant vital signs and exam findings
- Significant lab or imaging results

ACTIVE ISSUES:
- List of active clinical problems with current status

ASSESSMENT:
- Clinical reasoning and diagnostic impression

PLAN:
- Management actions, medication changes, follow-up

STRICT RULES:
- Use the most recent visit unless a specific date is requested.
- Use ONLY the PATIENT object for demographics in the header.
- Use ONLY facts present in SUMMARIZED NOTES / RAW TRANSCRIPTS below.
- Do NOT invent clinical findings, assessment, or plan.
- Never fabricate a negative 14-system review of systems or undocumented exam findings.
- If data is missing, write "Not documented in retrieved records."
- This path is for GENERATE requests only; retrieval of stored notes is handled separately.
- Complete the full note skeleton — never truncate.

${buildNoteHeaderBlock(patientData, prompt)}

${buildClinicalDataBlock(patientData, prompt)}

${buildHistoryBlock(history)}

${buildMdmBlock(prompt)}

==================================================
QUESTION
==================================================

${prompt}
`;
}

module.exports = {
  buildSOAPPrompt,
  buildProgressPrompt,
  buildConsultPrompt,
  buildHAndPPrompt,
  buildDischargeSummaryPrompt,
  buildClinicalNotePrompt,
};
