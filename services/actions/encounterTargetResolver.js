// =====================================================
// Resolve which encounter a follow-up like "unseen it" targets
// =====================================================

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/;
const ENCOUNTER_ID_LINE_RE =
  /Encounter ID:\s*([0-9a-f-]{36})/gi;

function extractUuids(text) {
  const out = [];
  const re = new RegExp(UUID_RE.source, "gi");
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    out.push(m[0]);
  }
  return out;
}

function extractDates(text) {
  const out = [];
  const re = new RegExp(DATE_RE.source, "g");
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    out.push(m[1]);
  }
  return out;
}

/**
 * Find encounter IDs mentioned in recent assistant history (list output).
 * Prefers "Encounter ID:" lines; otherwise ordered UUIDs from the last list turn.
 */
function encounterIdsFromHistory(history = []) {
  const ids = [];
  const list = Array.isArray(history) ? history : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || msg.role !== "assistant") continue;
    const content = String(msg.content || "");
    if (!/Encounter/i.test(content)) continue;

    let m;
    const re = new RegExp(ENCOUNTER_ID_LINE_RE.source, "gi");
    while ((m = re.exec(content)) !== null) {
      ids.push(m[1]);
    }
    if (ids.length) break;

    // Card / compact list often prints bare UUIDs without the label
    const bare = extractUuids(content);
    if (bare.length) {
      ids.push(...bare);
      break;
    }
  }
  return ids;
}

/**
 * Map a DOS string to an encounter from a list.
 */
function matchEncounterByDate(encounters, dateStr) {
  if (!dateStr || !Array.isArray(encounters)) return null;
  const target = String(dateStr).slice(0, 10);
  return (
    encounters.find((e) => String(e.dateOfService || "").slice(0, 10) === target) ||
    null
  );
}

/**
 * @param {{ prompt: string, history?: array, clinicalContext?: object, encounters?: array }} args
 * @returns {{ encounterId: string|null, reason: string }}
 */
function resolveEncounterTarget({
  prompt,
  history = [],
  clinicalContext = null,
  encounters = [],
  collectionRef = null,
  preferNamedWorklist = true,
} = {}) {
  const text = String(prompt || "");

  const promptUuids = extractUuids(text);
  if (promptUuids.length) {
    return { encounterId: promptUuids[0], reason: "explicit_uuid" };
  }

  // Named patient from current worklist beats sticky context / date heuristics
  if (preferNamedWorklist) {
    try {
      const {
        resolveNamedWorklistTarget,
      } = require("./namedWorklistTargetResolver");
      const named = resolveNamedWorklistTarget({
        prompt: text,
        history,
        collectionRef,
        clinicalContext,
      });
      if (named.status === "worklist_unique" && named.encounterId) {
        return {
          encounterId: String(named.encounterId),
          patientId: named.patientId || null,
          reason: "named_worklist_patient",
        };
      }
      if (named.status === "worklist_ambiguous") {
        return {
          encounterId: null,
          reason: "named_worklist_ambiguous",
          matches: named.matches || [],
        };
      }
      if (named.status === "not_in_worklist") {
        // Explicit name that is not in the worklist — do not fall through to
        // sticky Matthew Clark encounter.
        return {
          encounterId: null,
          reason: "named_patient_not_in_worklist",
          extracted: named.extracted || null,
        };
      }
    } catch {
      /* keep legacy resolution */
    }
  }

  const promptDates = extractDates(text);
  if (promptDates.length && encounters.length) {
    const targetDate = String(promptDates[0]).slice(0, 10);
    const sameDay = encounters.filter(
      (e) => String(e.dateOfService || "").slice(0, 10) === targetDate,
    );
    if (sameDay.length === 1 && sameDay[0]?.encounterId) {
      return {
        encounterId: sameDay[0].encounterId,
        reason: "prompt_date",
      };
    }
    if (sameDay.length > 1) {
      const wantCompleted = /\bcompleted\b/i.test(text);
      const wantNotSeen = /\bnot\s+seen\b/i.test(text);
      const byStatus = sameDay.find((e) => {
        const vs = String(e.visitStatus || "").toLowerCase();
        if (wantCompleted) {
          return /complete|completed|seen|in progress|in-progress/i.test(vs);
        }
        if (wantNotSeen) {
          return /not\s*seen|unseen|scheduled|pending/i.test(vs);
        }
        return false;
      });
      if (byStatus?.encounterId) {
        return {
          encounterId: byStatus.encounterId,
          reason: "prompt_date_status",
        };
      }
      // Ambiguous same-day — do not guess here; later ordinal / history may resolve
    }
  }

  // Scan recent user+assistant turns for a date near "encounter"
  const recentText = (Array.isArray(history) ? history : [])
    .slice(-6)
    .map((m) => String(m.content || ""))
    .concat([text])
    .join("\n");
  const histDates = extractDates(recentText);
  if (histDates.length && encounters.length) {
    // Prefer the most recently mentioned date
    for (let i = histDates.length - 1; i >= 0; i -= 1) {
      const hit = matchEncounterByDate(encounters, histDates[i]);
      if (hit?.encounterId) {
        return { encounterId: hit.encounterId, reason: "history_date" };
      }
    }
  }

  // Sticky context only when the prompt does not name a different patient
  let namedConflicts = false;
  try {
    const {
      namedPatientConflictsWithContext,
    } = require("./namedWorklistTargetResolver");
    namedConflicts = namedPatientConflictsWithContext(text, clinicalContext);
  } catch {
    namedConflicts = false;
  }

  if (clinicalContext?.encounterId && !namedConflicts) {
    return {
      encounterId: String(clinicalContext.encounterId),
      reason: "context_encounter",
    };
  }
  if (namedConflicts) {
    return { encounterId: null, reason: "named_conflicts_sticky_context" };
  }

  const listed = encounterIdsFromHistory(history);
  if (listed.length === 1) {
    return { encounterId: listed[0], reason: "single_listed_encounter" };
  }

  // "1" / "2" / "first" after an encounter list → pick that listed id
  if (listed.length > 1) {
    const ordinal = text.match(
      /^\s*(?:#?\s*)?(\d{1,2})(?:\s|$)|^\s*(first|second|third|1st|2nd|3rd)\b/i,
    );
    if (ordinal) {
      let idx = 0;
      if (ordinal[1]) idx = Number(ordinal[1]) - 1;
      else {
        const word = String(ordinal[2] || "").toLowerCase();
        idx =
          word === "second" || word === "2nd"
            ? 1
            : word === "third" || word === "3rd"
              ? 2
              : 0;
      }
      if (listed[idx]) {
        return { encounterId: listed[idx], reason: "list_ordinal" };
      }
    }
  }

  // Date + status in prompt (e.g. pasted card: 2026-11-16 + Completed)
  if (encounters.length && promptDates.length) {
    const wantCompleted = /\bcompleted\b/i.test(text);
    const wantNotSeen = /\bnot\s+seen\b/i.test(text);
    const sameDay = encounters.filter(
      (e) =>
        String(e.dateOfService || "").slice(0, 10) ===
        String(promptDates[0]).slice(0, 10),
    );
    if (sameDay.length === 1 && sameDay[0]?.encounterId) {
      return {
        encounterId: sameDay[0].encounterId,
        reason: "prompt_date_unique",
      };
    }
    if (sameDay.length > 1) {
      const byStatus = sameDay.find((e) => {
        const vs = String(e.visitStatus || "").toLowerCase();
        if (wantCompleted) return /complete|seen|progress/i.test(vs);
        if (wantNotSeen) return /not\s*seen|unseen|scheduled/i.test(vs);
        return false;
      });
      if (byStatus?.encounterId) {
        return {
          encounterId: byStatus.encounterId,
          reason: "prompt_date_status",
        };
      }
    }
  }

  // "it" after discussing one DOS: if history mentioned one date that maps uniquely
  if (listed.length > 1 && histDates.length) {
    const hit = matchEncounterByDate(encounters, histDates[histDates.length - 1]);
    if (hit?.encounterId) {
      return { encounterId: hit.encounterId, reason: "history_date_among_list" };
    }
  }

  // Patient has exactly one encounter in scope — use it (no "which one?" ask)
  if (
    !namedConflicts &&
    encounters.length === 1 &&
    encounters[0]?.encounterId
  ) {
    return {
      encounterId: encounters[0].encounterId,
      reason: "sole_patient_encounter",
    };
  }

  // Unique UUID in recent chat (card / list) even without "Encounter ID:" label
  const historyUuids = [
    ...new Set(
      (Array.isArray(history) ? history : [])
        .slice(-8)
        .flatMap((m) => extractUuids(m?.content || "")),
    ),
  ];
  if (!namedConflicts && historyUuids.length === 1) {
    return { encounterId: historyUuids[0], reason: "single_chat_uuid" };
  }

  // Default: most recent encounter for short follow-ups / summarize latest
  // Never use when the prompt explicitly names a patient.
  if (
    !namedConflicts &&
    encounters[0]?.encounterId &&
    (/\b(it|this|that|the)\b/i.test(text) ||
      /\b(encounter|visit)\b/i.test(text) ||
      /\b(seen|unseen)\b/i.test(text) ||
      /\blatest\b/i.test(text) ||
      /\bsumm[au]?ri[sz]/i.test(text))
  ) {
    return {
      encounterId: encounters[0].encounterId,
      reason: "latest_encounter_fallback",
    };
  }

  return { encounterId: null, reason: "unresolved" };
}

function isActionConfirmation(prompt) {
  const t = String(prompt || "")
    .trim()
    .toLowerCase()
    .replace(/[!.]+$/g, "");
  return [
    "confirm",
    "yes",
    "yes confirm",
    "confirm it",
    "do it",
    "go ahead",
    "approve",
    "proceed",
    "yes please",
    "ok confirm",
  ].includes(t);
}

function isActionCancellation(prompt) {
  const t = String(prompt || "")
    .trim()
    .toLowerCase()
    .replace(/[!.]+$/g, "");
  return ["cancel", "no", "abort", "nevermind", "never mind", "stop"].includes(
    t,
  );
}

function detectSeenUnseenIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Status questions are reads — not write actions
  if (
    /^(is|was|has|have|are|were)\b/.test(lower) ||
    /\bseen\s+status\b/.test(lower) ||
    /\bhave you seen\b/.test(lower) ||
    /\b(is|was)\s+.{0,40}\b(seen|unseen|not seen)\b/.test(lower)
  ) {
    return null;
  }

  // Practice worklist / list reads ("show my unseen encounters") are not writes
  if (
    /\b(show|list|find|get|display|retrieve|how many|count|which)\b/.test(
      lower,
    ) ||
    /\bmy\s+unseen\b/.test(lower) ||
    /\bunseen\s+encounters?\b/.test(lower) ||
    /\bseen\s+encounters?\b/.test(lower)
  ) {
    return null;
  }

  // Unseen / not-seen writes
  if (
    /\bunseen\b/.test(lower) ||
    /\b(mark|make|set)\b[\s\w']{0,24}\bnot\s+seen\b/.test(lower) ||
    /\bnot\s+seen\s+(it|this|that)(\s+one)?\b/.test(lower)
  ) {
    return { seen: false, action: "unseen" };
  }

  // Seen writes — natural clinician wording from current chat
  // "seen it", "seen this", "seen the encounter", "mark encounter seen", …
  if (
    /\b(mark|make|set)\b[\s\w']{0,24}\b(as\s+)?seen\b/.test(lower) ||
    /\bcan you\s+(mark\s+)?seen\b/.test(lower) ||
    /\bseen\s+(it|this|that)(\s+one)?\b/.test(lower) ||
    /\bseen\s+(the\s+|this\s+|that\s+)?(encounter|visit|patient)\b/.test(
      lower,
    ) ||
    /^(please\s+)?seen(\s+please)?[.!?]*$/.test(lower) ||
    // Any remaining "…seen…" write that is not unseen / not-seen
    (/\bseen\b/.test(lower) &&
      !/\bunseen\b/.test(lower) &&
      !/\bnot\s+seen\b/.test(lower))
  ) {
    return { seen: true, action: "seen" };
  }

  return null;
}

module.exports = {
  resolveEncounterTarget,
  encounterIdsFromHistory,
  matchEncounterByDate,
  isActionConfirmation,
  isActionCancellation,
  detectSeenUnseenIntent,
  extractUuids,
  extractDates,
};

// Prefer resolveSeenUnseenIntent (rules + Gemini) from visitStatusIntent.js
// for free-worded clinician phrases.
