/**
 * Phase 11 — Deterministic evidence preflight live evaluation
 *
 * Reuses the Phase 10 harness with conflict-focused scenarios and 5 runs.
 *
 *   node scripts/phase11-live-clinical-eval.js
 *   PHASE10_SCENARIO=p11-ros-denial-assessment-diagnosis PHASE10_RUNS=1 node scripts/phase11-live-clinical-eval.js
 */

// Force Phase 11 fixture/results so leftover PHASE10_* env cannot hijack the run.
process.env.PHASE10_FIXTURE = "phase11-conflict-scenarios.json";
process.env.PHASE10_RESULTS = "phase11-live-eval-results.json";
process.env.PHASE10_RUNS = process.env.PHASE10_RUNS || "5";

require("./phase10-live-clinical-eval.js");
