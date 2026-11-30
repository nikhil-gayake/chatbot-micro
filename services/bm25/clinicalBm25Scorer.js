// =====================================================
// Okapi BM25 scorer (clinical tokenizer)
// =====================================================
// Ported from AI Engine V2 demo. Independent of SQL/Gemini.

const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "at",
  "by",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "this",
  "that",
  "these",
  "those",
  "it",
  "as",
  "from",
]);

function getK1() {
  const parsed = Number(process.env.CLINICAL_BM25_K1);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_K1;
}

function getB() {
  const parsed = Number(process.env.CLINICAL_BM25_B);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? parsed
    : DEFAULT_B;
}

function tokenizeClinicalText(text) {
  const raw = String(text || "")
    .toLowerCase()
    .replace(/&nbsp;/gi, " ")
    .replace(/<[^>]+>/g, " ");

  const tokens = [];
  const re = /[a-z][a-z0-9+-]*|[0-9]+(?:\.[0-9]+)?/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const token = match[0];
    if (!token || STOPWORDS.has(token)) continue;
    if (token.length === 1 && !/[0-9]/.test(token)) continue;
    tokens.push(token);
  }
  return tokens;
}

function termFrequencies(tokens) {
  const tf = new Map();
  for (const t of tokens) {
    tf.set(t, (tf.get(t) || 0) + 1);
  }
  return tf;
}

function idf(docCount, df) {
  const N = Math.max(1, Number(docCount) || 1);
  const n = Math.max(0, Number(df) || 0);
  return Math.log(1 + (N - n + 0.5) / (n + 0.5));
}

function phraseBonus(queryTokens, docTokens) {
  if (queryTokens.length < 2 || docTokens.length < 2) return 0;
  const q = queryTokens.join(" ");
  const d = docTokens.join(" ");
  if (d.includes(q)) return 1.5;
  let hits = 0;
  for (let i = 0; i < queryTokens.length - 1; i += 1) {
    const bigram = `${queryTokens[i]} ${queryTokens[i + 1]}`;
    if (d.includes(bigram)) hits += 1;
  }
  return hits * 0.35;
}

function exactTermBonus(queryTokens, docTf) {
  let bonus = 0;
  for (const t of queryTokens) {
    if (docTf.has(t)) {
      if (/^[0-9]/.test(t) || t.length >= 6) bonus += 0.25;
      else bonus += 0.08;
    }
  }
  return bonus;
}

function scoreOkapiBm25({
  queryTokens,
  docTermFreq,
  docLength,
  avgDocLength,
  docCount,
  termDocFreq,
  fieldWeight = 1,
  k1 = getK1(),
  b = getB(),
  docTokens = null,
} = {}) {
  const qTokens = Array.isArray(queryTokens) ? queryTokens : [];
  if (!qTokens.length) return 0;

  const tf =
    docTermFreq instanceof Map
      ? docTermFreq
      : new Map(Object.entries(docTermFreq || {}));
  const dfMap =
    termDocFreq instanceof Map
      ? termDocFreq
      : new Map(Object.entries(termDocFreq || {}));

  const avgdl = Math.max(1, Number(avgDocLength) || 1);
  const dl = Math.max(1, Number(docLength) || 1);
  let score = 0;

  const seen = new Set();
  for (const term of qTokens) {
    if (seen.has(term)) continue;
    seen.add(term);
    const f = tf.get(term) || 0;
    if (f <= 0) continue;
    const df = dfMap.get(term) || 0;
    const idfVal = idf(docCount, df);
    const denom = f + k1 * (1 - b + (b * dl) / avgdl);
    score += idfVal * ((f * (k1 + 1)) / denom);
  }

  score += exactTermBonus(qTokens, tf);
  if (Array.isArray(docTokens)) {
    score += phraseBonus(qTokens, docTokens);
  }

  const weight = Number(fieldWeight);
  return score * (Number.isFinite(weight) && weight > 0 ? weight : 1);
}

function scoreDocumentText(queryText, documentText, corpus = {}, fieldWeight = 1) {
  const queryTokens = tokenizeClinicalText(queryText);
  const docTokens = tokenizeClinicalText(documentText);
  const tf = termFrequencies(docTokens);
  return scoreOkapiBm25({
    queryTokens,
    docTermFreq: tf,
    docLength: docTokens.length,
    avgDocLength: corpus.avgDocLength || docTokens.length || 1,
    docCount: corpus.docCount || 1,
    termDocFreq: corpus.termDocFreq || {},
    fieldWeight,
    docTokens,
  });
}

module.exports = {
  DEFAULT_K1,
  DEFAULT_B,
  getK1,
  getB,
  tokenizeClinicalText,
  termFrequencies,
  idf,
  scoreOkapiBm25,
  scoreDocumentText,
  phraseBonus,
  exactTermBonus,
};
