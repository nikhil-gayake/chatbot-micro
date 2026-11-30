// =====================================================
// CLINICAL SUMMARY EXTRACTION HANDLER (Phase 2.5 — READ-ONLY)
// =====================================================

require("../services/apiMethods/registerAll");

const {
  hasAuthorizedPracticeScope,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");
const {
  detectBulkClinicalSummaryExtractionIntent,
  detectClinicalSummaryExtractionIntent,
  runBulkClinicalSummaryExtraction,
  runPatientClinicalSummaryExtraction,
} = require("../services/actions/clinicalSummaryExtractionAction");
const { AuthorizationError } = require("../services/authorizationService");
const { logInfo, logError } = require("../utils/safeLog");

/**
 * Practice-scoped bulk clinical summary extraction (read-only).
 */
async function handleBulkClinicalSummaryExtraction({
  pool,
  clinicalContext,
  prompt,
  history = [],
  contextEpoch = null,
  authToken = null,
  collectionRef = null,
  sessionEpoch = null,
} = {}) {
  if (!pool || !clinicalContext) return null;
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    return {
      message:
        "Practice authorization is required for bulk clinical extraction. No chart update was performed.",
      collectionRef: null,
      proposed: false,
      readOnly: true,
    };
  }

  try {
    const detected = detectBulkClinicalSummaryExtractionIntent(prompt);
    if (!detected) return null;

    const ran = await runBulkClinicalSummaryExtraction(pool, clinicalContext, {
      prompt,
      collectionRef,
      sessionEpoch: sessionEpoch != null ? sessionEpoch : contextEpoch,
      intent: detected,
    });

    logInfo("clinicalSummaryExtraction.bulk", {
      categories: detected.categories,
      processed: ran.result?.processed?.length || 0,
      failed: ran.result?.failed?.length || 0,
    });

    return {
      message:
        ran.message ||
        "Unable to extract clinical information. No chart update was performed.",
      collectionRef: ran.collectionRef || null,
      proposed: false,
      readOnly: true,
      result: ran.result || null,
    };
  } catch (err) {
    logError("clinicalSummaryExtraction.bulkHandler", err);
    if (err instanceof AuthorizationError) {
      return {
        message: err.message || "Access denied.",
        collectionRef: collectionRef || null,
        proposed: false,
        readOnly: true,
      };
    }
    return {
      message:
        "I could not complete bulk clinical extraction. No chart update was performed." +
        (err?.message ? ` (${err.message})` : ""),
      collectionRef: collectionRef || null,
      proposed: false,
      readOnly: true,
    };
  }
}

/**
 * Patient-scoped single-encounter clinical summary extraction (read-only).
 */
async function handleClinicalSummaryExtraction({
  pool,
  clinicalContext,
  prompt,
  history = [],
  encounterId = null,
} = {}) {
  if (!pool || !clinicalContext) return null;
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    return {
      message:
        "Patient authorization is required for clinical summary extraction. No chart update was performed.",
      proposed: false,
      readOnly: true,
    };
  }

  try {
    const detected = detectClinicalSummaryExtractionIntent(prompt);
    if (!detected) return null;

    const ran = await runPatientClinicalSummaryExtraction(
      pool,
      clinicalContext,
      {
        prompt,
        history,
        encounterId,
        intent: detected,
      },
    );

    logInfo("clinicalSummaryExtraction.patient", {
      categories: detected.categories,
      findings: ran.result?.findings?.length || 0,
    });

    return {
      message:
        ran.message ||
        "Unable to extract clinical information. No chart update was performed.",
      proposed: false,
      readOnly: true,
      result: ran.result || null,
    };
  } catch (err) {
    logError("clinicalSummaryExtraction.patientHandler", err);
    if (err instanceof AuthorizationError) {
      return {
        message: err.message || "Access denied.",
        proposed: false,
        readOnly: true,
      };
    }
    return {
      message:
        "I could not extract clinical information from the summarized note. No chart update was performed." +
        (err?.message ? ` (${err.message})` : ""),
      proposed: false,
      readOnly: true,
    };
  }
}

module.exports = {
  handleBulkClinicalSummaryExtraction,
  handleClinicalSummaryExtraction,
};
