// =====================================================
// DETERMINISTIC CLINICAL EVIDENCE PREFLIGHT (Phase 11)
// =====================================================
// For conflict-sensitive diagnosis/history questions, the orchestrator
// retrieves structured diagnoses AND keyword note evidence before Gemini
// synthesizes. Does not invent diagnoses or resolve conflicts.

const { executeTool } = require("./toolRegistry");
const {
  CLINICAL_FOCUSES,
  understandClinicalQuestion,
} = require("./clinicalQuestionUnderstanding");
const {
  MENTION_CONTEXT,
  classifyClinicalMentionContext,
} = require("./clinicalMentionContext");
const { CLINICAL_SEARCH_LEXICON } = require("./bm25/clinicalSearchText");

const CONFLICT_SENSITIVE_FOCUSES = new Set([
  CLINICAL_FOCUSES.MEDICAL_HISTORY,
  CLINICAL_FOCUSES.ASSESSMENT_PLAN,
  CLINICAL_FOCUSES.CONSULTATION_NOTES,
]);

const AFFIRMING = new Set([
  MENTION_CONTEXT.CONFIRMED,
  MENTION_CONTEXT.SUSPECTED_OR_UNCERTAIN,
]);

const CONTRADICTING = new Set([
  MENTION_CONTEXT.EXPLICITLY_DENIED,
  MENTION_CONTEXT.RULED_OUT,
  MENTION_CONTEXT.FAMILY_HISTORY_ONLY,
  MENTION_CONTEXT.HISTORICAL,
  MENTION_CONTEXT.INCIDENTAL_MENTION,
  MENTION_CONTEXT.SCREENING_OR_MONITORING,
]);

/**
 * Diagnosis/history presence questions where structured extractors alone
 * can miss ROS denials, family history, and historical mentions.
 */
function isConflictSensitiveClinicalQuestion(query, understanding = null) {
  const u =
    understanding ||
    understandClinicalQuestion(query, { hasSelectedPatient: true });
  if (!CONFLICT_SENSITIVE_FOCUSES.has(u.primaryFocus)) return false;
  if (u.isGeneralKnowledge) return false;

  const q = String(query || "").toLowerCase();
  // Medication/allergy list questions are out of scope for this preflight.
  if (
    /\b(what medications|medication list|drug list|allerg(?:y|ies) list)\b/.test(q) &&
    !/\bdiagnos|diabetes|hypertension|condition|disease\b/.test(q)
  ) {
    return false;
  }

  return (
    /\b(have|has|diagnos|history of|medical history|condition|diabetes|prediabetes|hypertension|asthma|headache|migraine)\b/.test(
      q,
    ) || u.primaryFocus === CLINICAL_FOCUSES.MEDICAL_HISTORY
  );
}

const GENERIC_LEXICON_SKIP = new Set([
  "history",
  "medication",
  "medications",
  "vitamin",
  "vitamins",
  "allergies",
  "allergy",
  "allergic",
  "insulin",
  "metformin",
]);

const CONDITION_FALLBACK_RE =
  /\b(diabetes|prediabetes|hypertension|asthma|headache|migraine|pneumonia|fracture|anxiety|depression|cancer)\b/gi;

const FOLLOWUP_STATUS_RE =
  /\b(has it|is it|was it|still active|ruled out|previous diagnosis|the other condition|what about (?:it|that)|and (?:the )?other)\b/i;

/**
 * Extract all lexicon condition roots from a query (Phase 12 multi-condition).
 * Includes simple plural bridges (headaches → headache). Does not invent terms.
 */
function extractConditionQueryTerms(query) {
  const q = String(query || "").toLowerCase();
  const lexicon = [...CLINICAL_SEARCH_LEXICON].sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
  const found = [];
  const seen = new Set();
  const push = (term) => {
    const value = String(term || "").toLowerCase();
    if (!value || GENERIC_LEXICON_SKIP.has(value) || seen.has(value)) return;
    seen.add(value);
    found.push(value);
  };

  for (const term of lexicon) {
    if (GENERIC_LEXICON_SKIP.has(term)) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(q)) {
      push(term);
      continue;
    }
    // Search-token plural bridge only for lexicon roots (headaches → headache).
    if (new RegExp(`\\b${escaped}s\\b`, "i").test(q) || new RegExp(`\\b${escaped}es\\b`, "i").test(q)) {
      push(term);
    }
  }

  let match;
  CONDITION_FALLBACK_RE.lastIndex = 0;
  while ((match = CONDITION_FALLBACK_RE.exec(q)) !== null) {
    push(match[1]);
  }
  return found;
}

function extractConditionQueryTerm(query) {
  const terms = extractConditionQueryTerms(query);
  return terms[0] || "";
}

/**
 * Resolve a follow-up that omits the condition by reading recent chat turns.
 * Returns [] when ambiguous (do not invent a condition).
 */
function resolveConditionTermsFromHistory(query, history = []) {
  const direct = extractConditionQueryTerms(query);
  if (direct.length) return { terms: direct, fromHistory: false, ambiguous: false };

  const q = String(query || "").trim();
  if (!q || !FOLLOWUP_STATUS_RE.test(q) && !/^(what about|and)\b/i.test(q)) {
    return { terms: [], fromHistory: false, ambiguous: false };
  }

  const prior = [];
  const seen = new Set();
  for (const turn of [...(history || [])].reverse()) {
    const text = String(turn?.content || turn?.parts?.[0]?.text || "");
    for (const term of extractConditionQueryTerms(text)) {
      if (seen.has(term)) continue;
      seen.add(term);
      prior.push(term);
    }
    if (prior.length) break;
  }

  if (prior.length === 1) {
    return { terms: prior, fromHistory: true, ambiguous: false };
  }
  if (prior.length > 1) {
    // "the other condition" / pronoun with multiple priors → clarification.
    return { terms: [], fromHistory: false, ambiguous: true };
  }
  return { terms: [], fromHistory: false, ambiguous: true };
}

function compactKeywordHit(row) {
  if (!row || typeof row !== "object") return null;
  return {
    noteId: row.noteId || null,
    evidenceId: row.evidenceId || null,
    encounterId: row.encounterId || null,
    dateOfService: row.dateOfService || null,
    noteStatus: row.noteStatus || null,
    sourceType: row.sourceType || null,
    contentHash: row.contentHash || null,
    passageText: row.passageText || row.passage || null,
    mentionContext: row.mentionContext || null,
    mentionContextTerm: row.mentionContextTerm || null,
    score: row.score != null ? row.score : null,
    sourceTool: "search_clinical_notes_keyword",
  };
}

function compactDiagnosisItem(row) {
  if (!row || typeof row !== "object") return null;
  const text = String(row.text || "").trim();
  const mentionContext = text
    ? classifyClinicalMentionContext(text, extractConditionQueryTerm(text) || text)
    : null;
  return {
    noteId: row.noteId || null,
    evidenceId: row.evidenceId || null,
    encounterId: row.encounterId || null,
    dateOfService: row.dateOfService || null,
    noteStatus: row.noteStatus || null,
    sourceType: row.sourceType || null,
    text,
    mentionContext,
    sourceTool: "get_documented_diagnoses",
  };
}

function detectConflictSignals({ diagnosisItems, keywordHits, term }) {
  const signals = [];
  const labels = new Set();
  for (const item of diagnosisItems) {
    if (item.mentionContext) labels.add(item.mentionContext);
  }
  for (const hit of keywordHits) {
    if (hit.mentionContext) labels.add(hit.mentionContext);
  }

  const hasAffirming = [...labels].some((label) => AFFIRMING.has(label));
  const hasContradicting = [...labels].some((label) => CONTRADICTING.has(label));
  if (hasAffirming && hasContradicting) {
    signals.push({
      type: "affirming_vs_nonaffirming",
      term: term || null,
      labels: [...labels],
      guidance:
        "Structured and/or keyword evidence includes both affirming and non-affirming " +
        "mentionContext labels. Report the conflict with citations; do not collapse to a " +
        "single present-tense diagnosis.",
    });
  }

  const byDate = new Map();
  for (const item of [...diagnosisItems, ...keywordHits]) {
    const key = String(item.dateOfService || "");
    if (!key) continue;
    if (!byDate.has(key)) byDate.set(key, new Set());
    if (item.mentionContext) byDate.get(key).add(item.mentionContext);
  }
  if (byDate.size >= 2) {
    const dated = [...byDate.entries()].map(([date, set]) => ({
      date,
      labels: [...set],
    }));
    const mixedAcrossDates = dated.some((row) =>
      [...row.labels].some((label) => AFFIRMING.has(label)),
    ) && dated.some((row) =>
      [...row.labels].some((label) => CONTRADICTING.has(label)),
    );
    if (mixedAcrossDates) {
      signals.push({
        type: "multi_date_disagreement",
        term: term || null,
        dates: dated,
        guidance:
          "Notes on different dates disagree about this condition. Cite each note and " +
          "do not invent a clinical resolution.",
      });
    }
  }

  return signals;
}

function dedupeKeywordHits(hits) {
  const out = [];
  const seen = new Set();
  for (const hit of hits) {
    if (!hit) continue;
    const key = `${hit.noteId || ""}:${hit.contentHash || hit.passageText || ""}:${hit.mentionContext || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}

/**
 * Orchestrator-controlled dual retrieval for conflict-sensitive questions.
 * Reuses registry tools (authorization, practice/patient scoping unchanged).
 * Phase 12: searches each extracted condition independently; skips invented terms.
 */
async function runClinicalEvidencePreflight({
  query,
  clinicalContext,
  pool,
  authorizedPatientData = null,
  expectedEpoch = null,
  assertContextActive = null,
  understanding = null,
  history = [],
} = {}) {
  const u =
    understanding ||
    understandClinicalQuestion(query, { hasSelectedPatient: true });
  const enabled = isConflictSensitiveClinicalQuestion(query, u);
  if (!enabled) {
    return {
      enabled: false,
      term: null,
      terms: [],
      needsClarification: false,
      tools: [],
      diagnosisItems: [],
      keywordHits: [],
      conflictSignals: [],
      toolResults: [],
    };
  }

  const resolved = resolveConditionTermsFromHistory(query, history);
  const terms = resolved.terms;
  const vagueReference = /\b(that condition|this condition|the condition|the other condition)\b/i.test(
    String(query || ""),
  );
  const needsClarification = Boolean(
    (!terms.length && (resolved.ambiguous || vagueReference)),
  );

  // Ambiguous follow-up / vague reference: do not invent a retrieval term.
  if (needsClarification) {
    return {
      enabled: false,
      term: null,
      terms: [],
      needsClarification: true,
      clarificationReason:
        "Condition reference is ambiguous; ask which condition before clinical retrieval.",
      tools: [],
      diagnosisItems: [],
      keywordHits: [],
      conflictSignals: [],
      toolResults: [],
    };
  }

  // Conflict-sensitive but no recoverable lexicon term: still run diagnoses
  // extractor, skip keyword invention from the raw question string.
  const runtime = {
    clinicalContext,
    pool,
    authorizedPatientData,
    expectedEpoch,
    assertContextActive,
  };

  const diagnosesExec = await executeTool("get_documented_diagnoses", {}, runtime);
  const diagnosisItems = diagnosesExec.ok
    ? (diagnosesExec.result?.items || [])
        .map(compactDiagnosisItem)
        .filter(Boolean)
    : [];

  const toolResults = [
    {
      name: "get_documented_diagnoses",
      args: {},
      exec: diagnosesExec,
    },
  ];

  const keywordHits = [];
  const conflictSignals = [];
  const searchedTerms = terms.length ? terms : [];

  if (searchedTerms.length) {
    const keywordExecs = await Promise.all(
      searchedTerms.map((term) =>
        executeTool(
          "search_clinical_notes_keyword",
          { query: term, topK: 8 },
          runtime,
        ).then((exec) => ({ term, exec })),
      ),
    );

    for (const { term, exec } of keywordExecs) {
      toolResults.push({
        name: "search_clinical_notes_keyword",
        args: { query: term, topK: 8 },
        exec,
        conditionTerm: term,
      });
      const hits = exec.ok
        ? (exec.result?.results || [])
            .map((row) => {
              const compact = compactKeywordHit(row);
              return compact ? { ...compact, searchedTerm: term } : null;
            })
            .filter(Boolean)
        : [];
      keywordHits.push(...hits);
      conflictSignals.push(
        ...detectConflictSignals({
          diagnosisItems,
          keywordHits: hits,
          term,
        }),
      );
    }
  }

  return {
    enabled: true,
    term: searchedTerms[0] || null,
    terms: searchedTerms,
    termsFromHistory: Boolean(resolved.fromHistory),
    needsClarification: false,
    tools: [
      "get_documented_diagnoses",
      ...(searchedTerms.length ? ["search_clinical_notes_keyword"] : []),
    ],
    diagnosisItems,
    keywordHits: dedupeKeywordHits(keywordHits),
    conflictSignals,
    toolResults,
  };
}

/**
 * Seed the tool-loop conversation with orchestrator-executed tool results so
 * Gemini synthesizes rather than discovering both sources itself.
 */
function seedConversationWithPreflight(conversation, preflight) {
  if (!preflight?.enabled || !Array.isArray(preflight.toolResults) || !preflight.toolResults.length) {
    return conversation;
  }

  const seeded = Array.isArray(conversation) ? [...conversation] : [];
  const modelParts = [];
  const responseParts = [];

  let keywordOrdinal = 0;
  for (const item of preflight.toolResults) {
    const callId =
      item.name === "search_clinical_notes_keyword"
        ? `preflight_${item.name}_${item.conditionTerm || keywordOrdinal++}`
        : `preflight_${item.name}`;
    modelParts.push({
      functionCall: {
        name: item.name,
        args: item.args && typeof item.args === "object" ? item.args : {},
        id: callId,
      },
    });
    const exec = item.exec || {};
    responseParts.push({
      functionResponse: {
        name: item.name,
        id: callId,
        response: exec.ok
          ? {
              output: {
                ...(exec.result && typeof exec.result === "object" ? exec.result : {}),
                preflight: true,
                conditionTerm: item.conditionTerm || preflight.term || null,
                evidenceInterpretation:
                  (exec.result && exec.result.evidenceInterpretation) ||
                  "Orchestrator preflight evidence. mentionContext labels are interpretation hints, not structured diagnoses. " +
                    "A keyword hit is a mention, not proof of a current diagnosis. " +
                    "When multiple conditionTerm searches are present, keep evidence separated by condition.",
              },
            }
          : { error: exec.error || "Preflight tool execution failed" },
      },
    });
  }

  seeded.push({ role: "model", parts: modelParts });
  seeded.push({ role: "user", parts: responseParts });
  return seeded;
}

function preflightGuidanceBlock(preflight) {
  if (preflight?.needsClarification) {
    return `
ORCHESTRATOR PREFLIGHT:
- Condition follow-up is ambiguous. Ask which condition before retrieving or asserting clinical facts.
- Do not invent a condition term or diagnose from incomplete conversational context.
`;
  }
  if (!preflight?.enabled) return "";
  const terms = Array.isArray(preflight.terms) && preflight.terms.length
    ? preflight.terms.join(", ")
    : (preflight.term || "(none recoverable)");
  const lines = [
    "ORCHESTRATOR PREFLIGHT (already executed; do not ignore these tool results):",
    `- Condition term(s) searched: ${terms}`,
    `- Documented diagnosis items: ${preflight.diagnosisItems.length}`,
    `- Keyword note hits: ${preflight.keywordHits.length}`,
  ];
  if (preflight.termsFromHistory) {
    lines.push("- Condition term was resolved from recent chat history (single prior condition).");
  }
  if (!preflight.terms?.length) {
    lines.push(
      "- No lexicon condition term was recoverable; keyword search was skipped to avoid invented terms.",
    );
  }
  if (preflight.conflictSignals.length) {
    lines.push(
      "- Conflict signals detected (report with citations; do not invent a resolution):",
    );
    for (const signal of preflight.conflictSignals) {
      lines.push(`  - ${signal.type}${signal.term ? ` (${signal.term})` : ""}: ${signal.guidance}`);
    }
  } else {
    lines.push(
      "- No automated conflict signal. Still read mentionContext and passage text before affirming a present diagnosis.",
    );
  }
  lines.push(
    "- Prefer synthesizing the preflight tool evidence with citations. Call additional tools only if still insufficient.",
    "- Keep multi-condition evidence separated; do not merge unrelated conditions into one diagnosis.",
  );
  return `\n${lines.join("\n")}\n`;
}

module.exports = {
  isConflictSensitiveClinicalQuestion,
  extractConditionQueryTerm,
  extractConditionQueryTerms,
  resolveConditionTermsFromHistory,
  runClinicalEvidencePreflight,
  seedConversationWithPreflight,
  preflightGuidanceBlock,
  detectConflictSignals,
};
