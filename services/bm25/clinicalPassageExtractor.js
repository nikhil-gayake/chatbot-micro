// =====================================================
// Clinical passage extractor for BM25
// =====================================================

const crypto = require("crypto");
const { tokenizeForSearch, searchExpansionFor } = require("./clinicalSearchText");

const SOURCE_TYPES = Object.freeze({
  TRANSCRIPTION_SUMMARY: "transcription_summary",
  TRANSCRIPTION_RAW: "transcription_raw",
});

const FIELD_WEIGHTS = Object.freeze({
  [SOURCE_TYPES.TRANSCRIPTION_SUMMARY]: 1.2,
  [SOURCE_TYPES.TRANSCRIPTION_RAW]: 0.45,
});

const SECTION_HEADING_RE =
  /(?:^|\n)\s*(patient demographics|reason for consultation|history of present illness|chief complaint|case summary|interim updates|updates|subjective|objective|hpi|ros|review of systems|past medical history|pmh|current inpatient medications|current medications|medications?|assessment\s*(?:and|&|\/)?\s*plan|assessment\/plan|assessment|recommendations|plan|physical examination|physical exam|exam|vitals?|allergies|social history|family history|hospital course|labs|imaging|discharge diagnoses|discharge medications|follow-up|attending physician attestation|attestation)\s*:?\s*(?=\n|$)/gi;

function getPassageSizeChars() {
  const parsed = Number(process.env.CLINICAL_BM25_PASSAGE_CHARS);
  if (Number.isFinite(parsed) && parsed >= 300 && parsed <= 6000) {
    return Math.floor(parsed);
  }
  return 1200;
}

function getPassageOverlapChars() {
  const parsed = Number(process.env.CLINICAL_BM25_PASSAGE_OVERLAP);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1000) {
    return Math.floor(parsed);
  }
  return 150;
}

function normalizeClinicalHtml(text) {
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function contentHash(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function fieldWeightFor(sourceType) {
  return FIELD_WEIGHTS[sourceType] || 1;
}

function splitIntoPassages(rawText, options = {}) {
  const size = options.passageChars || getPassageSizeChars();
  const overlap = Math.min(
    options.overlapChars ?? getPassageOverlapChars(),
    Math.max(0, size - 50),
  );
  const normalized = normalizeClinicalHtml(rawText);
  if (!normalized) return [];

  const sections = [];
  const matches = [...normalized.matchAll(SECTION_HEADING_RE)];
  if (matches.length) {
    for (let i = 0; i < matches.length; i += 1) {
      const start = matches[i].index;
      const end =
        i + 1 < matches.length ? matches[i + 1].index : normalized.length;
      const heading = String(matches[i][1] || "")
        .replace(/\s+/g, " ")
        .trim();
      const body = normalized.slice(start, end).trim();
      if (body) sections.push({ heading, text: body });
    }
    if (matches[0].index > 0) {
      const preamble = normalized.slice(0, matches[0].index).trim();
      if (preamble) sections.unshift({ heading: null, text: preamble });
    }
  } else {
    sections.push({ heading: null, text: normalized });
  }

  const passages = [];
  for (const section of sections) {
    const text = section.text;
    if (text.length <= size) {
      passages.push({
        heading: section.heading,
        passageText: text,
        searchableText: text,
      });
      continue;
    }
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + size);
      if (end < text.length) {
        const window = text.slice(start, end);
        const breakAt = Math.max(
          window.lastIndexOf("\n\n"),
          window.lastIndexOf(". "),
          window.lastIndexOf("\n"),
        );
        if (breakAt > size * 0.4) end = start + breakAt + 1;
      }
      const chunk = text.slice(start, end).trim();
      if (chunk) {
        passages.push({
          heading: section.heading,
          passageText: chunk,
          searchableText: chunk,
        });
      }
      if (end >= text.length) break;
      start = Math.max(end - overlap, start + 1);
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const p of passages) {
    const hash = contentHash(p.passageText);
    if (seen.has(hash)) continue;
    seen.add(hash);
    deduped.push({ ...p, contentHash: hash });
  }
  return deduped;
}

/**
 * Build passage records from evidence / note channels.
 */
function passagesFromEvidence(evidence, { patientId, practiceId } = {}) {
  if (!evidence) return [];

  const channels = [];
  if (evidence.generatedSummary) {
    channels.push({
      sourceType: SOURCE_TYPES.TRANSCRIPTION_SUMMARY,
      text: evidence.generatedSummary,
      sourceRecordId:
        evidence.transcriptionSessionId || evidence.noteId || evidence.evidenceId,
    });
  }
  if (evidence.originalTranscript) {
    channels.push({
      sourceType: SOURCE_TYPES.TRANSCRIPTION_RAW,
      text: evidence.originalTranscript,
      sourceRecordId:
        evidence.transcriptionSessionId || evidence.noteId || evidence.evidenceId,
    });
  }

  const out = [];
  for (const ch of channels) {
    const chunks = splitIntoPassages(ch.text);
    chunks.forEach((chunk, passageIndex) => {
      // passageText remains the citation source. Expansion only affects search tokens.
      const tokens = tokenizeForSearch(chunk.searchableText);
      const searchExpansion = searchExpansionFor(chunk.searchableText);
      out.push({
        patientId: patientId || evidence.patientId || null,
        practiceId: practiceId || evidence.practiceId || null,
        encounterId: evidence.encounterId || null,
        noteId: evidence.noteId || null,
        noteStatus: evidence.noteStatus || null,
        sourceType: ch.sourceType,
        sourceRecordId: String(ch.sourceRecordId),
        passageIndex,
        heading: chunk.heading,
        passageText: chunk.passageText,
        searchableText: chunk.searchableText,
        searchExpansion,
        tokenCount: tokens.length,
        contentHash: chunk.contentHash,
        fieldWeight: fieldWeightFor(ch.sourceType),
        evidenceId: evidence.evidenceId || null,
        dateOfService: evidence.dateOfService || null,
        tokens,
        termFreq: (() => {
          const tf = {};
          for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
          return tf;
        })(),
      });
    });
  }
  return out;
}

module.exports = {
  SOURCE_TYPES,
  FIELD_WEIGHTS,
  normalizeClinicalHtml,
  contentHash,
  splitIntoPassages,
  passagesFromEvidence,
  fieldWeightFor,
  getPassageSizeChars,
  getPassageOverlapChars,
};
