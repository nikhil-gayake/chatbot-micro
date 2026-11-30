// =====================================================
// CLINICAL HANDLER
// =====================================================
// Handles clinical Q&A: meds, labs, diagnoses, symptoms, treatment plan.

const aiChatEngine = require("../services/aiChatEngine");
const { buildClinicalQAPrompt } = require("../prompts/clinicalPrompts");

async function handleClinicalQA({
  patientData,
  history,
  prompt,
  clinicalUnderstanding = null,
}) {
  const fullPrompt = buildClinicalQAPrompt({
    patientData,
    history,
    prompt,
    clinicalUnderstanding,
  });
  // Property access so tests can stub aiChatEngine.runChatEngine
  return aiChatEngine.runChatEngine(fullPrompt);
}

module.exports = { handleClinicalQA };
