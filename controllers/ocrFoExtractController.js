// =====================================================
// POST /api/ai/ocr/fo/patient-document/extract
// =====================================================
// Authenticated FO OCR extract proxy — no patient writes.

const db = require("../config/db");
const { AuthorizationError } = require("../services/authorizationService");
const { runFoOcrExtract } = require("../services/ocrFoExtractService");
const { logError } = require("../utils/safeLog");

async function extractFoPatientDocumentHandler(req, res) {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "No document uploaded. Use field name 'document'.",
      });
    }

    const pool = await db.getPool();
    const result = await runFoOcrExtract({
      pool,
      req,
      file: req.file,
    });

    return res.status(result.status || (result.success ? 200 : 400)).json({
      success: result.success,
      message: result.message,
      ...(result.success
        ? {
            data: result.data,
            scope: result.scope,
            createdPatient: false,
            patientWrite: false,
          }
        : {}),
    });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return res.status(err.status || 403).json({
        success: false,
        message: err.message || "Access denied",
      });
    }
    logError("ocrFo.extract.controller", err);
    return res.status(500).json({
      success: false,
      message: "Unable to process document OCR. No patient was created.",
    });
  }
}

module.exports = {
  extractFoPatientDocumentHandler,
};
