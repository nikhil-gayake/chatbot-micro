// =====================================================
// Visit-status (seen/unseen) intent — hybrid resolver
// =====================================================
// Layer 1: high-precision rules (detectSeenUnseenIntent)
// Layer 2: soft candidate gate + Gemini semantic classify
// Layer 3: caller always preview → confirm (never silent write)
//
// Users phrase freely ("finish this visit", "tick it as done").
// We do NOT try to enumerate every phrase — rules catch common
// forms; Gemini maps the rest into a tiny closed label set.

const { runChatEngine } = require("../aiChatEngine");
const { detectSeenUnseenIntent } = require("./encounterTargetResolver");
const { logInfo, logError } = require("../../utils/safeLog");

/**
 * Cheap gate: worth asking Gemini?
 * Avoids a model call on pure clinical questions.
 */
function mightBeVisitStatusWrite(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || lower.length > 220) return false;

  // Already handled as status questions by rules (still soft-skip here)
  if (
    /^(is|was|has|have|are|were)\b/.test(lower) ||
    /\bhave you seen\b/.test(lower) ||
    /\bseen\s+status\b/.test(lower)
  ) {
    return false;
  }

  if (
    /\b(seen|unseen|not\s+seen|visit\s+status|mark|complete|completed|finish|finished|tick|check\s+off)\b/.test(
      lower,
    )
  ) {
    return true;
  }

  // Short referent commands after an encounter list: "do this one", "that visit"
  if (
    lower.length <= 48 &&
    /\b(it|this|that)(\s+one)?\b/.test(lower) &&
    /\b(do|please|can you|could you|go ahead|update|change)\b/.test(lower)
  ) {
    return true;
  }

  return false;
}

function parseSemanticJson(text) {
  if (!text) return null;
  try {
    const cleaned = String(text)
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

/**
 * Gemini maps free wording → closed labels only.
 * @returns {Promise<{seen:boolean, action:string, source:string, confidence:number}|null>}
 */
async function classifyVisitStatusWriteSemantic(prompt) {
  const clipped = String(prompt || "").slice(0, 300);
  const classifyPrompt = `
You classify ONE clinician chatbot message about hospital encounter visit status.
Return ONLY JSON (no markdown):
{"label":"mark_seen"|"mark_unseen"|"status_question"|"other","confidence":0.0}

Definitions:
- mark_seen = clinician wants to CHANGE the encounter to seen / completed / done (a write).
- mark_unseen = clinician wants to CHANGE it to unseen / not seen (a write).
- status_question = asking whether it is already seen (a read). Examples: "is this seen?", "was it marked seen?"
- other = anything else (labs, notes, meds, small talk, unclear).

Examples:
"seen this one" → mark_seen
"please mark the visit complete" → mark_seen
"finish this encounter" → mark_seen
"tick it as done" → mark_seen
"unseen it" → mark_unseen
"put it back to not seen" → mark_unseen
"is this seen?" → status_question
"what meds is she on?" → other
"show progress note" → other

Message:
"""${clipped.replace(/"/g, "'")}"""
`.trim();

  const raw = await runChatEngine(classifyPrompt);
  const parsed = parseSemanticJson(raw);
  if (!parsed?.label) return null;

  const confidence = Number(parsed.confidence);
  const conf = Number.isFinite(confidence)
    ? Math.min(1, Math.max(0, confidence))
    : 0.6;
  if (conf < 0.55) return null;

  if (parsed.label === "mark_seen") {
    return { seen: true, action: "seen", source: "gemini", confidence: conf };
  }
  if (parsed.label === "mark_unseen") {
    return { seen: false, action: "unseen", source: "gemini", confidence: conf };
  }
  return null;
}

/**
 * Hybrid resolve: rules first, then optional semantic classify.
 * @returns {Promise<{seen:boolean, action:string, source:string, confidence?:number}|null>}
 */
async function resolveSeenUnseenIntent(prompt, options = {}) {
  const useGemini = options.useGemini !== false;

  const ruled = detectSeenUnseenIntent(prompt);
  if (ruled) {
    return { ...ruled, source: "rules", confidence: 0.95 };
  }

  if (!useGemini || !mightBeVisitStatusWrite(prompt)) {
    return null;
  }

  try {
    const semantic = await classifyVisitStatusWriteSemantic(prompt);
    if (semantic) {
      logInfo("intent.visit_status.semantic", {
        action: semantic.action,
        confidence: semantic.confidence,
      });
      return semantic;
    }
  } catch (err) {
    logError("intent.visit_status.semantic", err);
  }

  return null;
}

module.exports = {
  mightBeVisitStatusWrite,
  classifyVisitStatusWriteSemantic,
  resolveSeenUnseenIntent,
};
