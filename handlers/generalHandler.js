// =====================================================
// GENERAL HANDLER
// =====================================================
// Handles general medical/non-medical questions
// when no patient is selected or identified.

const { runChatEngine } = require("../services/aiChatEngine");
const { SYSTEM_IDENTITY } = require("../prompts/systemPrompt");

// ── Patient-specific question detector ────────────────────────────────────
// If the user asks a patient-specific question but no patient is loaded,
// prompt them to select a patient rather than hallucinating.

const PATIENT_SPECIFIC_PATTERNS = [
  /\bthis patient\b/i,
  /\bthe patient\b/i,
  /\bpatient'?s?\b.*(medication|diagnosis|lab|note|history|condition|treatment|plan|admission|discharge)/i,
  /\b(summarize|summary).*(visit|hospitalization|admission|encounter)/i,
  /\b(progress note|soap note|h&p|consult note|discharge summary)\b/i,
  /\bgenerate.*(note|summary)\b/i,
  /\bwrite.*(note|summary)\b/i,
  /\bprepare.*(note|summary)\b/i,
  /\bwhy was.*(admitted|hospitalized)\b/i,
  /\b(active diagnos|current meds|current medications|treatment plan|unresolved)\b/i,
  /\blast 24 hours?\b/i,
];

function isPatientSpecificQuestion(prompt) {
  return PATIENT_SPECIFIC_PATTERNS.some((p) => p.test(prompt));
}

// ── General AI prompt ─────────────────────────────────────────────────────

function buildGeneralPrompt({ history, prompt }) {
  const historyBlock =
    history && history.length
      ? history
          .slice(-6)
          .map((m) => `${m.role === "user" ? "User" : "Tia"}: ${m.content}`)
          .join("\n")
      : "None";

  return `
${SYSTEM_IDENTITY}

==================================================
TASK: GENERAL MEDICAL / AI ASSISTANT
==================================================

You are operating in General AI mode — no patient is currently selected.
Answer the user's question using your medical knowledge and reasoning.

GUIDELINES:
- Answer medical questions accurately and clinically.
- Answer non-medical questions (technology, general knowledge) helpfully.
- Do not fabricate patient-specific data.
- If asked about "the patient" or patient-specific clinical details, politely ask the user to select a patient first.
- Keep answers concise but complete.
- Use plain text only (no markdown, no HTML).

==================================================
CONVERSATION HISTORY
==================================================

${historyBlock}

==================================================
USER QUESTION
==================================================

${prompt}
`;
}

// ── Handle general question ───────────────────────────────────────────────

async function handleGeneral({ history, prompt }) {
  // If the question is patient-specific but no patient is loaded,
  // return a helpful prompt rather than hallucinating.
  if (isPatientSpecificQuestion(prompt)) {
    return (
      "Please select a patient first so I can answer using that patient's medical records.\n\n" +
      "You can search for a patient using the search box in the chat, " +
      "or open the chatbot from a patient page to automatically load their context."
    );
  }

  const fullPrompt = buildGeneralPrompt({ history, prompt });
  return runChatEngine(fullPrompt);
}

module.exports = { handleGeneral, isPatientSpecificQuestion };
