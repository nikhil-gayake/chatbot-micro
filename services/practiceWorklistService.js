// =====================================================
// PRACTICE ENCOUNTER / NOTE WORKLIST (Phase 1 — READ ONLY)
// =====================================================
// Practice-scoped Rounding List–style reads for the chatbot.
// Mirrors filter semantics from Tiamd-plus-backend getPatients
// (patientController.js) without calling that endpoint blindly.
// Never grants writes. Never loads patient chart RAG.

const { AuthorizationError, isUuid } = require("./authorizationService");
const {
  hasAuthorizedPracticeScope,
} = require("./clinicalContextService");
const {
  normalizeDateToYMD,
  formatDateForDisplay,
} = require("../utils/patientUtils");

const DATE_DISPLAY_TIME_ZONE =
  process.env.DATE_DISPLAY_TIME_ZONE || "America/New_York";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

const WORKLIST_KIND = Object.freeze({
  ENCOUNTERS: "encounters",
  NOTES: "notes",
  SUMMARY: "summary",
});

const SEEN_FILTER = Object.freeze({
  ANY: "any",
  SEEN: "seen",
  UNSEEN: "unseen",
});

const SIDELIST_FILTER = Object.freeze({
  ANY: "any",
  ONLY: "only",
  EXCLUDE: "exclude",
});

const ASSIGNMENT_FILTER = Object.freeze({
  ANY: "any",
  UNASSIGNED: "unassigned",
  ASSIGNED: "assigned",
});

const NOTE_FILTER = Object.freeze({
  ANY: "any",
  UNSIGNED: "unsigned",
  SIGNED: "signed",
  PENDING: "pending",
  NO_NOTE: "no_note",
  FINAL: "final",
});

function clinicTodayYmd(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DATE_DISPLAY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

const MONTH_NAME_TO_NUM = Object.freeze({
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
});

const MONTH_NAME_RE =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

function pad2(n) {
  return String(n).padStart(2, "0");
}

function isValidYmd(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    return false;
  }
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function ymdFromParts(year, month, day) {
  if (!isValidYmd(year, month, day)) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Calendar arithmetic on YYYY-MM-DD without timezone drift. */
function shiftYmd(ymd, deltaDays) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays)),
  );
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/**
 * Parse an explicit or relative DOS expression from a worklist prompt.
 * Relative dates use DATE_DISPLAY_TIME_ZONE via clinicTodayYmd().
 *
 * @returns {{ status: 'none'|'resolved'|'ambiguous'|'invalid', dos?: string|null, message?: string }}
 */
function parseWorklistDateExpression(prompt, now = new Date()) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return { status: "none" };

  const today = clinicTodayYmd(now);

  if (/\btoday\b/.test(lower)) {
    return { status: "resolved", dos: today };
  }
  if (/\byesterday\b/.test(lower)) {
    return { status: "resolved", dos: shiftYmd(today, -1) };
  }
  if (/\btomorrow\b/.test(lower)) {
    return { status: "resolved", dos: shiftYmd(today, 1) };
  }

  const iso = lower.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) {
    const dos = ymdFromParts(iso[1], iso[2], iso[3]);
    if (!dos) {
      return {
        status: "invalid",
        message:
          `I could not use the date "${iso[0]}". Please use a valid calendar date (YYYY-MM-DD).`,
      };
    }
    return { status: "resolved", dos };
  }

  // Numeric slash/dash dates — require an explicit date cue or worklist context later
  const slash = lower.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](20\d{2})\b/);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    const y = Number(slash[3]);
    const asDmy = ymdFromParts(y, b, a);
    const asMdy = ymdFromParts(y, a, b);
    if (a > 12 && b <= 12 && asDmy) {
      return { status: "resolved", dos: asDmy };
    }
    if (b > 12 && a <= 12 && asMdy) {
      return { status: "resolved", dos: asMdy };
    }
    if (asDmy && asMdy && asDmy !== asMdy) {
      return {
        status: "ambiguous",
        message:
          `The date "${slash[0]}" is ambiguous (day/month vs month/day). ` +
          `Did you mean ${asDmy} or ${asMdy}? Please reply with YYYY-MM-DD.`,
      };
    }
    if (asDmy || asMdy) {
      return { status: "resolved", dos: asDmy || asMdy };
    }
    return {
      status: "invalid",
      message:
        `I could not use the date "${slash[0]}". Please use a valid calendar date (YYYY-MM-DD).`,
    };
  }

  // "25 nov" / "25 november" / "25 nov 2026"
  const dayMonth = lower.match(
    new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAME_RE})(?:\\s*,?\\s*(20\\d{2}))?\\b`,
      "i",
    ),
  );
  if (dayMonth) {
    const day = Number(dayMonth[1]);
    const month = MONTH_NAME_TO_NUM[String(dayMonth[2]).toLowerCase()];
    const year = dayMonth[3] ? Number(dayMonth[3]) : Number(today.slice(0, 4));
    const dos = ymdFromParts(year, month, day);
    if (!dos) {
      return {
        status: "invalid",
        message:
          `I could not use the date "${dayMonth[0]}". Please use a valid calendar date.`,
      };
    }
    return { status: "resolved", dos };
  }

  // "november 25" / "nov 25, 2026"
  const monthDay = lower.match(
    new RegExp(
      `\\b(${MONTH_NAME_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(20\\d{2}))?\\b`,
      "i",
    ),
  );
  if (monthDay) {
    const month = MONTH_NAME_TO_NUM[String(monthDay[1]).toLowerCase()];
    const day = Number(monthDay[2]);
    const year = monthDay[3] ? Number(monthDay[3]) : Number(today.slice(0, 4));
    const dos = ymdFromParts(year, month, day);
    if (!dos) {
      return {
        status: "invalid",
        message:
          `I could not use the date "${monthDay[0]}". Please use a valid calendar date.`,
      };
    }
    return { status: "resolved", dos };
  }

  // Explicit date intent without a parseable value ("on the 25th", "dated 25")
  if (
    /\b(?:on|for|dated|date)\s+(?:the\s+)?\d{1,2}(?:st|nd|rd|th)?\b/.test(
      lower,
    ) &&
    !/\btoday\b|\byesterday\b|\btomorrow\b/.test(lower)
  ) {
    return {
      status: "invalid",
      message:
        "I could not determine that date. Please use formats like 25 nov, November 25, or 2026-11-25.",
    };
  }

  return { status: "none" };
}

function promptHasDateCue(lower) {
  return (
    /\b(today|yesterday|tomorrow)\b/.test(lower) ||
    /\b(20\d{2}-\d{1,2}-\d{1,2})\b/.test(lower) ||
    /\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b/.test(lower) ||
    new RegExp(`\\b(${MONTH_NAME_RE})\\b`, "i").test(lower) ||
    /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(
      lower,
    )
  );
}

function clampLimit(limit, fallback = DEFAULT_LIMIT) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function clampOffset(offset) {
  const n = Number(offset);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function requirePracticeReadContext(clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }
}

function isSelfPhysicianToken(name) {
  return /^(me|myself|i)$/i.test(String(name || "").trim());
}

/** Deterministic "someone else" tokens — never treat as a physician display name. */
function isOtherPhysicianToken(name) {
  const n = String(name || "")
    .toLowerCase()
    .replace(/\./g, "")
    .trim();
  return (
    /^(another|other)(\s+(physician|physicians|provider|providers|doctor|doctors))?$/.test(
      n,
    ) ||
    n === "someone else" ||
    n === "somebody else"
  );
}

/**
 * Date / worklist vocabulary that must never become physicianName.
 * Fixes: "list of patients for today DOS" → physician "today dos".
 */
function isWorklistPhysicianNameNoise(name) {
  const raw = String(name || "")
    .toLowerCase()
    .replace(/\./g, "")
    .trim();
  if (!raw) return true;
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;

  const STOP = new Set([
    "today",
    "todays",
    "yesterday",
    "tomorrow",
    "dos",
    "date",
    "dates",
    "dated",
    "service",
    "patient",
    "patients",
    "encounter",
    "encounters",
    "visit",
    "visits",
    "list",
    "lists",
    "note",
    "notes",
    "worklist",
    "unseen",
    "seen",
    "unassigned",
    "assigned",
    "sidelist",
    "sidelisted",
    "unsigned",
    "pending",
    "all",
    "any",
    "the",
    "this",
    "that",
    "these",
    "those",
    "my",
    "me",
    "myself",
    "a",
    "an",
    "of",
    "with",
    "from",
    "on",
    "to",
    "and",
    "or",
    "jan",
    "january",
    "feb",
    "february",
    "mar",
    "march",
    "apr",
    "april",
    "may",
    "jun",
    "june",
    "jul",
    "july",
    "aug",
    "august",
    "sep",
    "sept",
    "september",
    "oct",
    "october",
    "nov",
    "november",
    "dec",
    "december",
  ]);

  // Reject when any token is a date/worklist stopword or numeric fragment
  return tokens.some(
    (t) => STOP.has(t) || /^\d+$/.test(t) || /^\d{1,2}[\/\-]\d{1,2}/.test(t),
  );
}

function isOtherPhysiciansPhrase(lower) {
  return (
    /\banother\s+(physician|provider|doctor)s?\b/.test(lower) ||
    /\bother\s+(physician|provider|doctor)s?\b/.test(lower) ||
    /\bassign(?:ed)?\s+to\s+(?:another|other)\b/.test(lower) ||
    /\bassign(?:ed)?\s+to\s+someone else\b/.test(lower) ||
    /\bassign(?:ed)?\s+to\s+somebody else\b/.test(lower) ||
    /\bsomeone else\b/.test(lower) ||
    /\bsomebody else\b/.test(lower) ||
    /\bother than (?:me|myself)\b/.test(lower)
  );
}

/**
 * Parse natural-language worklist filters from a clinician prompt.
 * Deterministic — no model authority over IDs or practice scope.
 */
/**
 * True when the user asks for the selected / active patient's encounters
 * (not a practice-wide worklist).
 */
function isPatientScopedEncounterListPrompt(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .replace(/[‘’']/g, "'")
    .trim();
  if (!lower) return false;

  const patientRef =
    /\b(this|the|selected|current|active)\s+patient\b/.test(lower) ||
    /\bpatient'?s\s+(encounter|visit)s?\b/.test(lower);

  if (!patientRef) return false;

  return (
    /\b(encounter|visit)s?\b/.test(lower) &&
    /\b(list|history|show|get|display|find|retrieve|view|how many|count)\b/.test(
      lower,
    )
  );
}

function detectPracticeWorklistIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Clinical note generation (IMC consult / create from paste) must never
  // become a practice worklist query — pasted notes often contain "patient",
  // "encounter", "unassigned", "want", or "looking".
  try {
    const {
      detectSaveClinicalNoteDraftIntent,
      looksLikeRawClinicalPaste,
    } = require("./actions/clinicalNoteDraftAction");
    try {
      const {
        detectSaveStickyNoteIntent,
      } = require("./actions/stickyNoteSaveAction");
      if (detectSaveStickyNoteIntent(prompt)?.matched) return null;
    } catch {
      /* optional */
    }
    if (detectSaveClinicalNoteDraftIntent(prompt)) return null;

    // Large clinical pastes are not worklist asks unless the instruction
    // focus (head/tail lines) clearly requests a list/show/count worklist.
    if (looksLikeRawClinicalPaste(prompt) && prompt.length >= 280) {
      const focus = `${lower.slice(0, 220)}\n${lower.slice(-220)}`;
      const explicitWorklistAsk =
        /\b(show|list|display|how many|count|provide|get|find)\b.{0,60}\b(encounters?|patients?|worklist|unassigned|unseen|unsigned|sidelist)\b/.test(
          focus,
        ) ||
        /\b(today'?s?\s+(?:encounters?|patients?)|my\s+worklist|patients?\s+scheduled|unassigned\s+encounters?)\b/.test(
          focus,
        );
      if (!explicitWorklistAsk) return null;
    }
  } catch {
    // continue if draft detector unavailable
  }

  // "Select this DOS …" with an active patient is encounter binding, not a
  // practice-wide worklist (unless the doctor explicitly asks for all patients).
  try {
    const {
      detectSelectEncounterByDosIntent,
      isExplicitPracticeWideDosListPrompt,
    } = require("./actions/encounterTargetResolver");
    if (
      detectSelectEncounterByDosIntent(prompt) &&
      !isExplicitPracticeWideDosListPrompt(prompt)
    ) {
      return null;
    }
  } catch {
    // continue if DOS-select detector unavailable
  }

  const worklistNoun =
    /\b(today'?s?\s+encounters?|encounters?\s+today|today\s+encounters?|unseen|unsigned|unassigned|sidelist|sidelisted|worklist|patients?\s+scheduled|scheduled\s+today|assign(?:ed)?\s+to\s+me|under my name|my\s+(?:encounters?|patients?|worklist)|(?:encounters?|patients?)\s+assign(?:ed)?\s+to\s+me|(?:physician|provider|doctor)\s+is\s+me|today'?s?\s+patients?|patients?\s+today)\b/.test(
      lower,
    ) ||
    (/\bencounters?\b/.test(lower) &&
      /\b(show|list|find|how many|count|which|get|display|retrieve|my|want|need|looking)\b/.test(
        lower,
      )) ||
    // "encounters for november 25" / "all 25 nov encounter list"
    (/\bencounters?\b/.test(lower) && promptHasDateCue(lower)) ||
    // "Provide me a list of patients for 12/02/2026"
    (/\bpatients?\b/.test(lower) &&
      /\b(list|show|provide|display|get|find)\b/.test(lower) &&
      promptHasDateCue(lower)) ||
    (/\bnotes?\b/.test(lower) &&
      /\b(unsigned|pending|waiting for signature|without|no notes?)\b/.test(
        lower,
      )) ||
    (/\b(seen|unseen)\b/.test(lower) &&
      /\b(show|list|how many|count|which|encounters?|patients?)\b/.test(lower));

  if (!worklistNoun) return null;

  // Avoid stealing visit mark-seen/unseen writes or coding mutations
  if (
    /\b(mark|set|make|do|put|change)\b.{0,80}\b(as\s+|to\s+)?(un)?seen\b/.test(
      lower,
    ) ||
    /\b(mark|set|make)\b.{0,40}\b(as\s+|to\s+)?not\s+seen\b/.test(lower) ||
    /\b(sign this|save draft|assign dr|copy attestation)\b/.test(lower) ||
    /\b(add|remove|delete|update|edit)\b.{0,40}\b(icd|cpt|hcpcs|codes?|coding)\b/.test(
      lower,
    ) ||
    /\b(icd|cpt|hcpcs|codes?|coding)\b.{0,40}\b(add|remove|delete|update|edit)\b/.test(
      lower,
    )
  ) {
    return null;
  }

  const patientScopeRequired = isPatientScopedEncounterListPrompt(prompt);

  const filters = {
    kind: WORKLIST_KIND.ENCOUNTERS,
    dos: null,
    dateFrom: null,
    dateTo: null,
    seen: SEEN_FILTER.ANY,
    sidelist: SIDELIST_FILTER.ANY,
    assignment: ASSIGNMENT_FILTER.ANY,
    noteFilter: NOTE_FILTER.ANY,
    mineOnly: false,
    otherPhysiciansOnly: false,
    physicianName: null,
    locationName: null,
    search: null,
    patientId: null,
    patientScopeRequired,
    limit: DEFAULT_LIMIT,
    offset: 0,
    countOnly: false,
  };

  if (/\b(how many|count|total number|number of)\b/.test(lower)) {
    filters.kind = WORKLIST_KIND.SUMMARY;
    filters.countOnly = true;
  }

  if (
    /\b(unsigned notes?|notes? waiting for signature|pending notes?|notes? pending)\b/.test(
      lower,
    )
  ) {
    filters.kind = WORKLIST_KIND.NOTES;
    filters.noteFilter = NOTE_FILTER.UNSIGNED;
  } else if (/\bwithout (a )?clinical notes?\b|\bno notes?\b/.test(lower)) {
    filters.kind = WORKLIST_KIND.NOTES;
    filters.noteFilter = NOTE_FILTER.NO_NOTE;
  } else if (/\bfinal(ized)? notes?\b/.test(lower)) {
    filters.kind = WORKLIST_KIND.NOTES;
    filters.noteFilter = NOTE_FILTER.FINAL;
  } else if (/\bsigned notes?\b/.test(lower)) {
    filters.kind = WORKLIST_KIND.NOTES;
    filters.noteFilter = NOTE_FILTER.SIGNED;
  }

  const parsedDos = parseWorklistDateExpression(lower);
  if (parsedDos.status === "resolved" && parsedDos.dos) {
    filters.dos = parsedDos.dos;
  } else if (
    parsedDos.status === "ambiguous" ||
    parsedDos.status === "invalid"
  ) {
    // Explicit date was present but unusable — never fall back to today/prior DOS
    filters.dos = null;
    filters.dateError = parsedDos.message || "Please clarify the date.";
  }

  if (/\bsidelist(ed)?\b|\bon (the )?sidelist\b/.test(lower)) {
    filters.sidelist = SIDELIST_FILTER.ONLY;
  }

  if (/\bunseen\b|\bnot (been )?marked as seen\b|\bnot seen\b/.test(lower)) {
    filters.seen = SEEN_FILTER.UNSEEN;
    if (filters.sidelist === SIDELIST_FILTER.ANY) {
      filters.sidelist = SIDELIST_FILTER.EXCLUDE;
    }
  } else if (
    (/\balready marked as seen\b|\bseen encounters\b|\bmarked as seen\b|\bcompleted(?:\s+encounters?)?\b/.test(
      lower,
    ) ||
      /\bonly\s+completed\b/.test(lower)) &&
    !/\bunseen\b/.test(lower)
  ) {
    filters.seen = SEEN_FILTER.SEEN;
    if (filters.sidelist === SIDELIST_FILTER.ANY) {
      filters.sidelist = SIDELIST_FILTER.EXCLUDE;
    }
  }

  if (/\bunassigned\b|\bno assigned physician\b|\bno physician\b/.test(lower)) {
    filters.assignment = ASSIGNMENT_FILTER.UNASSIGNED;
  }

  // "me" / "my" → authenticated actor only (never LLM-supplied provider IDs)
  const selfAssignment =
    /\bmy\b/.test(lower) ||
    /\bassign(?:ed)?\s+to\s+me\b/.test(lower) ||
    /\bunder my name\b/.test(lower) ||
    /\b(?:encounters?|patients?)\s+for me\b/.test(lower) ||
    /\b(?:physician|provider|doctor)\s+is\s+me\b/.test(lower) ||
    /\bthats?\s+physician\s+is\s+me\b/.test(lower);
  if (selfAssignment) {
    filters.mineOnly = true;
  }

  // "another / other physician(s)" → assigned, excluding authenticated actor by ID
  if (isOtherPhysiciansPhrase(lower)) {
    filters.otherPhysiciansOnly = true;
    filters.mineOnly = false;
    filters.physicianName = null;
    filters.assignment = ASSIGNMENT_FILTER.ASSIGNED;
  }

  const firstN = lower.match(/\b(?:first|top|show)\s+(\d{1,3})\b/);
  if (firstN) {
    filters.limit = clampLimit(Number(firstN[1]));
  }
  const pageN = lower.match(/\b(?:limit|page size)\s+(\d{1,3})\b/);
  if (pageN) {
    filters.limit = clampLimit(Number(pageN[1]));
  }

  // Physician name from explicit assignment language.
  // "for today DOS" / "for today's date" must NOT become physicianName —
  // those tokens are rejected by isWorklistPhysicianNameNoise.
  const drMatch = lower.match(
    /\b(?:assign(?:ed)?\s+to|for|(?:physician|provider|doctor)\s+is)\s+(?:dr\.?\s+)?([a-z][a-z.'\-]+(?:\s+[a-z][a-z.'\-]+)?)\b/i,
  );
  if (drMatch && !/\bunassigned\b/.test(lower)) {
    const name = drMatch[1].replace(/\.$/, "").trim();
    // "assigned to me/myself" / "physician is me" is self-scope, not a name search
    if (isSelfPhysicianToken(name)) {
      filters.mineOnly = true;
      filters.otherPhysiciansOnly = false;
    } else if (isOtherPhysicianToken(name)) {
      // "assigned to another physician" must never become LIKE '%another physician%'
      filters.otherPhysiciansOnly = true;
      filters.mineOnly = false;
      filters.physicianName = null;
      filters.assignment = ASSIGNMENT_FILTER.ASSIGNED;
    } else if (isWorklistPhysicianNameNoise(name)) {
      // Date / DOS / worklist vocabulary is never a physician filter
      filters.physicianName = null;
    } else if (!filters.otherPhysiciansOnly) {
      filters.physicianName = name;
      filters.assignment = ASSIGNMENT_FILTER.ASSIGNED;
    }
  }

  const locMatch = lower.match(
    /\b(?:at|location)\s+([a-z0-9][a-z0-9 .'&\-]{1,40})\b/i,
  );
  if (locMatch) {
    filters.locationName = locMatch[1].trim();
  }

  const mrnMatch = lower.match(/\bmrn\s*[:#]?\s*([a-z0-9\-]+)\b/i);
  if (mrnMatch) {
    filters.search = mrnMatch[1];
  } else if (!patientScopeRequired) {
    const nameMatch = lower.match(
      /\b(?:patient|for)\s+([a-z][a-z\-']+(?:\s+[a-z][a-z\-']+)?)\b/i,
    );
    if (
      nameMatch &&
      !/\b(this|the|selected|current|active|today|yesterday|tomorrow|unseen|seen|notes?|encounters?|physician|sidelist|me|myself|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i.test(
        nameMatch[1],
      )
    ) {
      filters.search = nameMatch[1];
    }
  }

  // Active-patient scope uses trusted clinicalContext.patientId — never name search.
  if (patientScopeRequired) {
    filters.search = null;
    filters.patientScopeRequired = true;
  }

  // Self-scope wins: never leave a physician-name / search token of "me"
  if (filters.mineOnly || isSelfPhysicianToken(filters.physicianName)) {
    filters.mineOnly = true;
    filters.otherPhysiciansOnly = false;
    filters.physicianName = null;
  }

  if (filters.otherPhysiciansOnly || isOtherPhysicianToken(filters.physicianName)) {
    filters.otherPhysiciansOnly = true;
    filters.mineOnly = false;
    filters.physicianName = null;
    filters.assignment = ASSIGNMENT_FILTER.ASSIGNED;
  }

  return filters;
}

/**
 * Pagination-only follow-ups. Detected before full worklist intent so phrases
 * like "show remaining encounters" do not restart at offset 0.
 *
 * @returns {null|{ pagination: 'next'|'prev'|'remaining', pageSize?: number|null }}
 */
function detectWorklistPaginationFollowUp(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  const nextN = lower.match(
    /^(?:next|show(?:\s+me)?(?:\s+the)?|get)\s+(\d{1,3})(?:\s+(?:more|encounters?|results?|rows?))?$/,
  );
  if (nextN) {
    return {
      pagination: "next",
      pageSize: clampLimit(Number(nextN[1])),
    };
  }

  if (
    /^(previous|prev)\s+page$/.test(lower) ||
    /^(go\s+)?back(\s+a\s+page)?$/.test(lower) ||
    /^previous$/.test(lower) ||
    /\b(previous page|prev page|page back)\b/.test(lower)
  ) {
    return { pagination: "prev", pageSize: null };
  }

  if (
    /\b(show|list|get|display)\b.{0,20}\bremaining\b/.test(lower) ||
    /\bremaining\s+(encounters?|results?|records?|rows?)\b/.test(lower) ||
    /^remaining$/.test(lower)
  ) {
    return { pagination: "remaining", pageSize: null };
  }

  if (
    /\b(next page|show more|more results|next results|page next)\b/.test(
      lower,
    ) ||
    /^next$/i.test(lower) ||
    /^more$/i.test(lower)
  ) {
    return { pagination: "next", pageSize: null };
  }

  return null;
}

/**
 * Detect filter deltas from short follow-up prompts (e.g. "of today", "next page").
 * Used only when a prior trusted worklist collection filter exists.
 */
function detectWorklistFollowUpDelta(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  const delta = {
    keys: new Set(),
    pagination: null,
    pageSize: null,
    dos: null,
    dateFrom: null,
    dateTo: null,
    seen: null,
    sidelist: null,
    assignment: null,
    mineOnly: null,
    otherPhysiciansOnly: null,
    physicianName: null,
    limit: null,
    offset: null,
  };
  let hit = false;

  const paginationOnly = detectWorklistPaginationFollowUp(prompt);
  if (paginationOnly) {
    delta.pagination = paginationOnly.pagination;
    delta.pageSize = paginationOnly.pageSize;
    hit = true;
    // Pagination-only prompts must not be reclassified as a fresh worklist ask.
    return delta;
  }

  // Full new worklist asks should go through detectPracticeWorklistIntent instead.
  if (detectPracticeWorklistIntent(prompt)) return null;

  const parsedDos = parseWorklistDateExpression(lower);
  if (parsedDos.status === "resolved" && parsedDos.dos) {
    delta.dos = parsedDos.dos;
    delta.keys.add("dos");
    hit = true;
  } else if (
    parsedDos.status === "ambiguous" ||
    parsedDos.status === "invalid"
  ) {
    delta.dos = null;
    delta.dateError = parsedDos.message || "Please clarify the date.";
    delta.keys.add("dos");
    delta.keys.add("dateError");
    hit = true;
  }

  if (/\b(only\s+)?unseen\b|\bnot (been )?marked as seen\b|\bnot seen\b/.test(lower)) {
    delta.seen = SEEN_FILTER.UNSEEN;
    delta.sidelist = SIDELIST_FILTER.EXCLUDE;
    delta.keys.add("seen");
    delta.keys.add("sidelist");
    hit = true;
  } else if (
    /^(completed|seen)$/i.test(lower) ||
    /\b(only\s+)?completed\b/.test(lower) ||
    /\balready marked as seen\b|\bmarked as seen\b|\bseen encounters\b/.test(lower)
  ) {
    delta.seen = SEEN_FILTER.SEEN;
    delta.sidelist = SIDELIST_FILTER.EXCLUDE;
    delta.keys.add("seen");
    delta.keys.add("sidelist");
    hit = true;
  }

  if (/\bunassigned\b/.test(lower)) {
    delta.assignment = ASSIGNMENT_FILTER.UNASSIGNED;
    delta.mineOnly = false;
    delta.physicianName = null;
    delta.keys.add("assignment");
    delta.keys.add("mineOnly");
    delta.keys.add("physicianName");
    hit = true;
  }

  if (
    /\bmy\b/.test(lower) ||
    /\bassign(?:ed)?\s+to\s+me\b/.test(lower) ||
    /\b(?:physician|provider|doctor)\s+is\s+me\b/.test(lower)
  ) {
    delta.mineOnly = true;
    delta.otherPhysiciansOnly = false;
    delta.physicianName = null;
    delta.keys.add("mineOnly");
    delta.keys.add("otherPhysiciansOnly");
    delta.keys.add("physicianName");
    hit = true;
  }

  if (isOtherPhysiciansPhrase(lower)) {
    delta.otherPhysiciansOnly = true;
    delta.mineOnly = false;
    delta.physicianName = null;
    delta.assignment = ASSIGNMENT_FILTER.ASSIGNED;
    delta.keys.add("otherPhysiciansOnly");
    delta.keys.add("mineOnly");
    delta.keys.add("physicianName");
    delta.keys.add("assignment");
    hit = true;
  }

  return hit ? delta : null;
}

function cloneWorklistFilters(filters) {
  if (!filters || typeof filters !== "object") return null;
  return {
    kind: filters.kind || WORKLIST_KIND.ENCOUNTERS,
    dos: filters.dos || null,
    dateFrom: filters.dateFrom || null,
    dateTo: filters.dateTo || null,
    dateError: filters.dateError || null,
    seen: filters.seen || SEEN_FILTER.ANY,
    sidelist: filters.sidelist || SIDELIST_FILTER.ANY,
    assignment: filters.assignment || ASSIGNMENT_FILTER.ANY,
    noteFilter: filters.noteFilter || NOTE_FILTER.ANY,
    mineOnly: Boolean(filters.mineOnly),
    otherPhysiciansOnly: Boolean(filters.otherPhysiciansOnly),
    physicianName: filters.physicianName || null,
    locationName: filters.locationName || null,
    locationId: filters.locationId || null,
    locationIds: filters.locationIds || null,
    providerId: filters.providerId || null,
    search: filters.search || null,
    patientId: filters.patientId || null,
    patientScopeRequired: Boolean(
      filters.patientScopeRequired || filters.patientId,
    ),
    limit: clampLimit(filters.limit, DEFAULT_LIMIT),
    offset: clampOffset(filters.offset),
    countOnly: Boolean(filters.countOnly),
  };
}

function sanitizeWorklistFilters(filters) {
  const next = cloneWorklistFilters(filters);
  if (!next) return null;
  if (next.mineOnly || isSelfPhysicianToken(next.physicianName)) {
    next.mineOnly = true;
    next.otherPhysiciansOnly = false;
    next.physicianName = null;
    next.providerId = null;
  }
  if (next.otherPhysiciansOnly || isOtherPhysicianToken(next.physicianName)) {
    next.otherPhysiciansOnly = true;
    next.mineOnly = false;
    next.physicianName = null;
    next.providerId = null;
    next.assignment = ASSIGNMENT_FILTER.ASSIGNED;
  }
  if (isWorklistPhysicianNameNoise(next.physicianName)) {
    next.physicianName = null;
  }
  if (next.patientId) {
    if (!isUuid(next.patientId)) {
      throw new AuthorizationError(400, "Invalid patient ID");
    }
    next.patientId = String(next.patientId);
    next.patientScopeRequired = true;
    next.search = null;
  } else if (next.patientScopeRequired) {
    next.patientId = null;
  }
  return next;
}

/**
 * Merge a prior trusted worklist filter with a newly detected filter set.
 *
 * Full worklist detections always set seen / assignment / sidelist explicitly
 * (including ANY). ANY means "no restriction on this ask" and must clear a
 * stale prior restriction — otherwise an old "unseen" list poisons
 * "today's encounters assigned to me" in the same conversation.
 *
 * mineOnly may still be preserved when the new detect omits self-scope, so
 * short refinements keep actor scope. Pagination / "these" follow-ups do not
 * use this merge path.
 */
function mergeWorklistFilters(previousFilter, detectedFilter) {
  const prev = cloneWorklistFilters(previousFilter);
  const detected = sanitizeWorklistFilters(detectedFilter);
  if (!prev) return detected;
  if (!detected) return sanitizeWorklistFilters(prev);

  const merged = { ...prev };

  // Explicit date parse failure must not reuse the previous worklist DOS.
  if (detected.dateError) {
    merged.dos = null;
    merged.dateFrom = null;
    merged.dateTo = null;
    merged.dateError = detected.dateError;
  } else if (detected.dos) {
    merged.dos = detected.dos;
    merged.dateFrom = null;
    merged.dateTo = null;
    merged.dateError = null;
  } else if (detected.dateFrom || detected.dateTo) {
    merged.dateFrom = detected.dateFrom || null;
    merged.dateTo = detected.dateTo || null;
    if (detected.dateFrom && detected.dateTo) merged.dos = null;
    merged.dateError = null;
  }

  // Authoritative from current detect — including ANY (clear stale filters).
  merged.seen = detected.seen || SEEN_FILTER.ANY;
  merged.sidelist = detected.sidelist || SIDELIST_FILTER.ANY;
  merged.assignment = detected.assignment || ASSIGNMENT_FILTER.ANY;

  if (detected.noteFilter && detected.noteFilter !== NOTE_FILTER.ANY) {
    merged.noteFilter = detected.noteFilter;
    merged.kind = detected.kind || WORKLIST_KIND.NOTES;
  } else if (
    detected.noteFilter === NOTE_FILTER.ANY ||
    detected.noteFilter == null
  ) {
    // Full encounter-list asks clear a prior note-only restriction.
    if (detected.kind === WORKLIST_KIND.ENCOUNTERS || !detected.noteFilter) {
      merged.noteFilter = NOTE_FILTER.ANY;
      if (detected.kind) merged.kind = detected.kind;
    }
  }
  if (detected.locationName) merged.locationName = detected.locationName;
  if (detected.locationId) merged.locationId = detected.locationId;
  if (detected.search) merged.search = detected.search;
  if (detected.limit && detected.limit !== DEFAULT_LIMIT) {
    merged.limit = clampLimit(detected.limit);
  }
  if (detected.countOnly) {
    merged.countOnly = true;
    merged.kind = WORKLIST_KIND.SUMMARY;
  }

  // Patient scope: a fresh patient-scoped ask clears prior patientId so the
  // handler rebinds from the active clinicalContext (supports A→B switches).
  // Practice-wide asks must also clear patientId (never silently reuse).
  if (detected.patientScopeRequired || detected.patientId) {
    merged.patientScopeRequired = true;
    merged.patientId = detected.patientId || null;
    merged.search = null;
  } else {
    merged.patientScopeRequired = false;
    merged.patientId = null;
  }

  const switchingAwayFromMine =
    detected.assignment === ASSIGNMENT_FILTER.UNASSIGNED ||
    detected.otherPhysiciansOnly ||
    (detected.physicianName &&
      !detected.mineOnly &&
      !isSelfPhysicianToken(detected.physicianName) &&
      !isOtherPhysicianToken(detected.physicianName));

  if (detected.mineOnly || isSelfPhysicianToken(detected.physicianName)) {
    merged.mineOnly = true;
    merged.otherPhysiciansOnly = false;
    merged.physicianName = null;
    merged.providerId = null;
    if (merged.assignment === ASSIGNMENT_FILTER.UNASSIGNED) {
      merged.assignment = ASSIGNMENT_FILTER.ANY;
    }
  } else if (
    detected.otherPhysiciansOnly ||
    isOtherPhysicianToken(detected.physicianName)
  ) {
    merged.otherPhysiciansOnly = true;
    merged.mineOnly = false;
    merged.physicianName = null;
    merged.providerId = null;
    merged.assignment = ASSIGNMENT_FILTER.ASSIGNED;
  } else if (switchingAwayFromMine) {
    merged.mineOnly = false;
    merged.otherPhysiciansOnly = false;
    merged.physicianName = detected.physicianName || null;
    if (detected.assignment === ASSIGNMENT_FILTER.UNASSIGNED) {
      merged.assignment = ASSIGNMENT_FILTER.UNASSIGNED;
      merged.physicianName = null;
    }
  } else if (prev.mineOnly) {
    // Preserve authenticated self-scope unless explicitly overridden.
    merged.mineOnly = true;
    merged.otherPhysiciansOnly = false;
    merged.physicianName = null;
    merged.providerId = null;
  } else if (prev.otherPhysiciansOnly) {
    merged.otherPhysiciansOnly = true;
    merged.mineOnly = false;
    merged.physicianName = null;
    merged.providerId = null;
    merged.assignment = ASSIGNMENT_FILTER.ASSIGNED;
  } else if (detected.physicianName) {
    merged.physicianName = isWorklistPhysicianNameNoise(detected.physicianName)
      ? null
      : detected.physicianName;
  } else if (
    !detected.mineOnly &&
    !detected.otherPhysiciansOnly &&
    !prev.mineOnly &&
    !prev.otherPhysiciansOnly
  ) {
    // Fresh practice-wide ask without physician → do not inherit a stale
    // named physician filter from an earlier worklist in this session.
    merged.physicianName = null;
    merged.providerId = null;
  }

  // Non-pagination filter changes restart at the first page.
  merged.offset = 0;
  return sanitizeWorklistFilters(merged);
}

function applyWorklistFollowUpDelta(previousFilter, delta) {
  const merged = cloneWorklistFilters(previousFilter);
  if (!merged || !delta) return sanitizeWorklistFilters(merged);

  if (delta.keys?.has("dateError") && delta.dateError) {
    merged.dos = null;
    merged.dateFrom = null;
    merged.dateTo = null;
    merged.dateError = delta.dateError;
  } else if (delta.keys?.has("dos")) {
    merged.dos = delta.dos;
    merged.dateFrom = null;
    merged.dateTo = null;
    merged.dateError = null;
  }
  if (delta.keys?.has("seen") && delta.seen) {
    merged.seen = delta.seen;
  }
  if (delta.keys?.has("sidelist") && delta.sidelist) {
    merged.sidelist = delta.sidelist;
  }
  if (delta.keys?.has("assignment") && delta.assignment) {
    merged.assignment = delta.assignment;
  }
  if (delta.keys?.has("mineOnly")) {
    merged.mineOnly = Boolean(delta.mineOnly);
    if (merged.mineOnly) {
      merged.otherPhysiciansOnly = false;
      merged.physicianName = null;
      merged.providerId = null;
      if (merged.assignment === ASSIGNMENT_FILTER.UNASSIGNED) {
        merged.assignment = ASSIGNMENT_FILTER.ANY;
      }
    }
  }
  if (delta.keys?.has("otherPhysiciansOnly")) {
    merged.otherPhysiciansOnly = Boolean(delta.otherPhysiciansOnly);
    if (merged.otherPhysiciansOnly) {
      merged.mineOnly = false;
      merged.physicianName = null;
      merged.providerId = null;
      merged.assignment = ASSIGNMENT_FILTER.ASSIGNED;
    }
  }
  if (delta.keys?.has("physicianName")) {
    merged.physicianName = delta.physicianName;
  }

  // Apply optional "next N" page size before computing the offset step.
  if (delta.pageSize != null) {
    merged.limit = clampLimit(delta.pageSize, DEFAULT_LIMIT);
  }

  const pageLimit = clampLimit(merged.limit, DEFAULT_LIMIT);
  const currentOffset = clampOffset(merged.offset);

  if (delta.pagination === "remaining") {
    // Move to the next window. Keep default page size unless fewer rows remain.
    merged.offset = currentOffset + pageLimit;
    if (delta.remainingCount != null && delta.remainingCount > 0) {
      merged.limit = clampLimit(
        Math.min(pageLimit, delta.remainingCount),
        DEFAULT_LIMIT,
      );
    }
  } else if (delta.pagination === "next") {
    merged.offset = currentOffset + pageLimit;
  } else if (delta.pagination === "prev") {
    merged.offset = Math.max(0, currentOffset - pageLimit);
  } else if (!delta.pagination) {
    // Non-pagination filter changes restart at the first page.
    merged.offset = 0;
  }

  return sanitizeWorklistFilters(merged);
}

/**
 * Attribute each final filter to current message, prior collection, or system default.
 * Used for safe diagnostics (no PHI).
 */
function describeWorklistFilterSources({
  previousFilter = null,
  detectedFilter = null,
  followUpDelta = null,
  resolvedFilters = null,
  mode = "fresh",
} = {}) {
  const prev = cloneWorklistFilters(previousFilter);
  const detected = detectedFilter
    ? sanitizeWorklistFilters(detectedFilter)
    : null;
  const resolved = sanitizeWorklistFilters(resolvedFilters);
  if (!resolved) return null;

  const sourceFor = (key, { defaultValue, detectedValue, prevValue, resolvedValue }) => {
    if (mode === "pagination") {
      if (key === "offset" || key === "limit") return "current_message";
      return prev ? "inherited" : "defaulted";
    }
    if (mode === "follow_up") {
      if (followUpDelta?.keys?.has(key)) return "current_message";
      if (prevValue != null && prevValue !== defaultValue) return "inherited";
      return "defaulted";
    }
    // fresh or merge (full detect)
    if (detected) {
      const detectedSet =
        detectedValue !== undefined && detectedValue !== null;
      if (mode === "merge") {
        // Full detects always authoritatively set seen/sidelist/assignment
        // (including ANY, which clears a stale prior restriction).
        if (
          key === "seen" ||
          key === "sidelist" ||
          key === "assignment" ||
          key === "noteFilter"
        ) {
          return "current_message";
        }
        if (key === "dos" || key === "dateFrom" || key === "dateTo") {
          if (detected.dateError) return "current_message";
          if (detectedValue) return "current_message";
          if (prevValue) return "inherited";
          return "defaulted";
        }
        if (key === "mineOnly" || key === "otherPhysiciansOnly") {
          if (Boolean(detectedValue)) return "current_message";
          if (Boolean(prevValue) && Boolean(resolvedValue)) return "inherited";
          return "defaulted";
        }
        if (detectedSet && detectedValue !== defaultValue) {
          return "current_message";
        }
        if (
          prevValue != null &&
          prevValue !== defaultValue &&
          resolvedValue === prevValue
        ) {
          return "inherited";
        }
        return "defaulted";
      }
      // fresh (no prior)
      if (detectedSet && detectedValue !== defaultValue) return "current_message";
      return "defaulted";
    }
    if (
      prevValue != null &&
      prevValue !== defaultValue &&
      resolvedValue === prevValue
    ) {
      return "inherited";
    }
    return "defaulted";
  };

  const keys = {
    dos: {
      defaultValue: null,
      detectedValue: detected?.dos ?? null,
      prevValue: prev?.dos ?? null,
      resolvedValue: resolved.dos ?? null,
    },
    seen: {
      defaultValue: SEEN_FILTER.ANY,
      detectedValue: detected?.seen ?? null,
      prevValue: prev?.seen ?? null,
      resolvedValue: resolved.seen ?? null,
    },
    sidelist: {
      defaultValue: SIDELIST_FILTER.ANY,
      detectedValue: detected?.sidelist ?? null,
      prevValue: prev?.sidelist ?? null,
      resolvedValue: resolved.sidelist ?? null,
    },
    assignment: {
      defaultValue: ASSIGNMENT_FILTER.ANY,
      detectedValue: detected?.assignment ?? null,
      prevValue: prev?.assignment ?? null,
      resolvedValue: resolved.assignment ?? null,
    },
    mineOnly: {
      defaultValue: false,
      detectedValue: detected ? Boolean(detected.mineOnly) : null,
      prevValue: prev ? Boolean(prev.mineOnly) : null,
      resolvedValue: Boolean(resolved.mineOnly),
    },
    otherPhysiciansOnly: {
      defaultValue: false,
      detectedValue: detected ? Boolean(detected.otherPhysiciansOnly) : null,
      prevValue: prev ? Boolean(prev.otherPhysiciansOnly) : null,
      resolvedValue: Boolean(resolved.otherPhysiciansOnly),
    },
    offset: {
      defaultValue: 0,
      detectedValue: detected?.offset ?? null,
      prevValue: prev?.offset ?? null,
      resolvedValue: resolved.offset ?? 0,
    },
  };

  const sources = {};
  for (const [key, meta] of Object.entries(keys)) {
    sources[key] = sourceFor(key, meta);
  }

  return {
    mode,
    previous: prev
      ? {
          dos: prev.dos || null,
          seen: prev.seen || null,
          sidelist: prev.sidelist || null,
          assignment: prev.assignment || null,
          mineOnly: Boolean(prev.mineOnly),
          offset: prev.offset || 0,
        }
      : null,
    detected: detected
      ? {
          dos: detected.dos || null,
          seen: detected.seen || null,
          sidelist: detected.sidelist || null,
          assignment: detected.assignment || null,
          mineOnly: Boolean(detected.mineOnly),
        }
      : null,
    resolved: {
      dos: resolved.dos || null,
      seen: resolved.seen || null,
      sidelist: resolved.sidelist || null,
      assignment: resolved.assignment || null,
      mineOnly: Boolean(resolved.mineOnly),
      offset: resolved.offset || 0,
    },
    sources,
  };
}

/**
 * Resolve worklist filters for a turn, optionally merging a prior trusted collection filter.
 * Full worklist asks take authoritative seen/assignment/sidelist from the current message
 * (ANY clears stale prior restrictions). Pagination / short follow-ups keep prior scope.
 */
function resolveWorklistFilters(prompt, previousFilter = null, options = {}) {
  const prev = cloneWorklistFilters(previousFilter);
  const priorTotal =
    options.priorTotal != null && Number.isFinite(Number(options.priorTotal))
      ? Number(options.priorTotal)
      : null;
  const withProvenance = Boolean(options.withProvenance);
  const finish = (filters, meta) => {
    const resolved = sanitizeWorklistFilters(filters);
    if (!withProvenance) return resolved;
    return {
      filters: resolved,
      provenance: describeWorklistFilterSources({
        previousFilter: prev,
        detectedFilter: meta.detected || null,
        followUpDelta: meta.followUpDelta || null,
        resolvedFilters: resolved,
        mode: meta.mode || "fresh",
      }),
    };
  };

  // Pagination follow-ups win over fresh worklist intent ("show remaining encounters").
  if (prev) {
    const paginationOnly = detectWorklistPaginationFollowUp(prompt);
    if (paginationOnly) {
      const pageLimit = clampLimit(prev.limit, DEFAULT_LIMIT);
      const currentOffset = clampOffset(prev.offset);
      const delta = {
        keys: new Set(),
        pagination: paginationOnly.pagination,
        pageSize: paginationOnly.pageSize,
        remainingCount: null,
        atEnd: false,
      };
      if (paginationOnly.pagination === "remaining" && priorTotal != null) {
        const shownEnd = currentOffset + pageLimit;
        delta.remainingCount = Math.max(0, priorTotal - shownEnd);
        if (delta.remainingCount === 0) {
          // Already on the final page — keep the current window.
          delta.pagination = null;
          delta.atEnd = true;
          delta.keys.add("offset");
        }
      }
      if (delta.atEnd) {
        const kept = cloneWorklistFilters(prev);
        kept.offset = currentOffset;
        return finish(kept, { mode: "pagination", followUpDelta: delta });
      }
      return finish(applyWorklistFollowUpDelta(prev, delta), {
        mode: "pagination",
        followUpDelta: delta,
      });
    }
  }

  const detected = detectPracticeWorklistIntent(prompt);

  if (detected && prev) {
    return finish(mergeWorklistFilters(prev, detected), {
      mode: "merge",
      detected,
    });
  }
  if (detected) {
    return finish(detected, { mode: "fresh", detected });
  }

  if (prev) {
    const delta = detectWorklistFollowUpDelta(prompt);
    if (delta) {
      return finish(applyWorklistFollowUpDelta(prev, delta), {
        mode: "follow_up",
        followUpDelta: delta,
      });
    }
  }

  return withProvenance ? { filters: null, provenance: null } : null;
}

function buildFilterClauses(filters, clinicalContext) {
  const clauses = [
    "COALESCE(e.is_delete, false) = false",
    "l.practice_id = ?",
  ];
  const params = [clinicalContext.practiceId];

  // Patient-scoped worklists bind the trusted patient UUID at the SQL layer
  // (both list and COUNT share these clauses via fromSql).
  if (filters.patientId) {
    if (!isUuid(filters.patientId)) {
      throw new AuthorizationError(400, "Invalid patient ID");
    }
    clauses.push("e.patient_id = ?");
    params.push(String(filters.patientId));
  } else if (filters.patientScopeRequired) {
    throw new AuthorizationError(
      400,
      "Please select a patient first to view their encounter list.",
    );
  }

  if (filters.dos) {
    clauses.push("e.date_of_service::date = ?::date");
    params.push(filters.dos);
  } else if (filters.dateFrom && filters.dateTo) {
    clauses.push(
      "e.date_of_service::date BETWEEN ?::date AND ?::date",
    );
    params.push(filters.dateFrom, filters.dateTo);
  }

  if (filters.sidelist === SIDELIST_FILTER.ONLY) {
    clauses.push("e.is_sidelist = true");
  } else if (filters.sidelist === SIDELIST_FILTER.EXCLUDE) {
    clauses.push("COALESCE(e.is_sidelist, false) = false");
  }

  // Rounding List semantics for Seen / Unseen
  if (filters.seen === SEEN_FILTER.SEEN) {
    clauses.push(`LOWER(TRIM(COALESCE(e.visit_status, ''))) IN ('seen', 'completed')`);
  } else if (filters.seen === SEEN_FILTER.UNSEEN) {
    clauses.push(`(
      e.visit_status IS NULL
      OR LOWER(TRIM(e.visit_status)) NOT IN ('seen', 'completed')
    )`);
  }

  if (filters.assignment === ASSIGNMENT_FILTER.UNASSIGNED) {
    clauses.push("e.provider_id IS NULL");
  } else if (filters.assignment === ASSIGNMENT_FILTER.ASSIGNED) {
    clauses.push("e.provider_id IS NOT NULL");
  }

  if (filters.mineOnly) {
    if (!clinicalContext.actorId) {
      throw new AuthorizationError(
        401,
        "Your provider identity is required to filter encounters assigned to you.",
      );
    }
    clauses.push("(e.provider_id = ? OR e.resident_id = ?)");
    params.push(clinicalContext.actorId, clinicalContext.actorId);
  }

  // Assigned to another physician: provider set, and not the authenticated actor.
  // Compare stable user IDs — never LIKE display-name phrases such as "another physician".
  if (filters.otherPhysiciansOnly && !filters.mineOnly) {
    if (!clinicalContext.actorId) {
      throw new AuthorizationError(
        401,
        "Your provider identity is required to filter encounters assigned to other physicians.",
      );
    }
    clauses.push("e.provider_id IS NOT NULL");
    clauses.push("e.provider_id <> ?");
    clauses.push("(e.resident_id IS NULL OR e.resident_id <> ?)");
    params.push(clinicalContext.actorId, clinicalContext.actorId);
  }

  // Self-scope / other-physician scope already bind by actor ID —
  // do not also apply a physician-name LIKE (e.g. stale "me" / "another physician").
  if (
    filters.physicianName &&
    !filters.mineOnly &&
    !filters.otherPhysiciansOnly
  ) {
    clauses.push(`(
      LOWER(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')))
        LIKE ?
      OR LOWER(TRIM(COALESCE(u.last_name, ''))) LIKE ?
    )`);
    const like = `%${String(filters.physicianName).toLowerCase()}%`;
    params.push(like, like);
  }

  if (filters.providerId) {
    if (!isUuid(filters.providerId)) {
      throw new AuthorizationError(400, "Invalid provider ID");
    }
    clauses.push("e.provider_id = ?");
    params.push(filters.providerId);
  }

  if (filters.locationId) {
    if (!isUuid(filters.locationId)) {
      throw new AuthorizationError(400, "Invalid location ID");
    }
    clauses.push("e.location_id = ?");
    params.push(filters.locationId);
  } else if (Array.isArray(filters.locationIds) && filters.locationIds.length) {
    const ids = filters.locationIds.filter((id) => isUuid(id));
    if (!ids.length) {
      throw new AuthorizationError(400, "Invalid location ID");
    }
    clauses.push(`e.location_id IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  } else if (filters.locationName) {
    clauses.push("LOWER(l.location_name) LIKE ?");
    params.push(`%${String(filters.locationName).toLowerCase()}%`);
  }

  if (filters.search) {
    clauses.push(`(
      CONCAT_WS(' ', p.first_name, p.middle_name, p.last_name) ILIKE ?
      OR p.first_name ILIKE ?
      OR p.last_name ILIKE ?
      OR e.mrn ILIKE ?
      OR e.fin ILIKE ?
    )`);
    const like = `%${String(filters.search).trim()}%`;
    params.push(like, like, like, like, like);
  }

  // Note filters — distinct from encounter is_signed_notes
  switch (filters.noteFilter) {
    case NOTE_FILTER.SIGNED:
      clauses.push("e.is_signed_notes = true");
      break;
    case NOTE_FILTER.UNSIGNED:
      clauses.push(`(
        COALESCE(e.is_signed_notes, false) = false
        AND (
          NOT EXISTS (
            SELECT 1 FROM clinical_notes cnu
            WHERE cnu.encounter_id = e.id
              AND (cnu.source IS NULL OR cnu.source <> 'sticky_note')
          )
          OR EXISTS (
            SELECT 1 FROM clinical_notes cnu
            WHERE cnu.encounter_id = e.id
              AND (cnu.source IS NULL OR cnu.source <> 'sticky_note')
              AND cnu.status = 'Draft'
          )
        )
      )`);
      break;
    case NOTE_FILTER.PENDING:
      clauses.push(`(
        NOT EXISTS (
          SELECT 1 FROM clinical_notes cnp WHERE cnp.encounter_id = e.id
            AND (cnp.source IS NULL OR cnp.source <> 'sticky_note')
        )
        OR EXISTS (
          SELECT 1 FROM clinical_notes cnp
          WHERE cnp.encounter_id = e.id
            AND (cnp.source IS NULL OR cnp.source <> 'sticky_note')
            AND cnp.status = 'Draft'
        )
      )`);
      break;
    case NOTE_FILTER.NO_NOTE:
      clauses.push(`NOT EXISTS (
        SELECT 1 FROM clinical_notes cnn
        WHERE cnn.encounter_id = e.id
          AND (cnn.source IS NULL OR cnn.source <> 'sticky_note')
      )`);
      break;
    case NOTE_FILTER.FINAL:
      clauses.push(`EXISTS (
        SELECT 1 FROM clinical_notes cnf
        WHERE cnf.encounter_id = e.id AND cnf.status = 'Final'
      )`);
      break;
    default:
      break;
  }

  return { whereSql: clauses.join("\n        AND "), params };
}

async function assertLocationsInPractice(pool, practiceId, locationIds) {
  if (!locationIds?.length) return;
  const ids = locationIds.filter((id) => isUuid(id));
  if (ids.length !== locationIds.length) {
    throw new AuthorizationError(400, "Invalid location ID");
  }
  const [rows] = await pool.execute(
    `
      SELECT id
      FROM public.locations
      WHERE practice_id = ?
        AND id IN (${ids.map(() => "?").join(",")})
    `,
    [practiceId, ...ids],
  );
  if ((rows || []).length !== ids.length) {
    throw new AuthorizationError(403, "Location is not in the authorized practice");
  }
}

async function assertProviderInPractice(pool, practiceId, providerId) {
  if (!providerId) return;
  if (!isUuid(providerId)) {
    throw new AuthorizationError(400, "Invalid provider ID");
  }
  // Provider used on at least one encounter in this practice, or practice user access
  const [rows] = await pool.execute(
    `
      SELECT 1 AS ok
      FROM public.encounters e
      INNER JOIN public.locations l ON l.id = e.location_id
      WHERE e.provider_id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false
      LIMIT 1
    `,
    [providerId, practiceId],
  );
  if (!rows?.[0]) {
    // Soft: allow filter but it will return empty if no rows; still reject
    // cross-practice UUID fishing by requiring practice membership when possible
    const [access] = await pool.execute(
      `
        SELECT 1 AS ok
        FROM public.user_practice_access
        WHERE user_id = ? AND practice_id = ?
        LIMIT 1
      `,
      [providerId, practiceId],
    );
    if (!access?.[0]) {
      throw new AuthorizationError(404, "Provider not found in this practice");
    }
  }
}

function mapWorklistRow(row) {
  const patientName = [row.first_name, row.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  const dos = normalizeDateToYMD(row.date_of_service) || null;
  return {
    encounterId: row.encounter_id == null ? null : String(row.encounter_id),
    patientId: row.patient_id == null ? null : String(row.patient_id),
    patientName: patientName || null,
    mrn: row.mrn == null ? null : String(row.mrn),
    dateOfService: dos,
    dateOfServiceDisplay: dos ? formatDateForDisplay(dos) : null,
    visitStatus: row.visit_status == null ? null : String(row.visit_status),
    visitType: row.visit_type == null ? null : String(row.visit_type),
    providerId: row.provider_id == null ? null : String(row.provider_id),
    providerName: String(row.provider_name || "").trim() || null,
    locationId: row.location_id == null ? null : String(row.location_id),
    locationName: row.location_name == null ? null : String(row.location_name),
    isSidelist: Boolean(row.is_sidelist),
    notesSigned: row.is_signed_notes == null ? null : Boolean(row.is_signed_notes),
    noteStatus: row.note_status == null ? null : String(row.note_status),
  };
}

function describeFilters(filters) {
  const bits = [];
  if (filters.patientId || filters.patientScopeRequired) {
    bits.push("this patient");
  }
  if (filters.dos) bits.push(`date ${filters.dos}`);
  if (filters.seen === SEEN_FILTER.UNSEEN) bits.push("unseen");
  if (filters.seen === SEEN_FILTER.SEEN) bits.push("seen");
  if (filters.sidelist === SIDELIST_FILTER.ONLY) bits.push("sidelist");
  if (filters.assignment === ASSIGNMENT_FILTER.UNASSIGNED) bits.push("unassigned");
  if (filters.noteFilter && filters.noteFilter !== NOTE_FILTER.ANY) {
    bits.push(filters.noteFilter.replace(/_/g, " "));
  }
  if (filters.mineOnly) bits.push("assigned to you");
  if (filters.otherPhysiciansOnly && !filters.mineOnly) {
    bits.push("assigned to another physician");
  }
  if (
    filters.physicianName &&
    !filters.mineOnly &&
    !filters.otherPhysiciansOnly
  ) {
    bits.push(`physician ${filters.physicianName}`);
  }
  if (filters.locationName) bits.push(`location ${filters.locationName}`);
  if (filters.search) bits.push(`search "${filters.search}"`);
  return bits.length ? bits.join(", ") : "practice encounters";
}

function formatWorklistMessage({
  total,
  rows,
  filters,
  limit,
  offset,
}) {
  const filterLabel = describeFilters(filters);
  if (total === 0) {
    return [
      `Found 0 matching encounters (${filterLabel}).`,
      "No chart update was performed.",
    ].join("\n");
  }

  const safeOffset = Math.max(0, Number(offset) || 0);
  const shown = Array.isArray(rows) ? rows.length : 0;
  const start = shown === 0 ? 0 : safeOffset + 1;
  const end = safeOffset + shown;
  const remaining = Math.max(0, total - end);
  const pageSize = clampLimit(limit, DEFAULT_LIMIT);
  const isPaged = safeOffset > 0 || shown < total;

  const lines = [
    `Found ${total} matching encounter${total === 1 ? "" : "s"} (${filterLabel}).`,
  ];

  if (isPaged) {
    lines.push(`Showing ${start}–${end} of ${total}.`);
    lines.push(
      remaining > 0
        ? `Remaining: ${remaining}. Next page offset: ${end}.`
        : "Remaining: 0. End of results.",
    );
  }

  rows.forEach((row, i) => {
    const n = safeOffset + i + 1;
    const name = row.patientName || "Unknown patient";
    const mrn = row.mrn ? `MRN ${row.mrn}` : "MRN —";
    const dos = row.dateOfServiceDisplay || row.dateOfService || "—";
    const phys = row.providerName || "Unassigned";
    const status = row.visitStatus || "—";
    // Use em-dashes only — a "|" suffix makes the chat UI treat the line as
    // legacy pipe format and drop Patient/MRN/DOS when rendering cards.
    const side = row.isSidelist ? " — Sidelist" : "";
    const note =
      row.noteStatus != null
        ? ` — Note: ${row.noteStatus}`
        : row.notesSigned === true
          ? " — Notes signed"
          : row.notesSigned === false
            ? " — Notes unsigned"
            : "";
    lines.push(
      `${n}. ${name} (${mrn}) — DOS ${dos} — ${phys} — ${status}${side}${note}`,
    );
    lines.push(`   Encounter ID: ${row.encounterId}`);
  });

  if (remaining > 0) {
    lines.push(
      `Say "next page", "show more", "show remaining encounters", or "next ${pageSize}" to continue (offset ${end}).`,
    );
  } else if (safeOffset > 0) {
    lines.push('Say "previous page" to go back.');
  }

  if (isPaged) {
    lines.push(
      `Bulk actions (for example "assign to me") apply only to the ${shown} encounter ID(s) on this page, not all ${total} matches, unless you request a different scope.`,
    );
  }

  lines.push("No chart update was performed.");
  return lines.join("\n");
}

function formatSummaryMessage(summary, filters) {
  const filterLabel = describeFilters(filters);
  return [
    `Worklist summary (${filterLabel}):`,
    `• Total encounters: ${summary.total}`,
    `• Seen: ${summary.seen}`,
    `• Unseen: ${summary.unseen}`,
    `• Sidelist: ${summary.sidelist}`,
    `• Unassigned: ${summary.unassigned}`,
    `• Unsigned / pending notes: ${summary.pendingNotes}`,
    `• Signed notes (encounter flag): ${summary.signedNotes}`,
    "No chart update was performed.",
  ].join("\n");
}

const COLLECTION_TTL_MS =
  Number(process.env.WORKLIST_COLLECTION_TTL_MS) || 15 * 60 * 1000;

/**
 * Build a stable collection reference for bulk actions.
 * Does not execute bulk writes. Includes expiration for fail-closed reuse.
 */
function buildCollectionRef({
  filters,
  encounterIds,
  total,
  practiceId,
  contextEpoch = null,
  items = null,
}) {
  const createdAt = new Date();
  const ids = (encounterIds || []).map(String).filter(Boolean);
  const ref = {
    kind: "PRACTICE_WORKLIST",
    collectionId: `wl_${createdAt.getTime()}_${ids.length}_${String(practiceId).slice(0, 8)}`,
    practiceId: String(practiceId),
    filter: { ...filters },
    encounterIds: ids,
    total: Number(total) || 0,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + COLLECTION_TTL_MS).toISOString(),
  };
  if (contextEpoch != null) {
    ref.contextEpoch = Number(contextEpoch);
  }
  // Identity rows for named actions ("mark Jennifer Robinson as seen")
  if (Array.isArray(items) && items.length) {
    ref.items = items
      .map((row) => ({
        encounterId:
          row?.encounterId == null ? null : String(row.encounterId),
        patientId: row?.patientId == null ? null : String(row.patientId),
        patientName: row?.patientName || null,
        mrn: row?.mrn == null ? null : String(row.mrn),
        dateOfService: row?.dateOfService || null,
        visitStatus: row?.visitStatus || null,
      }))
      .filter((r) => r.encounterId);
  }
  return ref;
}

function isCollectionExpired(collectionRef, now = Date.now()) {
  if (!collectionRef?.expiresAt) return true;
  const exp = new Date(collectionRef.expiresAt).getTime();
  if (!Number.isFinite(exp)) return true;
  return exp < now;
}

/**
 * Validate a stored PRACTICE worklist collection against the active session.
 * Does not trust Gemini-supplied encounter IDs.
 */
function validateWorklistCollection({
  collectionRef,
  clinicalContext,
  sessionEpoch = null,
  expectedCollectionId = null,
} = {}) {
  if (!collectionRef || typeof collectionRef !== "object") {
    return { ok: false, reason: "missing", message: "No trusted worklist collection is available." };
  }
  if (collectionRef.kind !== "PRACTICE_WORKLIST") {
    return { ok: false, reason: "kind", message: "Worklist collection kind is invalid." };
  }
  if (!clinicalContext?.actorId || !clinicalContext?.practiceId) {
    return { ok: false, reason: "auth", message: "Practice authorization is required." };
  }
  if (String(collectionRef.practiceId) !== String(clinicalContext.practiceId)) {
    return { ok: false, reason: "practice", message: "Worklist collection practice does not match this session." };
  }
  if (isCollectionExpired(collectionRef)) {
    return { ok: false, reason: "expired", message: "Worklist collection expired. Please retrieve the worklist again." };
  }
  if (
    expectedCollectionId &&
    String(collectionRef.collectionId) !== String(expectedCollectionId)
  ) {
    return {
      ok: false,
      reason: "changed",
      message: "Worklist collection changed since preview. Please retrieve it again.",
    };
  }
  if (sessionEpoch != null && collectionRef.contextEpoch != null) {
    if (Number(collectionRef.contextEpoch) !== Number(sessionEpoch)) {
      return {
        ok: false,
        reason: "epoch",
        message: "Session context changed. Please retrieve the worklist again.",
      };
    }
  }
  const scopedPatientId = collectionRef.filter?.patientId || null;
  if (
    scopedPatientId &&
    clinicalContext.patientId &&
    String(scopedPatientId) !== String(clinicalContext.patientId)
  ) {
    return {
      ok: false,
      reason: "patient",
      message:
        "Worklist collection belongs to a different patient. Please retrieve the encounter list again.",
    };
  }
  const ids = Array.isArray(collectionRef.encounterIds)
    ? collectionRef.encounterIds.map(String).filter(Boolean)
    : [];
  if (!ids.length && Number(collectionRef.total) > 0) {
    return {
      ok: false,
      reason: "ids",
      message:
        "Worklist collection has a total but no trusted encounter IDs. Retrieve the list again before bulk actions.",
    };
  }
  return { ok: true, collectionRef: { ...collectionRef, encounterIds: ids } };
}

/**
 * Practice-scoped encounter worklist (read-only).
 */
async function getPracticeEncounterWorklist(
  pool,
  clinicalContext,
  rawFilters = {},
) {
  requirePracticeReadContext(clinicalContext);

  const filters = sanitizeWorklistFilters({
    kind: WORKLIST_KIND.ENCOUNTERS,
    dos: rawFilters.dos || null,
    dateFrom: rawFilters.dateFrom || null,
    dateTo: rawFilters.dateTo || null,
    seen: rawFilters.seen || SEEN_FILTER.ANY,
    sidelist: rawFilters.sidelist || SIDELIST_FILTER.ANY,
    assignment: rawFilters.assignment || ASSIGNMENT_FILTER.ANY,
    noteFilter: rawFilters.noteFilter || NOTE_FILTER.ANY,
    mineOnly: Boolean(rawFilters.mineOnly),
    otherPhysiciansOnly: Boolean(rawFilters.otherPhysiciansOnly),
    physicianName: rawFilters.physicianName || null,
    locationName: rawFilters.locationName || null,
    locationId: rawFilters.locationId || null,
    locationIds: rawFilters.locationIds || null,
    // Never trust LLM/client providerId for self / other-physician scopes
    providerId:
      Boolean(rawFilters.mineOnly) || Boolean(rawFilters.otherPhysiciansOnly)
        ? null
        : rawFilters.providerId || null,
    search: rawFilters.patientScopeRequired
      ? null
      : rawFilters.search || null,
    patientId: rawFilters.patientId || null,
    patientScopeRequired: Boolean(
      rawFilters.patientScopeRequired || rawFilters.patientId,
    ),
    limit: clampLimit(rawFilters.limit, DEFAULT_LIMIT),
    offset: clampOffset(rawFilters.offset),
    countOnly: Boolean(rawFilters.countOnly),
  });

  if (filters.locationId) {
    await assertLocationsInPractice(pool, clinicalContext.practiceId, [
      filters.locationId,
    ]);
  }
  if (filters.locationIds?.length) {
    await assertLocationsInPractice(
      pool,
      clinicalContext.practiceId,
      filters.locationIds,
    );
  }
  if (filters.providerId) {
    await assertProviderInPractice(
      pool,
      clinicalContext.practiceId,
      filters.providerId,
    );
  }

  const { whereSql, params } = buildFilterClauses(filters, clinicalContext);

  const fromSql = `
    FROM public.encounters e
    INNER JOIN public.locations l ON l.id = e.location_id
    LEFT JOIN public.patients p ON p.id = e.patient_id
    LEFT JOIN public.users u ON u.id = e.provider_id
    LEFT JOIN LATERAL (
      SELECT cn.status AS note_status
      FROM clinical_notes cn
      WHERE cn.encounter_id = e.id
        AND (cn.source IS NULL OR cn.source <> 'sticky_note')
      ORDER BY cn.updated_at DESC NULLS LAST
      LIMIT 1
    ) note_lat ON true
    WHERE ${whereSql}
  `;

  const [countRows] = await pool.execute(
    `SELECT COUNT(*)::int AS total ${fromSql}`,
    params,
  );
  const total = Number(countRows?.[0]?.total) || 0;

  if (filters.countOnly || filters.kind === WORKLIST_KIND.SUMMARY) {
    const [aggRows] = await pool.execute(
      `
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (
            WHERE COALESCE(e.is_sidelist, false) = false
              AND LOWER(TRIM(COALESCE(e.visit_status, ''))) IN ('seen', 'completed')
          )::int AS seen,
          COUNT(*) FILTER (
            WHERE COALESCE(e.is_sidelist, false) = false
              AND (
                e.visit_status IS NULL
                OR LOWER(TRIM(e.visit_status)) NOT IN ('seen', 'completed')
              )
          )::int AS unseen,
          COUNT(*) FILTER (WHERE e.is_sidelist = true)::int AS sidelist,
          COUNT(*) FILTER (
            WHERE e.provider_id IS NULL AND COALESCE(e.is_sidelist, false) = false
          )::int AS unassigned,
          COUNT(*) FILTER (WHERE e.is_signed_notes = true)::int AS signed_notes,
          COUNT(*) FILTER (
            WHERE COALESCE(e.is_signed_notes, false) = false
          )::int AS pending_notes
        ${fromSql}
      `,
      params,
    );
    const summary = {
      total: Number(aggRows?.[0]?.total) || 0,
      seen: Number(aggRows?.[0]?.seen) || 0,
      unseen: Number(aggRows?.[0]?.unseen) || 0,
      sidelist: Number(aggRows?.[0]?.sidelist) || 0,
      unassigned: Number(aggRows?.[0]?.unassigned) || 0,
      signedNotes: Number(aggRows?.[0]?.signed_notes) || 0,
      pendingNotes: Number(aggRows?.[0]?.pending_notes) || 0,
    };
    return {
      ok: true,
      via: "local_read",
      kind: WORKLIST_KIND.SUMMARY,
      filters,
      total: summary.total,
      summary,
      rows: [],
      collectionRef: buildCollectionRef({
        filters,
        encounterIds: [],
        total: summary.total,
        practiceId: clinicalContext.practiceId,
        contextEpoch: clinicalContext.epoch,
      }),
      message: formatSummaryMessage(summary, filters),
    };
  }

  const listParams = [...params, filters.limit, filters.offset];
  const [rowsRaw] = await pool.execute(
    `
      SELECT
        e.id AS encounter_id,
        e.patient_id,
        p.first_name,
        p.last_name,
        e.mrn,
        e.date_of_service,
        e.visit_status,
        e.visit_type,
        e.provider_id,
        e.is_sidelist,
        e.is_signed_notes,
        l.id AS location_id,
        l.location_name,
        note_lat.note_status,
        NULLIF(
          TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')),
          ''
        ) AS provider_name
      ${fromSql}
      ORDER BY
        e.date_of_service DESC NULLS LAST,
        e.created_at DESC NULLS LAST,
        e.id DESC
      LIMIT ?
      OFFSET ?
    `,
    listParams,
  );

  const rows = (rowsRaw || []).map(mapWorklistRow);
  const encounterIds = rows.map((r) => r.encounterId).filter(Boolean);

  return {
    ok: true,
    via: "local_read",
    kind: filters.kind,
    filters,
    total,
    limit: filters.limit,
    offset: filters.offset,
    rows,
    collectionRef: buildCollectionRef({
      filters,
      encounterIds,
      total,
      practiceId: clinicalContext.practiceId,
      contextEpoch: clinicalContext.epoch,
      items: rows,
    }),
    message: formatWorklistMessage({
      total,
      rows,
      filters,
      limit: filters.limit,
      offset: filters.offset,
    }),
  };
}

async function getPracticeWorklistSummary(pool, clinicalContext, rawFilters = {}) {
  return getPracticeEncounterWorklist(pool, clinicalContext, {
    ...rawFilters,
    countOnly: true,
    kind: WORKLIST_KIND.SUMMARY,
  });
}

module.exports = {
  WORKLIST_KIND,
  SEEN_FILTER,
  SIDELIST_FILTER,
  ASSIGNMENT_FILTER,
  NOTE_FILTER,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  DATE_DISPLAY_TIME_ZONE,
  COLLECTION_TTL_MS,
  clinicTodayYmd,
  shiftYmd,
  parseWorklistDateExpression,
  clampLimit,
  clampOffset,
  detectPracticeWorklistIntent,
  isPatientScopedEncounterListPrompt,
  detectWorklistFollowUpDelta,
  detectWorklistPaginationFollowUp,
  mergeWorklistFilters,
  resolveWorklistFilters,
  describeWorklistFilterSources,
  sanitizeWorklistFilters,
  buildFilterClauses,
  isOtherPhysicianToken,
  isOtherPhysiciansPhrase,
  describeFilters,
  formatWorklistMessage,
  formatSummaryMessage,
  buildCollectionRef,
  isCollectionExpired,
  validateWorklistCollection,
  getPracticeEncounterWorklist,
  getPracticeWorklistSummary,
  assertLocationsInPractice,
  assertProviderInPractice,
};
