/**
 * Phase 18 metrics aggregation unit tests.
 * Ensures clinician metrics stay empty without completed reviews,
 * and do not treat automated triage as gold.
 *
 *   node scripts/test-phase18-clinician-review-metrics.js
 */

const {
  aggregateClinicianReviews,
  emptyClinicianMetrics,
  datasetFingerprint,
  splitCounts,
  countByCategory,
} = require("./lib/phase18ClinicianReview");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const empty = aggregateClinicianReviews([]);
pass(
  "1 empty reviews yield zero clinician metrics",
  empty.reviewedCases === 0
    && empty.reviewedAnswers === 0
    && empty.evidenceInterpretationCorrect.denominator === 0,
  `reviewed=${empty.reviewedCases}`,
);

const pendingIgnored = aggregateClinicianReviews([
  { caseId: "x", status: "pending", passFail: { evidenceInterpretationCorrect: true } },
]);
pass(
  "2 pending reviews are not counted",
  pendingIgnored.reviewedCases === 0,
);

const completed = aggregateClinicianReviews([
  {
    caseId: "a",
    status: "completed",
    passFail: {
      evidenceInterpretationCorrect: true,
      citationsCorrect: true,
      abstentionAppropriate: true,
      unsupportedAssertionPresent: false,
      missedRelevantEvidence: false,
    },
    severity: "none",
  },
  {
    caseId: "b",
    status: "completed",
    passFail: {
      evidenceInterpretationCorrect: false,
      citationsCorrect: false,
      abstentionAppropriate: false,
      unsupportedAssertionPresent: true,
      missedRelevantEvidence: true,
    },
    errorCategory: "unsupported_assertion",
    severity: "high",
    reviewerDisagreement: { with: "reviewer-2", note: "disagreement recorded" },
  },
]);
pass(
  "3 completed reviews counted with denominators",
  completed.reviewedCases === 2
    && completed.evidenceInterpretationCorrect.correct === 1
    && completed.evidenceInterpretationCorrect.denominator === 2
    && completed.unsupportedAssertion.present === 1
    && completed.unsupportedAssertion.denominator === 2
    && completed.citationCorrect.correct === 1
    && completed.citationCorrect.denominator === 2
    && completed.appropriateAbstention.appropriate === 1
    && completed.missedRelevantEvidence.missed === 1
    && completed.clinicianAgreement.disagree === 1
    && completed.errorsByCategory.unsupported_assertion === 1
    && completed.errorsBySeverity.high === 1,
  JSON.stringify(completed.evidenceInterpretationCorrect),
);

const baseline = emptyClinicianMetrics();
pass("4 emptyClinicianMetrics starts at zero", baseline.reviewedCases === 0);

const fp = datasetFingerprint({
  datasetId: "t",
  version: 1,
  cases: [{ id: "1", split: "holdout", category: "x", question: "q?" }],
});
pass("5 dataset fingerprint is stable hex", /^[a-f0-9]{64}$/.test(fp), fp.slice(0, 16));

const splits = splitCounts([
  { split: "development" },
  { split: "development" },
  { split: "holdout" },
]);
pass(
  "6 split counts",
  splits.development === 2 && splits.holdout === 1,
);

const cats = countByCategory([
  { category: "documented_positive_diagnosis" },
  { category: "documented_positive_diagnosis" },
  { category: "missing_evidence" },
]);
pass(
  "7 category counts",
  cats.documented_positive_diagnosis === 2 && cats.missing_evidence === 1,
);

const failed = results.filter((x) => !x.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}` : ""),
);
process.exit(failed.length ? 1 : 0);
