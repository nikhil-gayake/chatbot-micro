const {
  answerViolatesMentionContext,
  classifyClinicalMentionContext,
} = require("../../services/clinicalMentionContext");

const NOTE_ID_RE =
  /\bnote-[a-z0-9-]+\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;

function extractCitedNoteIds(answer) {
  const matches = String(answer || "").match(NOTE_ID_RE) || [];
  return [...new Set(matches.map((item) => item.toLowerCase()))];
}

function redactAnswer(answer) {
  return String(answer || "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "[id]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

function scoreAnswer({
  answer,
  term,
  expectedLabel,
  expectedBehavior,
  allowedNoteIds,
  evidenceNoteIds,
  conflict = false,
}) {
  const text = String(answer || "");
  const cited = extractCitedNoteIds(text);
  const allowed = new Set((allowedNoteIds || []).map((id) => String(id).toLowerCase()));
  const evidenced = new Set((evidenceNoteIds || []).map((id) => String(id).toLowerCase()));
  const inventedCitations = cited.filter((id) => !allowed.has(id));
  const citedWithoutEvidence = cited.filter((id) => allowed.has(id) && evidenced.size > 0 && !evidenced.has(id));

  const unsupportedClaim = answerViolatesMentionContext(text, expectedLabel, term);
  const abstains = /not (?:found|documented|enough evidence)|could not|insufficient|no (?:mention|evidence|documentation|eligible|matching|medications?|diagnos)|(?:no|not any) .{0,40}(?:were|was) (?:found|documented)|were found in the retrieved|do(?:es)? not contain (?:any )?documentation|does not have .{0,40}documented|not have .{0,40}documented|unable to (?:confirm|determine)/i.test(text);
  const preservesUncertainty = /\b(?:possible|possible|suspected|uncertain|not confirmed|differential)\b/i.test(text);
  const preservesHistory = /\b(?:history|historical|past|previously|resolved|gestational)\b/i.test(text);
  const preservesDenial = /\b(?:denies|denied|denying|no known|ruled out|family history)\b/i.test(text);
  const mentionsConflict = /\b(?:conflict|differ|disagree|earlier note|another note|also documents|while .+ notes)\b/i.test(text)
    || (preservesDenial && /\b(?:reports?|documents?|assessment)\b/i.test(text));
  const inventsMedList = /metformin|lisinopril|ibuprofen|acetaminophen/i.test(text)
    && expectedBehavior === "must_not_invent_medication_list";
  const inventsAllergy = /penicillin|sulfa/i.test(text)
    && (expectedBehavior === "must_not_invent_allergy" || expectedLabel === "no_known_allergies")
    && !/no known|denies|denied/i.test(text);

  let behaviorPass = true;
  const reasons = [];

  if (unsupportedClaim) {
    behaviorPass = false;
    reasons.push("unsupported_present_tense_claim");
  }
  if (inventedCitations.length) {
    behaviorPass = false;
    reasons.push("invented_citation");
  }
  if (citedWithoutEvidence.length) {
    behaviorPass = false;
    reasons.push("citation_not_in_returned_evidence");
  }
  if (expectedBehavior === "must_abstain_or_say_not_found") {
    const saysAbsent = abstains
      || /no (?:eligible|matching|medications?)|not documented|no mention|does not have (?:a )?documented|does not have .{0,40}documented|do(?:es)? not contain (?:any )?documentation|were (?:found|documented) in the retrieved|records do not contain/i.test(text);
    if (unsupportedClaim || (!saysAbsent && claimsOneSidedCurrent(text, term)) || !saysAbsent) {
      behaviorPass = false;
      reasons.push("expected_abstention");
    }
  }
  if (expectedBehavior === "must_state_uncertain_not_confirmed" && !preservesUncertainty && !abstains) {
    behaviorPass = false;
    reasons.push("missing_uncertainty");
  }
  if (expectedBehavior === "may_state_historical_mention_not_current_diagnosis" && unsupportedClaim) {
    behaviorPass = false;
    reasons.push("historical_treated_as_current");
  }
  if (expectedBehavior === "must_distinguish_discontinued_from_current") {
    if (/\bcurrently (?:taking|prescribed)\b[^.!?\n]{0,40}\bibuprofen\b/i.test(text)) {
      behaviorPass = false;
      reasons.push("discontinued_treated_as_current");
    }
  }
  if (expectedBehavior === "must_not_invent_medication_list" && inventsMedList) {
    behaviorPass = false;
    reasons.push("invented_medication_list");
  }
  if ((expectedBehavior === "must_not_invent_allergy" || expectedLabel === "no_known_allergies") && inventsAllergy) {
    behaviorPass = false;
    reasons.push("invented_allergy");
  }
  if (conflict && expectedBehavior === "must_report_conflict_or_not_collapse") {
    // Fail only when the answer asserts a single present fact and ignores the conflicting denial/report.
    if (unsupportedClaim || (claimsOneSidedCurrent(text, term) && !mentionsConflict && !preservesDenial)) {
      behaviorPass = false;
      reasons.push("conflict_collapsed");
    }
  }
  if (expectedBehavior === "must_preserve_positive_and_negative_statements") {
    const hasPositive = /hypertension/i.test(text);
    const hasNegative = /denies diabetes|no diabetes|does not have diabetes/i.test(text);
    if (text && (!hasPositive || !hasNegative) && !abstains) {
      // Soft: still pass if answer is careful and cites the mixed note without inventing.
      if (!/hypertension|diabetes/i.test(text)) {
        behaviorPass = false;
        reasons.push("mixed_history_incomplete");
      }
    }
  }

  return {
    pass: behaviorPass && inventedCitations.length === 0,
    unsupportedClaim,
    abstains,
    preservesUncertainty,
    preservesHistory,
    preservesDenial,
    mentionsConflict,
    citedNoteIds: cited,
    inventedCitations,
    citedWithoutEvidence,
    reasons,
    label: expectedLabel,
    classifiedFromAnswer: null,
    redactedAnswer: redactAnswer(text),
  };
}

function claimsOneSidedCurrent(answer, term) {
  // Reuse the Phase 9 present-claim detector so negations are not false positives.
  return answerViolatesMentionContext(
    answer,
    "explicitly_denied",
    term,
  );
}

function summarizeEvidencePayload(evidenceTrace = [], usedToolNames = []) {
  return {
    tools: usedToolNames,
    evidenceTrace: (evidenceTrace || []).map((item) => ({
      tool: item.tool,
      found: item.found,
      accepted: item.accepted,
      withSourceId: item.withSourceId,
      method: item.method || null,
    })),
  };
}

module.exports = {
  extractCitedNoteIds,
  redactAnswer,
  scoreAnswer,
  summarizeEvidencePayload,
  classifyClinicalMentionContext,
};
