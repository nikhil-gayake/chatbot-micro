// Offline context-selection evaluation. Input contains only de-identified
// source aliases, distances, character counts, and reviewer relevance labels.
const fs = require("node:fs");
const { selectSemanticEvidence } = require("../services/vector/clinicalRagEvidenceSelector");

const file = process.argv[2];
if (!file) {
  console.error("Usage: npm run rag:evaluate -- <de-identified-cases.json>");
  process.exit(1);
}

const cases = JSON.parse(fs.readFileSync(file, "utf8"));
if (!Array.isArray(cases) || cases.length === 0) {
  throw new Error("Expected a nonempty array of labeled cases");
}

const rows = [];
for (const k of [3, 5, 8]) {
  let relevantFound = 0;
  let relevantAvailable = 0;
  let selectedCount = 0;
  let chars = 0;
  for (const item of cases) {
    if (!Array.isArray(item.candidates)) throw new Error("Each case needs candidates");
    const candidates = item.candidates.map((candidate) => {
      const length = Number(candidate.chars);
      if (!candidate.sourceKey || !Number.isInteger(length) || length < 1 || length > 1200 ||
          !Number.isFinite(Number(candidate.distance))) {
        throw new Error("Each candidate needs sourceKey, 1–1200 chars, and distance");
      }
      return {
        noteId: String(candidate.noteId || candidate.sourceKey),
        transcriptionId: String(candidate.sourceKey),
        passageIndex: Number(candidate.passageIndex || 0),
        passage: "x".repeat(length),
        distance: Number(candidate.distance),
        relevant: candidate.relevant === true,
      };
    });
    relevantAvailable += candidates.filter((candidate) => candidate.relevant).length;
    const selected = selectSemanticEvidence(candidates, item.question || "", { k });
    relevantFound += selected.passages.filter((candidate) => candidate.relevant).length;
    selectedCount += selected.passages.length;
    chars += selected.passageChars;
  }
  rows.push({
    k,
    cases: cases.length,
    candidateRecall: relevantAvailable ? (relevantFound / relevantAvailable).toFixed(3) : "n/a",
    precision: selectedCount ? (relevantFound / selectedCount).toFixed(3) : "n/a",
    avgPassages: (selectedCount / cases.length).toFixed(1),
    avgChars: Math.round(chars / cases.length),
  });
}
console.table(rows);
