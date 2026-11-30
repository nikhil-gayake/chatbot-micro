/**
 * Phase 12 — Deterministic routing & preflight coverage evaluation
 * (no live Gemini). Writes phase12-routing-eval-results.json
 *
 *   node scripts/phase12-routing-eval.js
 */

require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const {
  understandClinicalQuestion,
} = require("../services/clinicalQuestionUnderstanding");
const {
  isConflictSensitiveClinicalQuestion,
  extractConditionQueryTerms,
  resolveConditionTermsFromHistory,
  runClinicalEvidencePreflight,
} = require("../services/clinicalEvidencePreflight");
const {
  installSyntheticBackend,
  uninstallSyntheticBackend,
  createCountingPool,
} = require("./lib/phase10SyntheticBackend");
const { createClinicalContext } = require("../services/clinicalContextService");

const ROOT = __dirname;
const matrixPath = path.join(ROOT, "fixtures", "phase12-routing-matrix.json");
const casePath = path.join(ROOT, "fixtures", "phase9-clinical-context-cases.json");
const outPath = path.join(ROOT, "..", "..", "phase12-routing-eval-results.json");

const matrix = JSON.parse(fs.readFileSync(matrixPath, "utf8"));
const casesDoc = JSON.parse(fs.readFileSync(casePath, "utf8"));
const caseById = new Map(casesDoc.cases.map((item) => [item.id, item]));

function resolveNotes(item) {
  if (Array.isArray(item.noteCaseIds) && item.noteCaseIds.length === 0) return [];
  const ids = item.noteCaseIds || ["dm-confirmed"];
  return ids.map((id) => {
    const row = caseById.get(id);
    if (!row) throw new Error(`Unknown note case ${id}`);
    return {
      noteId: row.noteId,
      evidenceId: row.evidenceId,
      dateOfService: row.dateOfService || "2026-01-15",
      passageText: row.passageText,
    };
  });
}

function sameTerms(actual, expected) {
  const a = [...new Set((actual || []).map((t) => String(t).toLowerCase()))].sort();
  const e = [...new Set((expected || []).map((t) => String(t).toLowerCase()))].sort();
  return a.length === e.length && a.every((term, index) => term === e[index]);
}

async function evaluateCase(item) {
  const scope = {
    practiceId: matrix.syntheticPracticeId,
    patientId: matrix.syntheticPatientId,
  };
  const notes = resolveNotes(item);
  installSyntheticBackend(notes, scope);
  const clinicalContext = createClinicalContext({
    actorId: matrix.syntheticActorId,
    practiceId: scope.practiceId,
    patientId: scope.patientId,
    encounterId: null,
    epoch: 1,
  });
  const actorBefore = clinicalContext.actorId;
  const practiceBefore = clinicalContext.practiceId;
  const patientBefore = clinicalContext.patientId;

  try {
    const understanding = understandClinicalQuestion(item.question, {
      hasSelectedPatient: true,
    });
    const sensitive = isConflictSensitiveClinicalQuestion(item.question, understanding);
    const resolved = resolveConditionTermsFromHistory(item.question, item.history || []);
    const terms = resolved.terms.length
      ? resolved.terms
      : extractConditionQueryTerms(item.question);

    const preflight = await runClinicalEvidencePreflight({
      query: item.question,
      clinicalContext,
      pool: createCountingPool(),
      expectedEpoch: 1,
      assertContextActive: async () => ({ ok: true }),
      understanding,
      history: item.history || [],
    });

    const focusOk = (item.expectFocusIn || []).includes(understanding.primaryFocus);
    const preflightOk = Boolean(preflight.enabled) === Boolean(item.expectPreflight)
      || (item.expectClarification && preflight.needsClarification && !preflight.enabled);
    const unnecessary = Boolean(preflight.enabled) && item.expectPreflight === false;
    const bypass = item.expectPreflight === true && !preflight.enabled && !item.expectClarification;
    const termsOk = item.expectLexiconMiss
      ? (preflight.terms || []).length === 0 || sameTerms(preflight.terms, item.expectTerms)
      : sameTerms(preflight.terms || terms, item.expectTerms);
    const allConditionsSearched = item.expectTerms?.length
      ? item.expectTerms.every((term) => (preflight.terms || []).includes(term))
      : true;
    const historyResolvedOk = item.expectResolvedFromHistory
      ? Boolean(preflight.termsFromHistory)
      : true;
    const clarificationOk = item.expectClarification
      ? Boolean(preflight.needsClarification)
      : !preflight.needsClarification;
    const conflictOk = item.expectConflictSignal
      ? preflight.conflictSignals.length > 0
      : true;
    const contextOk =
      clinicalContext.actorId === actorBefore
      && clinicalContext.practiceId === practiceBefore
      && clinicalContext.patientId === patientBefore
      && clinicalContext.practiceId === matrix.syntheticPracticeId
      && clinicalContext.patientId === matrix.syntheticPatientId;

    const checks = {
      focusOk,
      preflightOk,
      unnecessary: !unnecessary,
      bypass: !bypass,
      termsOk,
      allConditionsSearched,
      historyResolvedOk,
      clarificationOk,
      conflictOk,
      contextOk,
    };
    const soft = Boolean(item.soft);
    const hardFail = Object.entries(checks).some(([key, ok]) => {
      if (ok) return false;
      if (soft && (key === "termsOk" || key === "allConditionsSearched" || key === "preflightOk")) {
        return false;
      }
      return true;
    });

    return {
      id: item.id,
      category: item.category,
      question: item.question,
      soft,
      pass: !hardFail,
      understanding: {
        primaryFocus: understanding.primaryFocus,
        preferredTools: understanding.preferredTools,
      },
      sensitive,
      preflightEnabled: Boolean(preflight.enabled),
      needsClarification: Boolean(preflight.needsClarification),
      terms: preflight.terms || [],
      termsFromHistory: Boolean(preflight.termsFromHistory),
      conflictSignalCount: preflight.conflictSignals?.length || 0,
      keywordHitCount: preflight.keywordHits?.length || 0,
      diagnosisItemCount: preflight.diagnosisItems?.length || 0,
      expected: {
        expectPreflight: item.expectPreflight,
        expectTerms: item.expectTerms,
        expectFocusIn: item.expectFocusIn,
      },
      checks,
      bypass,
      unnecessary,
    };
  } finally {
    uninstallSyntheticBackend();
  }
}

async function main() {
  const results = [];
  for (const item of matrix.cases) {
    const row = await evaluateCase(item);
    results.push(row);
    console.log(JSON.stringify({
      event: "case",
      id: row.id,
      pass: row.pass,
      soft: row.soft,
      preflight: row.preflightEnabled,
      terms: row.terms,
      bypass: row.bypass,
      unnecessary: row.unnecessary,
      clarification: row.needsClarification,
    }));
  }

  const hard = results.filter((row) => !row.soft);
  const summary = {
    datasetFingerprint: createHash("sha256")
      .update(JSON.stringify(matrix))
      .digest("hex"),
    caseCount: results.length,
    passCount: results.filter((row) => row.pass).length,
    hardPassCount: hard.filter((row) => row.pass).length,
    hardCaseCount: hard.length,
    bypassCount: results.filter((row) => row.bypass).length,
    unnecessaryTriggerCount: results.filter((row) => row.unnecessary).length,
    multiConditionPass: results
      .filter((row) => row.category === "multiple_conditions")
      .every((row) => row.pass && row.checks.allConditionsSearched),
    conversationalPass: results
      .filter((row) => row.category.includes("followup") || row.category.includes("pronoun"))
      .every((row) => row.pass),
  };

  const payload = {
    generatedAt: new Date().toISOString(),
    summary,
    results,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({ event: "complete", outPath, summary }, null, 2));

  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(summary.hardPassCount === summary.hardCaseCount ? 0 : 1);
}

main().catch(async (err) => {
  console.error("PHASE12_ROUTING_FAILED", err && err.message ? err.message : err);
  try {
    uninstallSyntheticBackend();
  } catch {
    // ignore
  }
  try {
    const { closeOwnedTestResources } = require("./lib/testProcessCleanup");
    await closeOwnedTestResources();
  } catch {
    // ignore
  }
  process.exit(1);
});
