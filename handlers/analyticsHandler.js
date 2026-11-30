// =====================================================
// ANALYTICS HANDLER
// =====================================================
// Handles population/stats questions. Best-effort from encounter data.

const { runChatEngine } = require("../services/aiChatEngine");
const { buildAnalyticsPrompt } = require("../prompts/analyticsPrompts");

async function handleAnalytics({ patientData, history, prompt }) {
  const fullPrompt = buildAnalyticsPrompt({ patientData, history, prompt });
  return runChatEngine(fullPrompt);
}

module.exports = { handleAnalytics };
