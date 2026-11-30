/**
 * Phase 2: reuse an authorized chart instead of loading it again.
 *
 * Usage:
 *   node scripts/test-chart-reuse.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "1";

const engine = require("../services/aiChatEngine");
let geminiCalls = 0;
let handlerRan = false;
engine.runChatEngine = async () => {
  geminiCalls += 1;
  handlerRan = true;
  return "stub";
};
engine.runChatEngineWithTools = async () => {
  geminiCalls += 1;
  handlerRan = true;
  return { text: "stub answer", functionCalls: [], modelContent: null };
};

const answerCache = require("../services/cache/clinicalAnswerCache");
const {
  markChartLoadedFromDatabase,
  chartWasLoadedFromDatabase,
  chartMatchesAuthorizedContext,
  reusableDatabaseChart,
} = require("../utils/patientFetch");
const { createClinicalContext } = require("../services/clinicalContextService");
const { executeTool, clearRegistryForTests } = require("../services/toolRegistry");
const { ensureRegistered } = require("../services/tools/readOnlyClinicalTools");
const { dispatchWithClinicalAnswerCache } = require("../controllers/aiController");

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorA = "44444444-4444-4444-8444-444444444444";
const actorB = "55555555-5555-4555-8555-555555555555";

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function contextFor(patientId, practiceId, actorId, epoch = 1) {
  return createClinicalContext({
    actorId,
    practiceId,
    patientId,
    encounterId: null,
    epoch,
  });
}

function databaseChart(patientId, practiceId, extra = {}) {
  return markChartLoadedFromDatabase({
    patient: { id: patientId, first_name: "Synthetic", last_name: "Patient" },
    encounters: [],
    notes: [],
    compressedSummary: "",
    transcripts: [],
    practiceId,
    ...extra,
  });
}

function redisChart(patientId, practiceId) {
  return JSON.parse(JSON.stringify(databaseChart(patientId, practiceId)));
}

function countingPool(options = {}) {
  const sqls = [];
  return {
    sqls,
    execute: async (sql, params = []) => {
      sqls.push({ sql, params });
      if (sql.includes("summary_digest")) {
        const digest = options.digest ? options.digest() : "digest-stable";
        return [[{ summary_digest: digest }]];
      }
      if (sql.includes("SELECT 1 AS ok")) {
        return options.unauthorized ? [[]] : [[{ ok: 1 }]];
      }
      if (sql.includes("raw_transcript")) {
        return [[{
          encounter_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          date_of_service: "2026-01-15",
          location_name: "Unit",
          summarized_text: "Synthetic summary",
          raw_transcript: "Synthetic transcript",
        }]];
      }
      if (sql.includes("FROM public.patients")) {
        return [[{
          id: params[0],
          first_name: "Synthetic",
          last_name: "Patient",
          dob: "1993-06-07",
          gender: "F",
          mrn: "SYN-1",
        }]];
      }
      if (sql.includes("FROM public.encounters")) {
        return [[{
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          date_of_service: "2026-01-15",
          location_name: "Unit",
          visit_status: "active",
          visit_type: "outpatient",
        }]];
      }
      return [[]];
    },
  };
}

/**
 * Count full-chart transcript fetches only.
 * Progress-note tool SQL also selects raw_transcript; that is not fetchFullPatientData.
 */
function fullChartLoads(sqls) {
  return sqls.filter((entry) => {
    const sql = entry.sql || "";
    if (!sql.includes("raw_transcript")) return false;
    if (sql.includes("note_type = 'progress_note'")) return false;
    return sql.includes("FROM public.encounters");
  }).length;
}

const originalRead = answerCache.readClinicalAnswer;
let cachedAnswer = null;
answerCache.readClinicalAnswer = async () => cachedAnswer;

async function dispatchChart(label, { chart, context, prompt, intent, history, pool, epochOk = true }) {
  const before = geminiCalls;
  handlerRan = false;
  const answer = await dispatchWithClinicalAnswerCache({
    patientData: chart,
    history: history || [],
    prompt,
    classification: { intent },
    clinicalContext: context,
    pool,
    expectedEpoch: context.epoch,
    assertContextActive: async () => ({ ok: epochOk }),
    doctorPreferences: {},
    onCacheCandidate: () => {},
  });
  return { answer, handlerRan, geminiDelta: geminiCalls - before, label };
}

async function run() {
  const contextA = contextFor(patientA, practiceA, actorA, 4);
  const contextB = contextFor(patientB, practiceB, actorB, 4);
  const chartA = databaseChart(patientA, practiceA);

  pass(
    "database chart is reusable for its authorized context",
    reusableDatabaseChart(chartA, contextA) === chartA,
  );
  pass(
    "redis round-trip drops the database marker",
    chartWasLoadedFromDatabase(chartA) &&
      !chartWasLoadedFromDatabase(redisChart(patientA, practiceA)) &&
      reusableDatabaseChart(redisChart(patientA, practiceA), contextA) === null,
  );
  pass(
    "another patient's chart is not reused",
    !chartMatchesAuthorizedContext(chartA, contextB) &&
      reusableDatabaseChart(chartA, contextB) === null,
  );
  pass(
    "another practice is not reused",
    !chartMatchesAuthorizedContext(
      databaseChart(patientA, practiceB),
      contextA,
    ),
  );
  pass(
    "chart without a patient id is not reused",
    !chartMatchesAuthorizedContext(
      markChartLoadedFromDatabase({ patient: {}, practiceId: practiceA }),
      contextA,
    ),
  );

  const fingerprintPool = countingPool();
  const marked = databaseChart(patientA, practiceA, { allergies: ["synthetic"] });
  const firstPrint = await answerCache.chartFingerprint(fingerprintPool, contextA, marked);
  const secondPrint = await answerCache.chartFingerprint(fingerprintPool, contextA, {
    ...marked,
    createdAt: "later",
    updatedAt: "later",
  });
  pass(
    "fingerprint ignores the load marker and cache timestamps",
    firstPrint === secondPrint,
  );

  clearRegistryForTests();
  ensureRegistered();

  {
    const pool = countingPool();
    const tool = await executeTool("get_patient_clinical_summary", {}, {
      clinicalContext: contextA,
      pool,
      authorizedPatientData: chartA,
      expectedEpoch: 4,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "summary tool reuses the authorized chart",
      tool.ok === true &&
        tool.result?.summary?.demographics?.id === patientA &&
        tool.result?.summary?.demographics?.firstName === "Synthetic" &&
        fullChartLoads(pool.sqls) === 0 &&
        pool.sqls.length === 1,
      `sql=${pool.sqls.length} full=${fullChartLoads(pool.sqls)}`,
    );
  }

  {
    const pool = countingPool();
    const other = databaseChart(patientB, practiceB);
    const tool = await executeTool("get_patient_clinical_summary", {}, {
      clinicalContext: contextA,
      pool,
      authorizedPatientData: other,
      expectedEpoch: 4,
      assertContextActive: async () => ({ ok: true }),
    });
    const patientSql = pool.sqls.filter((entry) => entry.sql.includes("FROM public.patients"));
    pass(
      "summary tool ignores a chart for a different patient",
      tool.ok === true &&
        tool.result?.summary?.demographics?.id === patientA &&
        patientSql.length === 1 &&
        String(patientSql[0].params[0]) === patientA &&
        !pool.sqls.some((entry) => entry.params.includes(patientB)),
    );
  }

  {
    const pool = countingPool({ unauthorized: true });
    const tool = await executeTool("get_patient_clinical_summary", {}, {
      clinicalContext: contextA,
      pool,
      authorizedPatientData: chartA,
      expectedEpoch: 4,
      assertContextActive: async () => ({ ok: true }),
    });
    pass(
      "unauthorized patient does not use the supplied chart",
      tool.ok === false &&
        fullChartLoads(pool.sqls) === 0 &&
        !pool.sqls.some((entry) => entry.sql.includes("FROM public.patients")),
    );
  }

  {
    cachedAnswer = "cached clinical answer";
    const before = geminiCalls;
    const pool = countingPool();
    const hit = await dispatchChart("hit", {
      chart: chartA,
      context: contextA,
      prompt: "What allergies are in this patient's chart?",
      intent: "CLINICAL_QA",
      pool,
    });
    pass(
      "cache hit reuses the database chart and skips Gemini",
      hit.answer === "cached clinical answer" &&
        hit.handlerRan === false &&
        geminiCalls === before &&
        fullChartLoads(pool.sqls) === 0 &&
        pool.sqls.filter((entry) => entry.sql.includes("summary_digest")).length === 2,
      `full=${fullChartLoads(pool.sqls)} digest=${pool.sqls.filter((e) => e.sql.includes("summary_digest")).length}`,
    );
  }

  {
    cachedAnswer = "cached clinical answer";
    const pool = countingPool();
    const hit = await dispatchChart("redis-hit", {
      chart: redisChart(patientA, practiceA),
      context: contextA,
      prompt: "What allergies are in this patient's chart?",
      intent: "CLINICAL_QA",
      pool,
    });
    pass(
      "redis chart is refetched once before a fingerprint",
      hit.answer === "cached clinical answer" &&
        fullChartLoads(pool.sqls) === 1,
      `full=${fullChartLoads(pool.sqls)}`,
    );
  }

  {
    let reads = 0;
    cachedAnswer = "cached clinical answer";
    const pool = countingPool({
      digest: () => {
        reads += 1;
        return reads === 1 ? "before" : "after";
      },
    });
    const changed = await dispatchChart("digest-change", {
      chart: chartA,
      context: contextA,
      prompt: "What allergies are in this patient's chart?",
      intent: "CLINICAL_QA",
      pool,
    });
    pass(
      "summary digest change does not return the cached answer",
      changed.answer !== "cached clinical answer" && fullChartLoads(pool.sqls) === 0,
      `answer=${changed.answer === "cached clinical answer" ? "cached" : "fresh"}`,
    );
  }

  {
    cachedAnswer = "cached clinical answer";
    const pool = countingPool();
    const staleEpoch = await dispatchChart("epoch", {
      chart: chartA,
      context: contextA,
      prompt: "What allergies are in this patient's chart?",
      intent: "CLINICAL_QA",
      pool,
      epochOk: false,
    });
    pass(
      "context epoch change does not return the cached answer",
      staleEpoch.answer !== "cached clinical answer",
    );
    pass(
      "cache keys still isolate epoch, patient, and practice",
      answerCache.cacheKey(contextA, "exact:q", "fp", {}) !==
        answerCache.cacheKey({ ...contextA, epoch: contextA.epoch + 1 }, "exact:q", "fp", {}) &&
        answerCache.cacheKey(contextA, "exact:q", "fp", {}) !==
        answerCache.cacheKey(contextB, "exact:q", "fp", {}),
    );
  }

  {
    cachedAnswer = null;
    const pool = countingPool();
    const miss = await dispatchChart("miss", {
      chart: chartA,
      context: contextA,
      prompt: "What allergies are in this patient's chart?",
      intent: "CLINICAL_QA",
      pool,
    });
    pass(
      "cache miss does not load the chart a second time",
      miss.handlerRan === true && fullChartLoads(pool.sqls) === 0,
      `full=${fullChartLoads(pool.sqls)} geminiDelta=${miss.geminiDelta}`,
    );
  }

  {
    cachedAnswer = null;
    const pool = countingPool();
    await dispatchChart("follow-up", {
      chart: chartA,
      context: contextA,
      prompt: "Is that over 65?",
      intent: "CLINICAL_QA",
      history: [{ role: "user", content: "What allergies are in this patient's chart?" }],
      pool,
    });
    pass(
      "follow-up does not enter the answer cache",
      fullChartLoads(pool.sqls) === 0 &&
        !pool.sqls.some((entry) => entry.sql.includes("summary_digest")),
    );
  }

  {
    cachedAnswer = null;
    const pool = countingPool();
    await dispatchChart("encounter", {
      chart: chartA,
      context: contextA,
      prompt: "When was this patient's last encounter?",
      intent: "ENCOUNTER_LIST",
      pool,
    });
    pass(
      "encounter list does not fingerprint the chart",
      fullChartLoads(pool.sqls) === 0 &&
        !pool.sqls.some((entry) => entry.sql.includes("summary_digest")),
    );
  }

  {
    cachedAnswer = null;
    const pool = countingPool();
    await dispatchChart("diabetes", {
      chart: chartA,
      context: contextA,
      prompt: "Does this patient have diabetes?",
      intent: "CLINICAL_QA",
      pool,
    });
    await dispatchChart("headache", {
      chart: chartA,
      context: contextA,
      prompt: "Headache?",
      intent: "CLINICAL_QA",
      pool,
    });
    pass(
      "diabetes and headache questions are not cache-fingerprinted",
      !pool.sqls.some((entry) => entry.sql.includes("summary_digest")) &&
        fullChartLoads(pool.sqls) === 0,
    );
  }

  answerCache.readClinicalAnswer = originalRead;

  const failed = results.filter((item) => !item.ok);
  console.log(`\nPassed ${results.length - failed.length}/${results.length}`);
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(failed.length ? 1 : 0);
}

run().catch(async (err) => {
  console.error("TEST_HARNESS_FAILED", err && err.stack ? err.stack : err);
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
