// =====================================================
// NOTE HANDLER
// =====================================================
// Handles all clinical note generation requests.

const { runChatEngine } = require("../services/aiChatEngine");
const notePrompts = require("../prompts/notePrompts");

// =====================================================
// DETECT NOTE TYPE
// =====================================================

function detectNoteType(prompt) {
  const lower = prompt.toLowerCase();

  if (
    lower.includes("h&p") ||
    lower.includes("history and physical") ||
    lower.includes("history & physical")
  )
    return "hp";

  if (lower.includes("consult note") || lower.includes("consultation note"))
    return "consult";

  if (lower.includes("discharge summary") || lower.includes("discharge note"))
    return "discharge";

  if (lower.includes("soap note") || lower.includes("soap"))
    return "soap";

  if (lower.includes("progress note"))
    return "progress";

  return "clinical"; // default
}

// =====================================================
// HANDLE NOTE
// =====================================================

async function handleNote({ patientData, history, prompt }) {
  const type = detectNoteType(prompt);

  const builders = {
    soap:      notePrompts.buildSOAPPrompt,
    progress:  notePrompts.buildProgressPrompt,
    consult:   notePrompts.buildConsultPrompt,
    hp:        notePrompts.buildHAndPPrompt,
    discharge: notePrompts.buildDischargeSummaryPrompt,
    clinical:  notePrompts.buildClinicalNotePrompt,
  };

  const builder = builders[type] || notePrompts.buildClinicalNotePrompt;
  const fullPrompt = builder({ patientData, history, prompt });

  return runChatEngine(fullPrompt);
}

module.exports = { handleNote };
