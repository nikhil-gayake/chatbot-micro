const { evidenceTraceEnabled, noteReject } = require("../evidenceDiagnostics");

const DEFAULT_K = 5;
const BROAD_K = 8;
const MAX_EVIDENCE_CHARS = 7200;

function chooseTopK(question, configuredK = process.env.CLINICAL_RAG_TOP_K) {
  const override = Number(configuredK);
  if (configuredK !== "" && configuredK != null &&
      Number.isInteger(override) && override >= 3 && override <= 8) return override;
  return /\b(history|timeline|trend|over time|across (?:notes|visits|encounters)|compare|summari[sz]e|all (?:notes|visits|records))\b/i
    .test(String(question || "")) ? BROAD_K : DEFAULT_K;
}

function selectSemanticEvidence(candidates, question, options = {}) {
  const k = Math.min(Math.max(Number(options.k) || chooseTopK(question), 1), 8);
  const charBudget = Math.min(Math.max(Number(options.charBudget) || MAX_EVIDENCE_CHARS, 1200), 9600);
  const ranked = [];
  for (const item of Array.isArray(candidates) ? candidates : []) {
    const usable = item && typeof item.passage === "string" && item.passage.trim() &&
      ((item.rankScore != null && Number.isFinite(Number(item.rankScore))) ||
        (item.distance != null && Number.isFinite(Number(item.distance))));
    if (!usable) noteReject("missing_rank_or_distance");
    else ranked.push(item);
  }
  ranked.sort((a, b) => {
      if (a.rankScore != null || b.rankScore != null) {
        return Number(b.rankScore || 0) - Number(a.rankScore || 0);
      }
      return Number(a.distance) - Number(b.distance);
    });
  const selected = [];
  const selectedKeys = new Set();
  const perNote = new Map();
  let chars = 0;

  function add(item, maxPerNote, recordDrop) {
    const noteKey = String(item.noteId || item.transcriptionId || "unknown");
    const key = `${item.transcriptionId || noteKey}:${item.passageIndex ?? item.passage}`;
    if (selectedKeys.has(key)) {
      if (recordDrop) noteReject("duplicate_passage");
      return;
    }
    if ((perNote.get(noteKey) || 0) >= maxPerNote) {
      if (recordDrop) noteReject("per_note_cap");
      return;
    }
    if (chars + item.passage.length > charBudget) {
      if (recordDrop) noteReject("char_budget");
      return;
    }
    selected.push(item);
    selectedKeys.add(key);
    perNote.set(noteKey, (perNote.get(noteKey) || 0) + 1);
    chars += item.passage.length;
  }

  // Prefer coverage across notes, then add more sections from the best matches.
  for (const item of ranked) {
    if (selected.length >= k) break;
    add(item, 2);
  }
  for (const item of ranked) {
    if (selected.length >= k) {
      if (evidenceTraceEnabled()) noteReject("top_k");
      else break;
      continue;
    }
    add(item, 8, true);
  }
  return { k, passages: selected, passageChars: chars, candidateCount: ranked.length };
}

module.exports = {
  DEFAULT_K,
  BROAD_K,
  MAX_EVIDENCE_CHARS,
  chooseTopK,
  selectSemanticEvidence,
};
