// =====================================================
// EPOCH-SCOPED CONVERSATION HISTORY
// =====================================================
// Prompt/tool history must only include turns from the active context epoch.
// Never infer a missing message epoch from the current session epoch.

const { normalizeEpoch } = require("../services/clinicalContextService");

const DEFAULT_MAX_HISTORY_MESSAGES = 12;
const DEFAULT_MAX_HISTORY_ITEM_CHARS = 4000;

function getMaxHistoryMessages() {
  const n = Number(process.env.MAX_HISTORY_MESSAGES);
  return Number.isFinite(n) && n >= 1
    ? Math.floor(n)
    : DEFAULT_MAX_HISTORY_MESSAGES;
}

function getMaxHistoryItemChars() {
  const n = Number(process.env.MAX_HISTORY_ITEM_CHARS);
  return Number.isFinite(n) && n >= 500
    ? Math.floor(n)
    : DEFAULT_MAX_HISTORY_ITEM_CHARS;
}

/**
 * Read epoch from a Redis history turn or PG message row.
 * @returns {number|null}
 */
function readMessageEpoch(message) {
  if (!message || typeof message !== "object") return null;
  return normalizeEpoch(
    message.contextEpoch ?? message.context_epoch ?? null,
  );
}

/**
 * Normalize a turn for Redis / prompt assembly.
 */
function createHistoryTurn({ role, content, contextEpoch = null }) {
  const epoch = normalizeEpoch(contextEpoch);
  const turn = {
    role: String(role || ""),
    content: content == null ? "" : String(content),
  };
  if (epoch != null) {
    turn.contextEpoch = epoch;
  }
  return turn;
}

/**
 * Map a chatbot_messages row to a history turn (preserves null epoch).
 */
function mapDbMessageToHistoryTurn(row) {
  return createHistoryTurn({
    role: row?.role,
    content: row?.content,
    contextEpoch: row?.context_epoch ?? row?.contextEpoch ?? null,
  });
}

/**
 * Include only turns that explicitly belong to activeEpoch.
 * Messages without an epoch are excluded (never inferred).
 *
 * When activeEpoch is null (no patient-bound context), returns turns that
 * also lack an epoch — general conversation only.
 *
 * @param {Array} history
 * @param {number|null} activeEpoch
 * @returns {Array<{role:string, content:string, contextEpoch?:number}>}
 */
function filterHistoryByEpoch(history, activeEpoch) {
  const list = Array.isArray(history) ? history : [];
  const target = normalizeEpoch(activeEpoch);

  if (target == null) {
    return list.filter((m) => readMessageEpoch(m) == null);
  }

  return list.filter((m) => readMessageEpoch(m) === target);
}

/**
 * Strip epoch metadata for Gemini / prompt builders that expect {role, content}.
 */
function toPromptHistory(history) {
  return (Array.isArray(history) ? history : []).map((m) => ({
    role: m.role,
    content: m.content,
  }));
}

/**
 * Cap recent turns and per-message size for model prompts (never invents).
 * @param {Array<{role:string, content:string}>} history
 * @param {{ maxMessages?: number, maxItemChars?: number }} [options]
 */
function truncateHistoryForPrompt(history, options = {}) {
  const maxMessages = options.maxMessages ?? getMaxHistoryMessages();
  const maxItemChars = options.maxItemChars ?? getMaxHistoryItemChars();
  const list = Array.isArray(history) ? history : [];

  return list.slice(-maxMessages).map((m) => {
    const content = String(m?.content ?? "");
    return {
      role: m?.role,
      content:
        content.length > maxItemChars
          ? `${content.slice(0, maxItemChars)}… [truncated]`
          : content,
    };
  });
}

/**
 * Active-epoch prompt turns: filter, strip, then apply context budgets.
 *
 * Legacy resume: older chatbot_messages rows may have NULL context_epoch.
 * If the active patient epoch would otherwise yield an empty prompt history,
 * fall back to those null-epoch turns so reopening an old chat still has
 * encounter lists / prior context for follow-ups like "seen it".
 */
function buildActiveEpochPromptHistory(history, activeEpoch, options = {}) {
  let filtered = filterHistoryByEpoch(history, activeEpoch);
  const target = normalizeEpoch(activeEpoch);
  if (target != null && filtered.length === 0) {
    const list = Array.isArray(history) ? history : [];
    const legacy = list.filter((m) => readMessageEpoch(m) == null);
    if (legacy.length) filtered = legacy;
  }
  return truncateHistoryForPrompt(toPromptHistory(filtered), options);
}

module.exports = {
  DEFAULT_MAX_HISTORY_MESSAGES,
  DEFAULT_MAX_HISTORY_ITEM_CHARS,
  getMaxHistoryMessages,
  getMaxHistoryItemChars,
  readMessageEpoch,
  createHistoryTurn,
  mapDbMessageToHistoryTurn,
  filterHistoryByEpoch,
  toPromptHistory,
  truncateHistoryForPrompt,
  buildActiveEpochPromptHistory,
};
