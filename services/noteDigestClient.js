// =====================================================
// Notes-builder digest client (chatbot → notes-builder)
// =====================================================
// Same /generate contract as the frontend FormData digest call.
// Patient identity must come from authorized ClinicalContext / chart —
// never inferred from a stale raw_transcript.

const axios = require("axios");
const { logError } = require("../utils/safeLog");

function getDigestUrl() {
  const raw =
    process.env.NOTES_DIGEST_URL ||
    process.env.NOTES_DIGEST_RAW_TEXT_TO_SUMMARY_TEXT_API ||
    "";
  return String(raw).trim().replace(/\/+$/, "");
}

function stripHtmlToPlain(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function formatDosForDigest(dos) {
  if (!dos) {
    return new Date()
      .toLocaleDateString("en-US", {
        month: "2-digit",
        day: "2-digit",
        year: "numeric",
      })
      .replace(/\//g, "-");
  }
  const s = String(dos).trim();
  // YYYY-MM-DD → MM-DD-YYYY
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[2]}-${iso[3]}-${iso[1]}`;
  return s.replace(/\//g, "-");
}

/**
 * Call notes-builder /generate with sticky (+ optional addendum) text.
 *
 * @param {{
 *   text: string,
 *   noteType?: string,
 *   specialty?: string,
 *   author?: string,
 *   location?: string,
 *   practice?: string,
 *   dos?: string,
 *   userId?: string,
 *   patientName?: string,
 *   patientMrn?: string,
 *   patientDob?: string,
 *   encounterId?: string,
 *   clinicalNoteId?: string,
 * }} args
 * @returns {Promise<{ ok: true, summary: string } | { ok: false, status: number, error: string, mismatch?: object }>}
 */
async function generateNoteSummaryFromText(args = {}) {
  const url = getDigestUrl();
  if (!url) {
    return {
      ok: false,
      status: 500,
      error:
        "Notes digest is not configured (set NOTES_DIGEST_URL on the chatbot service).",
    };
  }

  const plain = stripHtmlToPlain(args.text);
  if (!plain) {
    return {
      ok: false,
      status: 400,
      error: "Sticky note text is empty — nothing to summarize.",
    };
  }

  const form = new FormData();
  const blob = new Blob([plain], { type: "text/plain" });
  form.append("file", blob, "sticky-note.txt");
  form.append("note_type", args.noteType || "summary_note");
  form.append("specialty", args.specialty || "General Medicine");
  form.append("location", args.location || "");
  form.append("author", args.author || "");
  form.append("dos", formatDosForDigest(args.dos));
  form.append("practice", args.practice || "");
  if (args.userId) form.append("userId", String(args.userId));
  if (args.encounterId) form.append("encounter_id", String(args.encounterId));
  if (args.clinicalNoteId) {
    form.append("clinical_note_id", String(args.clinicalNoteId));
  }
  if (args.patientName && String(args.patientName).trim()) {
    form.append("patient_name", String(args.patientName).trim());
  }
  if (args.patientMrn && String(args.patientMrn).trim()) {
    form.append("patient_mrn", String(args.patientMrn).trim());
  }
  if (args.patientDob && String(args.patientDob).trim()) {
    form.append("patient_dob", String(args.patientDob).trim());
  }

  try {
    const response = await axios.post(url, form, {
      timeout: Number(process.env.NOTES_DIGEST_TIMEOUT_MS) || 120000,
      validateStatus: () => true,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });

    if (response.status === 409 || response.data?.error === "PATIENT_MISMATCH") {
      const reason =
        response.data?.reason ||
        response.data?.message ||
        "Sticky note patient identity does not match the selected patient.";
      return {
        ok: false,
        status: 409,
        error: reason,
        mismatch: {
          expected: response.data?.expected || null,
          found: response.data?.found || null,
          mismatch_fields: response.data?.mismatch_fields || [],
        },
      };
    }

    if (response.status < 200 || response.status >= 300) {
      const errText =
        (typeof response.data === "string" && response.data) ||
        response.data?.message ||
        response.data?.error ||
        response.statusText ||
        `Notes API error ${response.status}`;
      return {
        ok: false,
        status: response.status,
        error: String(errText),
      };
    }

    let summary = "";
    if (typeof response.data === "string") {
      summary = response.data;
    } else if (response.data && typeof response.data === "object") {
      summary =
        response.data.summary ||
        response.data.result ||
        response.data.response ||
        response.data.Message ||
        JSON.stringify(response.data);
    }

    summary = String(summary || "").trim();
    if (!summary) {
      return {
        ok: false,
        status: 502,
        error: "Notes digest returned an empty summary.",
      };
    }

    return { ok: true, summary };
  } catch (err) {
    logError("noteDigest.generate", err);
    return {
      ok: false,
      status: 502,
      error:
        err?.message ||
        "Unable to reach the notes digest service right now.",
    };
  }
}

module.exports = {
  getDigestUrl,
  stripHtmlToPlain,
  formatDosForDigest,
  generateNoteSummaryFromText,
};
