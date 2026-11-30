// =====================================================
// Note section copy helpers (read-only, chatbot-local)
// =====================================================
// Extract Original / Summarized / Attestation for chat display.
// Attestation rules mirror RoundingList + NoteEditor heading patterns.
// Does NOT write notes or touch the clipboard (UI Copy button does that).

const SECTION = Object.freeze({
  ORIGINAL: "original",
  SUMMARY: "summary",
  ATTESTATION: "attestation",
});

/** Product heading patterns (RL uses Attending; NoteEditor uses Resident/APP). */
const ATTESTATION_HEADING_RE =
  /(ATTENDING\s+PHYSICIAN\s+ATTESTATION|RESIDENT\s*\/?\s*APP\s*ATTESTATION|RESIDENT\s+ATTESTATION|APP\s+ATTESTATION)/i;

function stripHtmlToPlain(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Detect which note section the clinician wants to copy/show.
 * @returns {{ section: string } | null}
 */
function detectCopyNoteSectionIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Do not steal save/update draft writes
  if (
    /\b(save|update|persist|write\s+back|commit)\b/.test(lower) &&
    /\bnote\b/.test(lower) &&
    !/\b(copy|show|give|extract|display)\b/.test(lower)
  ) {
    return null;
  }

  const wantsCopyOrShow =
    /\b(copy|show|give|extract|display|retrieve|pull)\b/.test(lower) ||
    /\bso\s+i\s+can\s+copy\b/.test(lower) ||
    /\bfor\s+copying\b/.test(lower);

  if (!wantsCopyOrShow) return null;

  if (/\battestation\b/.test(lower)) {
    return { section: SECTION.ATTESTATION };
  }

  if (
    /\b(summarized|summary)\b/.test(lower) &&
    /\bnote\b/.test(lower)
  ) {
    return { section: SECTION.SUMMARY };
  }

  if (
    /\b(original|raw)\b/.test(lower) &&
    /\bnote\b/.test(lower)
  ) {
    return { section: SECTION.ORIGINAL };
  }

  // "copy the note" without qualifier → ambiguous; ask via schema if needed
  if (/\bcopy\b/.test(lower) && /\bnote\b/.test(lower)) {
    return { section: null, ambiguous: true };
  }

  return null;
}

/**
 * Extract attestation section from summarized HTML or plain text.
 * Returns only content from the attestation heading onward.
 *
 * @param {string} htmlOrText
 * @returns {{ found: boolean, text: string, heading: string|null }}
 */
function extractAttestationSection(htmlOrText) {
  const raw = String(htmlOrText || "");
  if (!raw.trim()) {
    return { found: false, text: "", heading: null };
  }

  // Prefer block-aware HTML split when tags are present
  if (/<[a-z][\s\S]*>/i.test(raw)) {
    const fromHtml = extractAttestationFromHtmlBlocks(raw);
    if (fromHtml.found) return fromHtml;
  }

  const plain = stripHtmlToPlain(raw);
  const match = plain.match(ATTESTATION_HEADING_RE);
  if (!match || match.index == null) {
    return { found: false, text: "", heading: null };
  }

  const text = plain.slice(match.index).trim();
  if (!text) {
    return { found: false, text: "", heading: null };
  }

  return {
    found: true,
    text,
    heading: String(match[0] || "").trim() || null,
  };
}

/**
 * Split HTML into coarse top-level chunks and take from attestation heading.
 * Avoids returning the entire summarized note as "attestation".
 */
function extractAttestationFromHtmlBlocks(html) {
  const src = String(html || "");
  // Normalize into block-ish chunks separated by closing block tags / HR
  const chunks = src
    .split(/(?=<p\b|<div\b|<h[1-6]\b|<hr\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);

  if (!chunks.length) {
    return { found: false, text: "", heading: null };
  }

  let start = -1;
  let heading = null;
  for (let i = 0; i < chunks.length; i += 1) {
    const plain = stripHtmlToPlain(chunks[i]);
    const m = plain.match(ATTESTATION_HEADING_RE);
    if (m) {
      start = i;
      heading = String(m[0] || "").trim();
      break;
    }
  }

  if (start < 0) {
    return { found: false, text: "", heading: null };
  }

  const sliceHtml = chunks.slice(start).join("\n");
  const text = stripHtmlToPlain(sliceHtml);
  if (!text) {
    return { found: false, text: "", heading: null };
  }

  return { found: true, text, heading };
}

function sectionLabel(section) {
  if (section === SECTION.ORIGINAL) return "ORIGINAL NOTE";
  if (section === SECTION.SUMMARY) return "SUMMARIZED NOTE";
  if (section === SECTION.ATTESTATION) {
    return "ATTENDING PHYSICIAN ATTESTATION";
  }
  return "NOTE SECTION";
}

/**
 * Build the chat message body for a requested section (no LLM rewrite).
 *
 * @param {{
 *   section: string,
 *   originalText?: string,
 *   summaryText?: string,
 *   summaryHtml?: string,
 *   noteId?: string|null,
 *   encounterId?: string|null,
 * }} args
 */
function buildCopySectionMessage(args = {}) {
  const section = args.section;
  const encounterId = args.encounterId || null;
  const noteId = args.noteId || null;
  const footer = [
    "",
    "Use the Copy button on this message to copy the content.",
    "No chart write was performed.",
    encounterId ? `Encounter ID: ${encounterId}` : null,
    noteId ? `Note ID: ${noteId}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  if (section === SECTION.ORIGINAL) {
    const body = String(args.originalText || "").trim();
    if (!body) {
      return {
        ok: false,
        message:
          "No original note content was found for this encounter." +
          (encounterId ? ` (encounter ${encounterId})` : "") +
          "\nNo chart write was performed.",
      };
    }
    return {
      ok: true,
      section,
      message: `${sectionLabel(section)}\n-----\n${body}\n-----${footer}`,
    };
  }

  if (section === SECTION.SUMMARY) {
    const body = String(args.summaryText || "").trim();
    if (!body) {
      return {
        ok: false,
        message:
          "No summarized note content was found for this encounter." +
          (encounterId ? ` (encounter ${encounterId})` : "") +
          "\nNo chart write was performed.",
      };
    }
    return {
      ok: true,
      section,
      message: `${sectionLabel(section)}\n-----\n${body}\n-----${footer}`,
    };
  }

  if (section === SECTION.ATTESTATION) {
    const source = args.summaryHtml || args.summaryText || "";
    const extracted = extractAttestationSection(source);
    if (!extracted.found || !extracted.text) {
      return {
        ok: false,
        message:
          "Attestation is not present in this encounter's summarized note." +
          (encounterId ? ` (encounter ${encounterId})` : "") +
          "\nNo chart write was performed.",
      };
    }
    return {
      ok: true,
      section,
      message: `${sectionLabel(section)}\n-----\n${extracted.text}\n-----${footer}`,
    };
  }

  return {
    ok: false,
    message:
      'Which section should I show for copying? Reply with "original note", "summarized note", or "attestation".\nNo chart write was performed.',
  };
}

module.exports = {
  SECTION,
  ATTESTATION_HEADING_RE,
  stripHtmlToPlain,
  detectCopyNoteSectionIntent,
  extractAttestationSection,
  extractAttestationFromHtmlBlocks,
  sectionLabel,
  buildCopySectionMessage,
};
