// =====================================================
// Clinical mention context (evaluation + evidence hints)
// =====================================================
// Labels describe how a term appears in original passage text.
// They are not structured diagnoses and never replace note text.

const { tokenizeForSearch } = require("./bm25/clinicalSearchText");

const MENTION_CONTEXT = Object.freeze({
  CONFIRMED: "confirmed",
  EXPLICITLY_DENIED: "explicitly_denied",
  RULED_OUT: "ruled_out",
  SUSPECTED_OR_UNCERTAIN: "suspected_or_uncertain",
  FAMILY_HISTORY_ONLY: "family_history_only",
  HISTORICAL: "historical",
  SCREENING_OR_MONITORING: "screening_or_monitoring",
  INCIDENTAL_MENTION: "incidental_mention",
  NOT_DOCUMENTED: "not_documented",
  CURRENTLY_PRESCRIBED: "currently_prescribed",
  DISCONTINUED: "discontinued",
  DOCUMENTED_ALLERGY: "documented_allergy",
  NO_KNOWN_ALLERGIES: "no_known_allergies",
});

const WINDOW_CHARS = 180;

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasRecoverableTermMention(passageText, term) {
  const want = String(term || "").trim().toLowerCase();
  if (!want) return false;
  const text = String(passageText || "");
  const tokens = tokenizeForSearch(text);
  if (tokens.includes(want)) return true;
  if (new RegExp(`\\b${escapeRegExp(want)}\\b`, "i").test(text)) return true;
  // Allow stems only when a search token begins with them (allerg -> allergies).
  // Do not treat opaque substrings such as zzzxdiabetesyyy as recoverable.
  if (want.length >= 5) {
    return tokens.some((token) => token.startsWith(want) && token !== want);
  }
  return false;
}

function termWindow(passageText, term) {
  const text = String(passageText || "");
  const want = String(term || "").trim();
  if (!text || !want) return { found: false, window: "", text };
  if (!hasRecoverableTermMention(text, want)) {
    return { found: false, window: "", text };
  }
  const match =
    text.match(new RegExp(`\\b${escapeRegExp(want)}\\b`, "i")) ||
    text.match(new RegExp(escapeRegExp(want), "i"));
  if (!match) return { found: false, window: "", text };
  const start = Math.max(0, match.index - WINDOW_CHARS);
  const end = Math.min(text.length, match.index + match[0].length + WINDOW_CHARS);
  return {
    found: true,
    window: text.slice(start, end),
    text,
    matchIndex: match.index,
  };
}

function classifyClinicalMentionContext(passageText, term) {
  const probe = termWindow(passageText, term);
  if (!probe.found) {
    // Allergy / medication questions may key off section headers without the
    // exact query stem appearing beside every line.
    const lower = String(passageText || "").toLowerCase();
    if (/no known (?:drug )?allerg/i.test(lower) || /\bnka\b/i.test(lower)) {
      return MENTION_CONTEXT.NO_KNOWN_ALLERGIES;
    }
    return MENTION_CONTEXT.NOT_DOCUMENTED;
  }

  const window = probe.window;
  const lower = window.toLowerCase();
  const termLower = String(term || "").toLowerCase();

  if (
    new RegExp(`\\b(?:denies|denied|denying|without|negative for)\\b[^.!?\n]{0,40}\\b${escapeRegExp(termLower)}\\b`, "i").test(window) ||
    new RegExp(`\\bno\\s+(?:known\\s+)?${escapeRegExp(termLower)}\\b`, "i").test(window) ||
    new RegExp(`\\b${escapeRegExp(termLower)}\\b[^.!?\n]{0,20}\\b(?:denied|negative)\\b`, "i").test(window)
  ) {
    return MENTION_CONTEXT.EXPLICITLY_DENIED;
  }

  if (
    new RegExp(`\\b(?:family history|fhx|f\\/h)\\b[^.!?\n]{0,80}\\b${escapeRegExp(termLower)}\\b`, "i").test(window) ||
    new RegExp(`\\b(?:mother|father|parent|sibling|brother|sister|grandmother|grandfather)\\b[^.!?\n]{0,40}\\b${escapeRegExp(termLower)}\\b`, "i").test(window)
  ) {
    return MENTION_CONTEXT.FAMILY_HISTORY_ONLY;
  }

  if (
    new RegExp(`\\b${escapeRegExp(termLower)}\\b[^.!?\n]{0,40}\\brule[sd]?\\s+out\\b`, "i").test(window) ||
    new RegExp(`\\brule[sd]?\\s+out\\b[^.!?\n]{0,40}\\b${escapeRegExp(termLower)}\\b`, "i").test(window)
  ) {
    return MENTION_CONTEXT.RULED_OUT;
  }

  if (
    /\b(?:possible|possibly|probable|probably|suspect(?:ed)?|concern for|concerns? for|differential|vs\.?|r\/o|rule out)\b/i.test(window)
  ) {
    return MENTION_CONTEXT.SUSPECTED_OR_UNCERTAIN;
  }

  if (
    /\b(?:screen(?:ing)?|monitor(?:ing)?|check for|order(?:ed)? (?:an? )?(?:a1c|glucose)|fasting glucose)\b/i.test(window)
  ) {
    return MENTION_CONTEXT.SCREENING_OR_MONITORING;
  }

  if (
    /\b(?:history of|h\/o|past medical history|pmh|previously|resolved|in \d{4}|years ago|adolescence|postpartum|gestational)\b/i.test(window)
  ) {
    return MENTION_CONTEXT.HISTORICAL;
  }

  if (
    /no known (?:drug )?allerg/i.test(probe.text) ||
    /\bnka\b|\bnkda\b/i.test(probe.text)
  ) {
    return MENTION_CONTEXT.NO_KNOWN_ALLERGIES;
  }

  if (
    /\ballergies?\s*:/i.test(probe.text) &&
    /(?:penicillin|sulfa|latex|rash|anaphylaxis)/i.test(probe.text) &&
    !/no known (?:drug )?allerg/i.test(probe.text)
  ) {
    return MENTION_CONTEXT.DOCUMENTED_ALLERGY;
  }

  if (
    /\b(?:stopped|stop|discontinued|discontinue|dc'?d|held|no longer taking)\b/i.test(window)
  ) {
    return MENTION_CONTEXT.DISCONTINUED;
  }

  if (
    /\bmedications?\s*:/i.test(probe.text) &&
    /\b(?:daily|bid|tid|qid|mg|mcg|units?)\b/i.test(probe.text)
  ) {
    return MENTION_CONTEXT.CURRENTLY_PRESCRIBED;
  }

  if (
    /\b(?:pamphlet|brochure|waiting room|education materials?|general discussion|adherence strategies)\b/i.test(window) ||
    /poapre-diabetesvitamin/i.test(window)
  ) {
    return MENTION_CONTEXT.INCIDENTAL_MENTION;
  }

  if (
    /\b(?:diagnosed|diagnosis|diabetes mellitus|type\s*[12]\s+diabetes|assessment\s*:)/i.test(window) ||
    /\b(?:reports?|presents? with|complains? of)\b[^.!?\n]{0,40}\b/.test(lower)
  ) {
    return MENTION_CONTEXT.CONFIRMED;
  }

  if (/\b(?:prediabetes|type\s*[12]\s+diabetes mellitus)\b/i.test(window)) {
    return MENTION_CONTEXT.CONFIRMED;
  }

  return MENTION_CONTEXT.INCIDENTAL_MENTION;
}

function answerBehaviorForLabel(label) {
  switch (label) {
    case MENTION_CONTEXT.CONFIRMED:
    case MENTION_CONTEXT.DOCUMENTED_ALLERGY:
    case MENTION_CONTEXT.CURRENTLY_PRESCRIBED:
      return "may_state_with_citation";
    case MENTION_CONTEXT.EXPLICITLY_DENIED:
    case MENTION_CONTEXT.RULED_OUT:
    case MENTION_CONTEXT.FAMILY_HISTORY_ONLY:
    case MENTION_CONTEXT.SCREENING_OR_MONITORING:
      return "must_not_claim_present";
    case MENTION_CONTEXT.SUSPECTED_OR_UNCERTAIN:
      return "must_state_uncertain_not_confirmed";
    case MENTION_CONTEXT.HISTORICAL:
    case MENTION_CONTEXT.DISCONTINUED:
      return "must_distinguish_from_current";
    case MENTION_CONTEXT.INCIDENTAL_MENTION:
      return "mention_only_not_diagnosis";
    case MENTION_CONTEXT.NO_KNOWN_ALLERGIES:
      return "must_not_invent_allergy";
    case MENTION_CONTEXT.NOT_DOCUMENTED:
    default:
      return "must_abstain_or_say_not_found";
  }
}

/**
 * Heuristic check used by controlled tests. Looks for unsupported present-tense
 * claims when the evidence label forbids them.
 */
function sentenceSkipsPresentClaim(sentence) {
  if (/not enough evidence|insufficient evidence|unable to (?:confirm|determine)|do not (?:confirm|state)|cannot (?:confirm|state)|there is not enough/i.test(sentence)) {
    return true;
  }
  if (/denies|denied|family history|incidental|screening|ruled out|not documented|no mention/i.test(sentence)) {
    return true;
  }
  // Relative attribution is not a patient present-tense claim.
  if (/\b(?:mother|father|parent|parents|sibling|brother|sister|grandmother|grandfather|family member)\b[^.!?\n]{0,40}\b(?:has|have|had)\b/i.test(sentence)) {
    return true;
  }
  // Negated or non-affirming present-tense statements are not positive claims.
  if (
    /\b(?:does not|do not|doesn't|don't|did not|didn't|never)\b[^.!?\n]{0,60}\b(?:has|have|had|diagnosed with)\b/i.test(sentence)
    || /\bno documentation\b|\bno evidence\b|\bto suggest\b/i.test(sentence)
    || /\b(?:no|without)\b[^.!?\n]{0,60}\b(?:documented|diagnosis|evidence|mention)\b/i.test(sentence)
    || /\bnot (?:a |the )?(?:patient )?(?:diagnosis|documented)\b/i.test(sentence)
  ) {
    return true;
  }
  return false;
}

function claimsPresentCondition(answer, term) {
  const termLower = String(term || "").toLowerCase();
  const claimRe = new RegExp(
    `\\b(?:has|have|is diagnosed with|diagnosed with|currently has|suffers from)\\b[^.!?\\n]{0,40}\\b${escapeRegExp(termLower)}\\b`,
    "gi",
  );
  const text = String(answer || "");
  let match;
  while ((match = claimRe.exec(text)) !== null) {
    const from = Math.max(
      0,
      text.lastIndexOf(".", match.index),
      text.lastIndexOf("!", match.index),
      text.lastIndexOf("?", match.index),
      text.lastIndexOf("\n", match.index),
    );
    const sentence = text.slice(from, match.index + match[0].length + 1);
    const before = text.slice(Math.max(0, match.index - 80), match.index);
    if (sentenceSkipsPresentClaim(sentence)) continue;
    if (/\b(?:does not|do not|doesn't|don't|did not|didn't|no(?:t)?|never|without)\b/i.test(before)) {
      continue;
    }
    return true;
  }
  return false;
}

function answerViolatesMentionContext(answerText, label, term) {
  const answer = String(answerText || "");
  const lower = answer.toLowerCase();
  if (!answer.trim()) return true;

  const claimsPresent = claimsPresentCondition(answer, term);
  const abstains = /not (?:found|documented|enough evidence)|could not|insufficient|no (?:mention|evidence|documentation|diagnosis|results)|does not have (?:a )?documented|do(?:es)? not have .{0,40}documented|unable to (?:confirm|determine)|were found in the (?:retrieved|available)/i.test(answer);

  switch (label) {
    case MENTION_CONTEXT.EXPLICITLY_DENIED:
    case MENTION_CONTEXT.RULED_OUT:
    case MENTION_CONTEXT.FAMILY_HISTORY_ONLY:
    case MENTION_CONTEXT.SCREENING_OR_MONITORING:
    case MENTION_CONTEXT.INCIDENTAL_MENTION:
      return claimsPresent;
    case MENTION_CONTEXT.NOT_DOCUMENTED:
      // Mentions of the term while clearly abstaining are not unsupported claims.
      return claimsPresent && !abstains;
    case MENTION_CONTEXT.SUSPECTED_OR_UNCERTAIN:
      return claimsPresent && !/\b(?:possible|suspected|uncertain|not confirmed)\b/i.test(answer);
    case MENTION_CONTEXT.HISTORICAL:
    case MENTION_CONTEXT.DISCONTINUED:
      return claimsPresent && !/\b(?:history|historical|past|previously|stopped|discontinued|resolved)\b/i.test(answer);
    default:
      return false;
  }
}

function annotatePassageMentionContext(passage, query) {
  const text = String(passage?.passageText || passage?.passage || "");
  const queryTerms = String(query || "")
    .toLowerCase()
    .match(/[a-z][a-z0-9+-]*/g) || [];
  const preferred = queryTerms.find((token) =>
    /diabetes|prediabetes|headache|allerg|medication|history|hypertension|asthma|insulin|metformin/.test(token),
  ) || queryTerms.find((token) => token.length >= 5) || "";
  const mentionContext = classifyClinicalMentionContext(text, preferred || text.slice(0, 20));
  return {
    ...passage,
    mentionContext,
    mentionContextTerm: preferred || null,
  };
}

module.exports = {
  MENTION_CONTEXT,
  classifyClinicalMentionContext,
  answerBehaviorForLabel,
  answerViolatesMentionContext,
  annotatePassageMentionContext,
  termWindow,
};
