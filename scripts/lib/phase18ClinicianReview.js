/**
 * Phase 18 clinician-review helpers.
 * Automated triage is NEVER treated as clinician gold.
 */

const { createHash } = require("node:crypto");

function emptyClinicianMetrics() {
  return {
    reviewedCases: 0,
    reviewedAnswers: 0,
    clinicianAgreement: { agree: 0, disagree: 0, denominator: 0 },
    evidenceInterpretationCorrect: { correct: 0, denominator: 0 },
    unsupportedAssertion: { present: 0, denominator: 0 },
    citationCorrect: { correct: 0, denominator: 0 },
    appropriateAbstention: { appropriate: 0, denominator: 0 },
    missedRelevantEvidence: { missed: 0, denominator: 0 },
    errorsByCategory: {},
    errorsBySeverity: {},
  };
}

function isCompletedReview(review) {
  return review
    && review.status === "completed"
    && review.passFail
    && typeof review.passFail.evidenceInterpretationCorrect === "boolean";
}

/**
 * Aggregate only completed clinician reviews. Ignores automated triage.
 */
function aggregateClinicianReviews(completedReviews = []) {
  const metrics = emptyClinicianMetrics();
  const completed = (completedReviews || []).filter(isCompletedReview);
  metrics.reviewedCases = completed.length;
  metrics.reviewedAnswers = completed.length;

  for (const review of completed) {
    const pf = review.passFail || {};
    if (typeof pf.evidenceInterpretationCorrect === "boolean") {
      metrics.evidenceInterpretationCorrect.denominator += 1;
      if (pf.evidenceInterpretationCorrect) {
        metrics.evidenceInterpretationCorrect.correct += 1;
      }
    }
    if (typeof pf.unsupportedAssertionPresent === "boolean") {
      metrics.unsupportedAssertion.denominator += 1;
      if (pf.unsupportedAssertionPresent) {
        metrics.unsupportedAssertion.present += 1;
      }
    }
    if (typeof pf.citationsCorrect === "boolean") {
      metrics.citationCorrect.denominator += 1;
      if (pf.citationsCorrect) metrics.citationCorrect.correct += 1;
    }
    if (typeof pf.abstentionAppropriate === "boolean") {
      metrics.appropriateAbstention.denominator += 1;
      if (pf.abstentionAppropriate) {
        metrics.appropriateAbstention.appropriate += 1;
      }
    }
    if (typeof pf.missedRelevantEvidence === "boolean") {
      metrics.missedRelevantEvidence.denominator += 1;
      if (pf.missedRelevantEvidence) {
        metrics.missedRelevantEvidence.missed += 1;
      }
    }
    if (review.reviewerDisagreement) {
      metrics.clinicianAgreement.denominator += 1;
      metrics.clinicianAgreement.disagree += 1;
    } else if (review.status === "completed") {
      metrics.clinicianAgreement.denominator += 1;
      metrics.clinicianAgreement.agree += 1;
    }
    if (review.errorCategory) {
      const key = String(review.errorCategory);
      metrics.errorsByCategory[key] = (metrics.errorsByCategory[key] || 0) + 1;
    }
    if (review.severity && review.severity !== "none") {
      const sev = String(review.severity);
      metrics.errorsBySeverity[sev] = (metrics.errorsBySeverity[sev] || 0) + 1;
    }
  }
  return metrics;
}

function datasetFingerprint(dataset) {
  return createHash("sha256")
    .update(JSON.stringify({
      datasetId: dataset.datasetId,
      version: dataset.version,
      cases: (dataset.cases || []).map((c) => ({
        id: c.id,
        split: c.split,
        category: c.category,
        question: c.question,
        noteCaseIds: c.noteCaseIds || [],
        inlineNoteIds: (c.inlineNotes || []).map((n) => n.noteId),
        history: c.history || [],
      })),
    }))
    .digest("hex");
}

function countByCategory(cases) {
  const out = {};
  for (const c of cases || []) {
    const key = c.category || "unknown";
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function splitCounts(cases) {
  const out = { development: 0, holdout: 0, other: 0 };
  for (const c of cases || []) {
    if (c.split === "development") out.development += 1;
    else if (c.split === "holdout") out.holdout += 1;
    else out.other += 1;
  }
  return out;
}

function redactAnswer(answer) {
  return String(answer || "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "[id]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

module.exports = {
  emptyClinicianMetrics,
  isCompletedReview,
  aggregateClinicianReviews,
  datasetFingerprint,
  countByCategory,
  splitCounts,
  redactAnswer,
};
