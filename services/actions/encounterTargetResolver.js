// =====================================================
// Resolve which encounter a follow-up like "unseen it" targets
// =====================================================

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/;
const ENCOUNTER_ID_LINE_RE =
  /Encounter ID:\s*([0-9a-f-]{36})/gi;

function ymdFromParts(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (
    !Number.isFinite(y) ||
    !Number.isFinite(m) ||
    !Number.isFinite(d) ||
    y < 2000 ||
    y > 2100 ||
    m < 1 ||
    m > 12 ||
    d < 1 ||
    d > 31
  ) {
    return null;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function extractUuids(text) {
  const out = [];
  const re = new RegExp(UUID_RE.source, "gi");
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    out.push(m[0]);
  }
  return out;
}

/**
 * Extract calendar DOS values as YYYY-MM-DD.
 * Supports ISO (2026-12-03), slash ISO (2026/12/03), and unambiguous
 * MDY/DMY numerics. Ambiguous day/month pairs are skipped (caller asks).
 */
function extractDates(text) {
  const raw = String(text || "");
  const out = [];
  const push = (ymd) => {
    if (ymd && !out.includes(ymd)) out.push(ymd);
  };

  const iso = raw.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g);
  for (const m of iso) {
    push(ymdFromParts(m[1], m[2], m[3]));
  }

  // 2026/12/03 or 2026.12.03
  const isoSlash = raw.matchAll(/\b(20\d{2})[\/.](\d{1,2})[\/.](\d{1,2})\b/g);
  for (const m of isoSlash) {
    push(ymdFromParts(m[1], m[2], m[3]));
  }

  // 12/03/2026 or 03-12-2026 — only when day/month is unambiguous
  const slash = raw.matchAll(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](20\d{2})\b/g);
  for (const m of slash) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = Number(m[3]);
    const asDmy = ymdFromParts(y, b, a);
    const asMdy = ymdFromParts(y, a, b);
    if (a > 12 && b <= 12 && asDmy) push(asDmy);
    else if (b > 12 && a <= 12 && asMdy) push(asMdy);
    else if (asDmy && asMdy && asDmy === asMdy) push(asMdy);
    // ambiguous MDY vs DMY → skip; do not invent a DOS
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

function encountersOnDate(encounters, dateStr) {
  if (!dateStr || !Array.isArray(encounters)) return [];
  const target = String(dateStr).slice(0, 10);
  return encounters.filter(
    (e) => String(e.dateOfService || e.date_of_service || "").slice(0, 10) === target,
  );
}

/**
 * Explicit practice-wide "all patients / list of patients for DOS" asks.
 * These must remain PRACTICE_WORKFLOW — never patient encounter bind.
 */
function isExplicitPracticeWideDosListPrompt(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return false;
  return (
    /\b(all\s+patients?|list\s+of\s+patients?|patients?\s+(?:for|on|scheduled)|practice\s+worklist|everyone\s+(?:for|on))\b/.test(
      lower,
    ) &&
    (extractDates(prompt).length > 0 ||
      /\b(today|yesterday|tomorrow|dos|date\s+of\s+service)\b/.test(lower))
  );
}

/**
 * "Select this DOS 2026-12-01" / "use DOS …" — bind an encounter for the
 * already-selected patient. Must never become a practice-wide worklist.
 *
 * @returns {{ dos: string, matched: true } | null}
 */
function detectSelectEncounterByDosIntent(prompt) {
  const hit = detectSelectEncounterIntent(prompt);
  if (!hit?.matched || !hit.dos) return null;
  return { dos: hit.dos, matched: true };
}

/**
 * Conversational encounter-context selection (not a clinical chart write).
 * Covers: "select this encounter", "select this one", "use this encounter",
 * "select this DOS 2026-12-01", "open this encounter in Tia", etc.
 *
 * @returns {{
 *   matched: true,
 *   mode: 'referent'|'dos'|'named',
 *   dos?: string|null,
 * } | null}
 */
function detectSelectEncounterIntent(prompt) {
  const text = String(prompt || "").trim();
  if (!text || text.length > 280) return null;
  if (isExplicitPracticeWideDosListPrompt(text)) return null;

  // Chart writes / note generation / extract — not context selection
  if (
    /\b(generate|create|prepare|convert|genreate|extract|summarize|sign|mark|prescribe|order|delete|finalize|unsign)\b/i.test(
      text,
    )
  ) {
    return null;
  }
  // Listing asks stay on encounter list / worklist
  if (
    /\b(show|list|display|how many|count|retrieve|find all)\b/i.test(text) &&
    /\b(encounters?|patients?|worklist)\b/i.test(text)
  ) {
    return null;
  }

  const lower = text.toLowerCase();
  const selectVerb =
    /\b(select|use|pick|choose|set|bind|open|take|keep)\b/.test(lower) ||
    /\b(go\s+to|switch\s+to|work\s+with)\b/.test(lower);

  if (!selectVerb) return null;

  let dates = extractDates(text);
  let dateError = null;
  let parsedDos = null;
  try {
    const {
      parseWorklistDateExpression,
    } = require("../practiceWorklistService");
    parsedDos = parseWorklistDateExpression(text);
    if (!dates.length && parsedDos?.status === "resolved" && parsedDos.dos) {
      dates = [parsedDos.dos];
    }
    if (
      parsedDos?.status === "ambiguous" ||
      parsedDos?.status === "invalid"
    ) {
      dateError = parsedDos.message || "Please clarify the date.";
    }
  } catch {
    /* keep extractDates only */
  }

  // "select this encounter" / "select this one" / "use this visit" /
  // "select the previously found encounter"
  if (
    /\b(this|that|the)\s+(encounter|one|visit)\b/.test(lower) ||
    /\b(previously\s+(found|identified|resolved|shown)|prior)\s+encounter\b/.test(
      lower,
    ) ||
    /\bencounter\s+in\s+tia\b/.test(lower) ||
    /\bwork\s+with\s+this\b/.test(lower) ||
    /\bopen\s+this\s+encounter\b/.test(lower)
  ) {
    return {
      matched: true,
      mode: dates.length ? "dos" : "referent",
      dos: dates[0] || null,
      dateError: null,
    };
  }

  const dosCue =
    /\b(this|that|the)\s+(dos|date\s+of\s+service|date)\b/.test(lower) ||
    /^\s*(dos|date\s+of\s+service)\b/.test(lower) ||
    /\bfor\s+(this\s+)?(dos|date\s+of\s+service)\b/.test(lower) ||
    /\bencounter\s+for\s+(this\s+)?(dos|date)\b/.test(lower) ||
    // "select DOS 2026-12-01" / "select DOS 30-12-2026" (no "this" required)
    /\b(select|use|pick|choose|set|bind|open)\b[\s\w-]{0,20}\b(dos|date\s+of\s+service)\b/.test(
      lower,
    );

  // "select this DOS …" / "select DOS …"
  if (dosCue) {
    if (dates.length) {
      return { matched: true, mode: "dos", dos: dates[0], dateError: null };
    }
    return {
      matched: true,
      mode: "dos",
      dos: null,
      dateError:
        dateError ||
        "Please provide a date of service as YYYY-MM-DD (for example 2026-12-01).",
    };
  }

  // "Use Madison Hill's encounter from December 1" — named + date
  if (dates.length && /\bencounter\b/.test(lower)) {
    return { matched: true, mode: "named", dos: dates[0], dateError: null };
  }

  return null;
}

/**
 * Resolve "this encounter" from trusted session evidence only:
 * lastResolvedEncounter, worklist collection items, or unique history card.
 * Never invents IDs and never picks the first of many.
 */
function resolveReferencedEncounterCandidate({
  history = [],
  collectionRef = null,
  lastResolvedEncounter = null,
  activePatientId = null,
} = {}) {
  if (
    lastResolvedEncounter?.encounterId &&
    (!activePatientId ||
      !lastResolvedEncounter.patientId ||
      String(lastResolvedEncounter.patientId) === String(activePatientId))
  ) {
    return {
      status: "unique",
      encounterId: String(lastResolvedEncounter.encounterId),
      patientId: lastResolvedEncounter.patientId
        ? String(lastResolvedEncounter.patientId)
        : activePatientId
          ? String(activePatientId)
          : null,
      source: "last_resolved",
      match: lastResolvedEncounter,
    };
  }

  // Prefer the most recent assistant encounter card when it names exactly one ID.
  // Stale multi-item worklist collections must not block "select this encounter"
  // after a later unique patient+DOS resolution.
  const listed = encounterIdsFromHistory(history);
  if (listed.length === 1) {
    return {
      status: "unique",
      encounterId: String(listed[0]),
      patientId: activePatientId ? String(activePatientId) : null,
      source: "history_unique_uuid",
      match: { encounterId: listed[0] },
    };
  }

  let items = [];
  try {
    const {
      compactWorklistItems,
      parseWorklistItemsFromHistory,
    } = require("./namedWorklistTargetResolver");
    items = [
      ...compactWorklistItems(collectionRef?.items || []),
      ...parseWorklistItemsFromHistory(history),
    ];
  } catch {
    items = [];
  }

  // Dedupe by encounterId
  const byId = new Map();
  for (const item of items) {
    if (item?.encounterId && !byId.has(String(item.encounterId))) {
      byId.set(String(item.encounterId), item);
    }
  }
  let candidates = [...byId.values()];
  if (activePatientId) {
    const scoped = candidates.filter(
      (c) =>
        !c.patientId || String(c.patientId) === String(activePatientId),
    );
    if (scoped.length) candidates = scoped;
  }

  if (candidates.length === 1) {
    return {
      status: "unique",
      encounterId: String(candidates[0].encounterId),
      patientId: candidates[0].patientId
        ? String(candidates[0].patientId)
        : activePatientId
          ? String(activePatientId)
          : null,
      source: "collection_or_history",
      match: candidates[0],
    };
  }

  if (listed.length > 1 || candidates.length > 1) {
    return {
      status: "ambiguous",
      encounterId: null,
      matches: candidates.length
        ? candidates
        : listed.map((id) => ({ encounterId: id })),
      source: "ambiguous_list",
    };
  }

  return {
    status: "none",
    encounterId: null,
    source: "no_candidate",
  };
}

/**
 * Resolve DOS against an authorized patient encounter list.
 * Never invents / never falls back to latest.
 *
 * @returns {{
 *   status: 'unique'|'ambiguous'|'none'|'no_dos',
 *   encounterId?: string|null,
 *   dos?: string|null,
 *   matches?: array,
 *   message?: string,
 * }}
 */
function resolvePatientEncounterByDos({
  encounters = [],
  dos = null,
  patientLabel = "this patient",
} = {}) {
  const target = dos ? String(dos).slice(0, 10) : null;
  if (!target) {
    return {
      status: "no_dos",
      encounterId: null,
      message:
        "Please provide a date of service (YYYY-MM-DD) to select an encounter.",
    };
  }

  const sameDay = encountersOnDate(encounters, target);
  if (sameDay.length === 1 && sameDay[0]?.encounterId) {
    return {
      status: "unique",
      encounterId: String(sameDay[0].encounterId),
      dos: target,
      match: sameDay[0],
      matches: sameDay,
    };
  }
  if (sameDay.length > 1) {
    return {
      status: "ambiguous",
      encounterId: null,
      dos: target,
      matches: sameDay,
      message:
        `Multiple encounters for ${patientLabel} match DOS ${target}. ` +
        `Please provide the Encounter ID. I will not guess which visit to use.`,
    };
  }
  return {
    status: "none",
    encounterId: null,
    dos: target,
    matches: [],
    message:
      `No encounters found for ${patientLabel} on ${target}. ` +
      `I will not select a visit from another date or broaden to the practice worklist.`,
  };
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
  encountersOnDate,
  isExplicitPracticeWideDosListPrompt,
  detectSelectEncounterByDosIntent,
  detectSelectEncounterIntent,
  resolveReferencedEncounterCandidate,
  resolvePatientEncounterByDos,
  isActionConfirmation,
  isActionCancellation,
  detectSeenUnseenIntent,
  extractUuids,
  extractDates,
};

// Prefer resolveSeenUnseenIntent (rules + Gemini) from visitStatusIntent.js
// for free-worded clinician phrases.
