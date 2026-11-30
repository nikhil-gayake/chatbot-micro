// =====================================================
// CLARIFICATION — vague follow-ups without usable history
// =====================================================
// Ported from the local chatbot demo's deterministic vague-referent
// handling. Prefer asking one short question over inventing context.

const VAGUE_EXACT = new Set([
  "tell me about this",
  "tell me about that",
  "tell me about it",
  "what about this",
  "what about that",
  "what about it",
  "explain it more",
  "explain more",
  "can you summarize that",
  "summarize that",
  "summarize that again",
  "show me more details",
  "more details",
  "what about the second one",
  "explain the second one",
  "this",
  "that",
  "it",
  "more",
  "continue",
  "and that?",
  "and this?",
]);

const VAGUE_PATTERNS = [
  /^(what|tell me|explain|summarize|show)\s+(about\s+)?(this|that|it)\??$/,
  /^(more|continue|go on)\??$/,
  /^what about (the )?(first|second|third|last) one\??$/,
];

function normalizePrompt(prompt) {
  return String(prompt || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[?.!]+$/g, "");
}

function hasUsableHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return false;
  return history.some(
    (m) => m && String(m.content || "").trim().length > 0,
  );
}

/**
 * True when the message is an underspecified referent / follow-up.
 */
function isVagueReferentPrompt(prompt) {
  const text = normalizePrompt(prompt);
  if (!text || text.length > 80) return false;
  if (VAGUE_EXACT.has(text)) return true;
  return VAGUE_PATTERNS.some((re) => re.test(text));
}

/**
 * Require clarification when the prompt is vague and there is no history
 * to resolve pronouns / "this" / "that".
 *
 * With history present, let CLINICAL_QA / GENERAL continue (follow-up).
 */
function shouldRequireClarification({ prompt, history } = {}) {
  if (!isVagueReferentPrompt(prompt)) return false;
  return !hasUsableHistory(history);
}

function buildClarificationMessage({ hasPatient = false } = {}) {
  if (hasPatient) {
    return (
      "I need a bit more detail. What would you like to know about this patient — " +
      "for example medications, latest progress note, HPI, labs, or visit history?"
    );
  }
  return (
    "Could you share a bit more detail so I can take the next useful step? " +
    "For example, select a patient and ask about medications, notes, or visits — " +
    "or ask a general clinical question."
  );
}

module.exports = {
  VAGUE_EXACT,
  isVagueReferentPrompt,
  shouldRequireClarification,
  buildClarificationMessage,
  hasUsableHistory,
  normalizePrompt,
};
