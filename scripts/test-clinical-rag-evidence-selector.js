const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  chooseTopK,
  selectSemanticEvidence,
} = require("../services/vector/clinicalRagEvidenceSelector");

test("server chooses a compact k and broadens only for multi-note questions", () => {
  assert.equal(chooseTopK("What was the documented allergy?", ""), 5);
  assert.equal(chooseTopK("Summarize the patient history across visits", ""), 8);
});

test("selection respects note diversity and a bounded evidence budget", () => {
  const candidates = [
    ...Array.from({ length: 4 }, (_, index) => ({
      noteId: "note-a", transcriptionId: "session-a", passageIndex: index,
      passage: `A${index}`.padEnd(900, "a"), distance: 0.1 + index * 0.01,
    })),
    ...Array.from({ length: 4 }, (_, index) => ({
      noteId: `note-${index}`, transcriptionId: `session-${index}`, passageIndex: 0,
      passage: `B${index}`.padEnd(900, "b"), distance: 0.2 + index * 0.01,
    })),
  ];
  const result = selectSemanticEvidence(candidates, "patient history across visits", { k: 8 });
  assert.equal(result.k, 8);
  assert.ok(result.passages.length <= 8);
  assert.ok(result.passageChars <= 7200);
  assert.equal(result.passages.slice(0, 4).filter((item) => item.noteId === "note-a").length, 2);
  assert.ok(result.passages.some((item) => item.noteId === "note-0"));
});

test("duplicate passages and invalid distances do not inflate the evidence set", () => {
  const item = { noteId: "note-a", transcriptionId: "session-a", passageIndex: 0,
    passage: "Synthetic summary", distance: 0.1 };
  const result = selectSemanticEvidence([item, { ...item },
    { ...item, passageIndex: 1, distance: "invalid" }], "allergy");
  assert.equal(result.passages.length, 1);
});
