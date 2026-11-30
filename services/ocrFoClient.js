// =====================================================
// Server-side FO OCR client (chatbot → OCR-Microservice)
// =====================================================
// Never expose OCR_SERVICE_URL to the LLM or client responses.
// Memory buffers only — no disk persistence.

const axios = require("axios");
const { logError, logInfo } = require("../utils/safeLog");

function getOcrServiceUrl() {
  const raw = process.env.OCR_SERVICE_URL || "";
  return String(raw).trim().replace(/\/+$/, "");
}

function getOcrTimeoutMs() {
  const n = Number(process.env.OCR_TIMEOUT_MS);
  if (Number.isFinite(n) && n >= 1000) return Math.floor(n);
  return 90000;
}

/**
 * Proxy a single FO patient document to the existing OCR extract endpoint.
 *
 * @param {{ buffer: Buffer, mimeType: string, originalname?: string, size?: number }} file
 * @returns {Promise<{ ok: true, data: object, documentType?: string } | { ok: false, status: number, message: string }>}
 */
async function extractFoPatientDocument(file) {
  const base = getOcrServiceUrl();
  if (!base) {
    return {
      ok: false,
      status: 500,
      message: "OCR service is not configured (set OCR_SERVICE_URL).",
    };
  }

  if (!file?.buffer || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    return {
      ok: false,
      status: 400,
      message: "No document uploaded. Use field name 'document'.",
    };
  }

  const mimeType = String(file.mimeType || "application/octet-stream");
  const fileName = String(file.originalname || "document").slice(0, 120);

  const form = new FormData();
  const blob = new Blob([file.buffer], { type: mimeType });
  form.append("document", blob, fileName);

  const url = `${base}/api/ocr/fo/patient-document/extract`;

  logInfo("ocrFo.proxy", {
    bytes: file.buffer.length,
    mimeType,
    // no filename / PHI / base64
  });

  try {
    const response = await axios.post(url, form, {
      timeout: getOcrTimeoutMs(),
      validateStatus: () => true,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });

    if (response.status === 200 && response.data?.success === true) {
      return {
        ok: true,
        data: response.data.data || response.data,
        documentType: response.data?.data?.documentType || null,
      };
    }

    const upstreamMessage =
      response.data?.message ||
      (response.status >= 500
        ? "OCR service failed. Please try again."
        : "OCR extraction failed.");

    logError(
      "ocrFo.proxy",
      { name: "OcrUpstreamError", status: response.status },
      { upstreamStatus: response.status },
    );

    return {
      ok: false,
      status: response.status >= 400 && response.status < 600 ? response.status : 502,
      message: upstreamMessage,
    };
  } catch (err) {
    const isTimeout =
      err?.code === "ECONNABORTED" ||
      /timeout/i.test(String(err?.message || ""));
    logError("ocrFo.proxy", err, { timeout: isTimeout });
    if (isTimeout) {
      return {
        ok: false,
        status: 504,
        message: "OCR service timed out. Please try again with a clearer image.",
      };
    }
    return {
      ok: false,
      status: 502,
      message: "OCR service is unavailable. Please try again later.",
    };
  }
}

module.exports = {
  getOcrServiceUrl,
  getOcrTimeoutMs,
  extractFoPatientDocument,
};
