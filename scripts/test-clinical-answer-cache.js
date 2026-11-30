const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  cacheableQuestion, chartFingerprint, cacheKey, isCacheableAnswer,
} = require("../services/cache/clinicalAnswerCache");
const { embeddingKey } = require("../services/cache/clinicalQueryEmbeddingCache");

const context = {
  actorId: "00000000-0000-4000-8000-000000000001",
  practiceId: "00000000-0000-4000-8000-000000000002",
  patientId: "00000000-0000-4000-8000-000000000003",
  epoch: 1,
};
const qa = { intent: "CLINICAL_QA" };

test("only reviewed standalone chart paraphrases share a cache key", () => {
  assert.equal(
    cacheableQuestion("Summarize this patient's medical history?", qa, []),
    cacheableQuestion("Give me this patient's medical history.", qa, []),
  );
  assert.notEqual(
    cacheableQuestion("What was this patient's dose yesterday?", qa, []),
    cacheableQuestion("What was this patient's dose today?", qa, []),
  );
  assert.equal(cacheableQuestion("Summarize this patient's medical history?", qa,
    [{ role: "user", content: "other question" }]), "medical_history_summary");
  assert.equal(cacheableQuestion("What was this patient's dose yesterday?", qa,
    [{ role: "user", content: "other question" }]), null);
  assert.equal(cacheableQuestion("Update this patient's medical history", qa, []), null);
  assert.equal(cacheableQuestion("Summarize this patient's medical history", {
    intent: "WORKFLOW_ACTION",
  }, []), null);
});

test("cache keys separate doctors, patients, epochs, and preferences", () => {
  const key = cacheKey(context, "history", "fingerprint", { responseLength: "brief" });
  assert.notEqual(key, cacheKey({ ...context, actorId: "other" }, "history",
    "fingerprint", { responseLength: "brief" }));
  assert.notEqual(key, cacheKey({ ...context, patientId: "other" }, "history",
    "fingerprint", { responseLength: "brief" }));
  assert.notEqual(key, cacheKey({ ...context, epoch: 2 }, "history",
    "fingerprint", { responseLength: "brief" }));
  assert.notEqual(key, cacheKey(context, "history", "fingerprint",
    { responseLength: "detailed" }));
  assert.equal(key.includes(context.patientId), false);
});

test("query embedding keys separate patient and doctor scope", () => {
  const key = embeddingKey(context, "synthetic note question");
  assert.notEqual(key, embeddingKey({ ...context, patientId: "other" },
    "synthetic note question"));
  assert.notEqual(key, embeddingKey({ ...context, actorId: "other" },
    "synthetic note question"));
  assert.equal(key.includes("synthetic note question"), false);
});

test("chart fingerprint changes when a saved summary changes", async () => {
  let digest = "before";
  const pool = { execute: async (sql) => sql.includes("summary_digest")
    ? [[{ summary_digest: digest }]] : [[{ ok: 1 }]] };
  const first = await chartFingerprint(pool, context, { allergies: [] });
  assert.equal(first, await chartFingerprint(pool, context, {
    allergies: [], createdAt: "later", updatedAt: "later",
  }));
  digest = "after";
  const second = await chartFingerprint(pool, context, { allergies: [] });
  assert.notEqual(first, second);
  const third = await chartFingerprint(pool, context, { allergies: ["synthetic"] });
  assert.notEqual(second, third);
});

test("fallback and unprovenanced answers are not cached", () => {
  assert.equal(isCacheableAnswer("This is a grounded synthetic summary with a note citation.", [],
    ["search_clinical_summaries_hybrid"]), false);
  assert.equal(isCacheableAnswer("The chart changed. Please try again.", [{
    noteId: "note-synthetic",
  }], ["search_clinical_summaries_hybrid"]), false);
  assert.equal(isCacheableAnswer("This is a grounded synthetic summary citing note-synthetic.", [{
    noteId: "note-synthetic",
  }], ["search_clinical_summaries_hybrid"]), true);
  assert.equal(isCacheableAnswer("This is a grounded synthetic summary citing note-synthetic.", [{
    noteId: "note-synthetic",
  }], ["search_clinical_summaries_hybrid", "get_documented_medications"]), false);
});
