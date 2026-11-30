/**
 * Phase 12 — Live Gemini routing/preflight critical cases (5 runs).
 *
 *   node scripts/phase12-live-clinical-eval.js
 */

// Force Phase 12 fixture/results so leftover PHASE10_* env cannot hijack the run.
process.env.PHASE10_FIXTURE = "phase12-live-routing-scenarios.json";
process.env.PHASE10_RESULTS = "phase12-live-eval-results.json";
process.env.PHASE10_RUNS = process.env.PHASE10_RUNS || "5";

require("./phase10-live-clinical-eval.js");
