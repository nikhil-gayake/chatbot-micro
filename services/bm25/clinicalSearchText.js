// =====================================================
// Searchable representation for clinical BM25
// =====================================================
// passageText stays the citation source. Token expansion only
// affects the search token stream. The Okapi formula is unchanged.

const { tokenizeClinicalText } = require("./clinicalBm25Scorer");

// Validated clinical and common companion terms. A concatenated token is
// expanded only when the entire token (or hyphen part) is a full cover of
// two or more of these terms. Short residuals are never invented.
const CLINICAL_SEARCH_LEXICON = Object.freeze([
  "prediabetes",
  "diabetes",
  "headache",
  "migraine",
  "allergies",
  "allergy",
  "allergic",
  "medication",
  "medications",
  "history",
  "hypertension",
  "hyperlipidemia",
  "asthma",
  "insulin",
  "metformin",
  "vitamin",
  "vitamins",
  "pneumonia",
  "fracture",
  "anxiety",
  "depression",
]);

const LEXICON_BY_LENGTH = Object.freeze(
  [...CLINICAL_SEARCH_LEXICON].sort((a, b) => b.length - a.length || a.localeCompare(b)),
);
const LEXICON_SET = Object.freeze(new Set(CLINICAL_SEARCH_LEXICON));

function segmentByLexicon(text) {
  const value = String(text || "").toLowerCase();
  if (!value || value.length < 8) return null;
  const parts = [];
  let index = 0;
  while (index < value.length) {
    let matched = null;
    for (const term of LEXICON_BY_LENGTH) {
      if (value.startsWith(term, index)) {
        matched = term;
        break;
      }
    }
    if (!matched) return null;
    parts.push(matched);
    index += matched.length;
  }
  return parts.length >= 2 ? parts : null;
}

function lexiconPluralBridge(token) {
  // Search-token only. Bridge simple English plurals to lexicon singulars
  // (headaches -> headache) without changing passageText.
  const value = String(token || "").toLowerCase();
  if (!value || value.length < 4) return [];
  const out = [];
  for (const term of LEXICON_BY_LENGTH) {
    if (value === `${term}s` || value === `${term}es`) out.push(term);
    if (term === `${value}s` || term === `${value}es`) out.push(term);
  }
  return out;
}

function expandOneToken(token) {
  const value = String(token || "").toLowerCase();
  if (!value) return [];
  const out = new Set([value]);

  // Hyphen is a recoverable boundary. Emit the dehyphenated form and only
  // lexicon-validated parts. Do not emit arbitrary hyphen crumbs such as
  // "high" from "high-intensity".
  if (value.includes("-")) {
    const parts = value.split("-").filter(Boolean);
    if (parts.length > 1) {
      out.add(parts.join(""));
      for (const part of parts) {
        if (LEXICON_SET.has(part)) out.add(part);
        const segmented = segmentByLexicon(part);
        if (segmented) {
          for (const piece of segmented) out.add(piece);
        }
        for (const plural of lexiconPluralBridge(part)) out.add(plural);
      }
    }
  } else {
    const segmented = segmentByLexicon(value);
    if (segmented) {
      for (const piece of segmented) out.add(piece);
    }
    for (const plural of lexiconPluralBridge(value)) out.add(plural);
  }

  // Lexicon terms with a short alphabetic prefix expose the root term
  // (prediabetes -> diabetes). The full token must already be in the lexicon.
  if (LEXICON_SET.has(value)) {
    for (const term of LEXICON_BY_LENGTH) {
      if (term === value || !value.endsWith(term)) continue;
      const prefix = value.slice(0, value.length - term.length);
      if (/^[a-z]{2,4}$/.test(prefix)) out.add(term);
    }
  }
  return [...out];
}

function expandClinicalSearchTokens(tokens) {
  // Keep every base token occurrence so BM25 term frequencies stay intact.
  // Append each expansion term at most once per document token stream.
  const base = Array.isArray(tokens) ? tokens.filter(Boolean) : [];
  const out = [...base];
  const seen = new Set(base);
  for (const token of base) {
    for (const piece of expandOneToken(token)) {
      if (!piece || seen.has(piece)) continue;
      seen.add(piece);
      out.push(piece);
    }
  }
  return out;
}

function clinicalQueryTerms(tokens) {
  return [...new Set(
    (Array.isArray(tokens) ? tokens : [])
      .map((token) => String(token || "").toLowerCase())
      .filter((token) => LEXICON_SET.has(token)),
  )];
}

function tokenStreamHasTerm(tokens, term) {
  const want = String(term || "").toLowerCase();
  return (Array.isArray(tokens) ? tokens : []).some((token) => String(token || "").toLowerCase() === want);
}

function tokenizeForSearch(text) {
  return expandClinicalSearchTokens(tokenizeClinicalText(text));
}

function searchExpansionFor(text) {
  const base = tokenizeClinicalText(text);
  const expanded = tokenizeForSearch(text);
  const baseSet = new Set(base);
  return expanded.filter((token) => !baseSet.has(token));
}

module.exports = {
  CLINICAL_SEARCH_LEXICON,
  LEXICON_SET,
  segmentByLexicon,
  expandOneToken,
  expandClinicalSearchTokens,
  tokenizeForSearch,
  searchExpansionFor,
  clinicalQueryTerms,
  tokenStreamHasTerm,
};
