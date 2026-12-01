// =====================================================
// NOTE HANDLER
// =====================================================
// Retrieval of stored clinical notes (grounded) OR generation of drafts.
// "Provide / give / show me … note" → retrieve only, never invent.

const { runChatEngine } = require("../services/aiChatEngine");
const notePrompts = require("../prompts/notePrompts");
const {
  detectNoteRetrievalRequest,
  retrieveClinicalNotesForPrompt,
} = require("../services/clinicalNoteRetrieval");

// =====================================================
// DETECT NOTE TYPE (generation path only)
// =====================================================

function detectNoteType(prompt) {
  const lower = String(prompt || "").toLowerCase();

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

  return "clinical";
}

/**
 * @param {{
 *   patientData: object,
 *   history?: array,
 *   prompt: string,
 *   clinicalContext?: object,
 *   pool?: object,
 * }} args
 */
async function handleNote({
  patientData,
  history,
  prompt,
  clinicalContext = null,
  pool = null,
}) {
  // Grounded retrieval — do not invent clinical content
  if (
    pool &&
    clinicalContext?.patientId &&
    clinicalContext?.practiceId &&
    detectNoteRetrievalRequest(prompt)
  ) {
    const result = await retrieveClinicalNotesForPrompt({
      pool,
      clinicalContext,
      prompt,
      includeDraft: true,
    });
    return result.message;
  }

  const type = detectNoteType(prompt);

  const builders = {
    soap: notePrompts.buildSOAPPrompt,
    progress: notePrompts.buildProgressPrompt,
    consult: notePrompts.buildConsultPrompt,
    hp: notePrompts.buildHAndPPrompt,
    discharge: notePrompts.buildDischargeSummaryPrompt,
    clinical: notePrompts.buildClinicalNotePrompt,
  };

  const builder = builders[type] || notePrompts.buildClinicalNotePrompt;
  const fullPrompt = builder({ patientData, history, prompt });

  return runChatEngine(fullPrompt);
}

module.exports = {
  handleNote,
  detectNoteType,
  detectNoteRetrievalRequest,
};
