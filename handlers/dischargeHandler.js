// =====================================================
// DISCHARGE HANDLER
// =====================================================
// Handles discharge planning questions.

const { runChatEngine } = require("../services/aiChatEngine");
const { buildDischargePrompt } = require("../prompts/dischargePrompts");

async function handleDischarge({ patientData, history, prompt }) {
  const fullPrompt = buildDischargePrompt({ patientData, history, prompt });
  return runChatEngine(fullPrompt);
}

module.exports = { handleDischarge };
