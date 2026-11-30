// =====================================================
// BULK MEDICAL CODES HANDLER (Phase 2.4 — READ-ONLY)
// =====================================================

require("../services/apiMethods/registerAll");

const {
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  detectBulkMedicalCodesIntent,
  runBulkMedicalCodes,
} = require("../services/actions/bulkMedicalCodesAction");
const { AuthorizationError } = require("../services/authorizationService");
const { logInfo, logError } = require("../utils/safeLog");

/**
 * Practice-scoped bulk medical-code retrieval (read-only).
 * Never trusts Gemini-supplied encounter IDs. No writes / confirm.
 */
async function handleBulkMedicalCodes({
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
        "Practice authorization is required for bulk medical-code retrieval. No chart update was performed.",
      collectionRef: null,
      proposed: false,
      readOnly: true,
    };
  }

  try {
    const detected = detectBulkMedicalCodesIntent(prompt);
    if (!detected) return null;

    const ran = await runBulkMedicalCodes(pool, clinicalContext, {
      prompt,
      collectionRef,
      sessionEpoch: sessionEpoch != null ? sessionEpoch : contextEpoch,
      authToken,
      intent: detected,
    });

    logInfo("bulkMedicalCodes.read", {
      view: detected.view,
      codeFilter: detected.codeFilter,
      retrieved: ran.result?.retrieved?.length || 0,
      failed: ran.result?.failed?.length || 0,
    });

    return {
      message:
        ran.message ||
        "Unable to retrieve medical codes. No chart update was performed.",
      collectionRef: ran.collectionRef || null,
      proposed: false,
      readOnly: true,
      result: ran.result || null,
    };
  } catch (err) {
    logError("bulkMedicalCodes.handler", err);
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
        "I could not retrieve bulk medical codes. No chart update was performed." +
        (err?.message ? ` (${err.message})` : ""),
      collectionRef: collectionRef || null,
      proposed: false,
      readOnly: true,
    };
  }
}

module.exports = {
  handleBulkMedicalCodes,
};
