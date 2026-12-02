// =====================================================
// Named patient → worklist encounter target resolution
// =====================================================
// Priority for actions like "mark Jennifer Robinson as seen":
// 1) Explicit UUID in the prompt
// 2) Exact match against stored worklist collection items / history cards
// 3) Sticky clinicalContext only when the request refers to the selected
//    patient/encounter (no conflicting named patient)
// Never invent IDs. Never silently keep sticky encounter for another name.

const {
  extractPatientQueryDeterministic,
  hasPatientSearchCriteria,
} = require("../../utils/patientSearch");
const { extractUuids, extractDates } = require("./encounterTargetResolver");
const { logInfo } = require("../../utils/safeLog");

function normalizeDosYmd(value) {
  const s = String(value || "").trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const slashIso = s.match(/^(\d{4})[\/.](\d{1,2})[\/.](\d{1,2})$/);
  if (slashIso) {
    return `${slashIso[1]}-${String(slashIso[2]).padStart(2, "0")}-${String(slashIso[3]).padStart(2, "0")}`;
  }
  const parsed = extractDates(s);
  return parsed[0] || null;
}

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

function normalizeNameKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9,\s'-]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split "Last, First" or "First Last" into comparable token sets.
 */
function nameTokenSets(raw) {
  const key = normalizeNameKey(raw);
  if (!key) return [];
  if (key.includes(",")) {
    const [last, first] = key.split(",").map((p) => p.trim()).filter(Boolean);
    if (last && first) return [[first, last], [last, first]];
    return [[last || first].filter(Boolean)];
  }
  const parts = key.split(" ").filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0];
    const last = parts.slice(1).join(" ");
    return [[first, last], [last, first], parts];
  }
  return [parts];
}

function namesMatch(a, b) {
  const setsA = nameTokenSets(a);
  const setsB = nameTokenSets(b);
  if (!setsA.length || !setsB.length) return false;
  for (const sa of setsA) {
    for (const sb of setsB) {
      if (sa.length >= 2 && sb.length >= 2) {
        const a0 = sa[0];
        const a1 = sa[sa.length - 1];
        const b0 = sb[0];
        const b1 = sb[sb.length - 1];
        if (
          (a0 === b0 && a1 === b1) ||
          (a0 === b1 && a1 === b0)
        ) {
          return true;
        }
      } else if (sa.length === 1 && sb.length >= 1) {
        if (sb.includes(sa[0])) return true;
      }
    }
  }
  // Exact normalized full-string equality
  return normalizeNameKey(a) === normalizeNameKey(b);
}

function mrnMatch(itemMrn, queryMrn) {
  if (!queryMrn) return false;
  const a = String(itemMrn || "").trim().toLowerCase();
  const b = String(queryMrn || "").trim().toLowerCase();
  return Boolean(a && b && a === b);
}

/**
 * Compact identity rows stored on worklist collectionRef (session metadata).
 */
function compactWorklistItems(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      encounterId:
        row?.encounterId == null && row?.encounter_id == null
          ? null
          : String(row.encounterId || row.encounter_id),
      patientId:
        row?.patientId == null && row?.patient_id == null
          ? null
          : String(row.patientId || row.patient_id),
      patientName: row?.patientName || row?.patient_name || null,
      mrn: row?.mrn == null ? null : String(row.mrn),
      dateOfService:
        row?.dateOfService ||
        row?.date_of_service ||
        null,
      visitStatus: row?.visitStatus || row?.visit_status || null,
    }))
    .filter((r) => r.encounterId);
}

/**
 * Parse worklist cards from recent assistant history as fallback when
 * collectionRef.items is missing (legacy sessions).
 */
function parseWorklistItemsFromHistory(history = []) {
  const items = [];
  const list = Array.isArray(history) ? history : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || msg.role !== "assistant") continue;
    const content = String(msg.content || "");
    if (!/Encounter ID:/i.test(content)) continue;

    const lines = content.split(/\r?\n/);
    let pending = null;
    for (const line of lines) {
      const header = line.match(
        /^\s*\d+\.\s+(.+?)\s+\((?:MRN\s+([^)]+)|MRN\s*—)\)/i,
      );
      if (header) {
        pending = {
          patientName: String(header[1] || "").trim(),
          mrn:
            header[2] && header[2] !== "—"
              ? String(header[2]).trim()
              : null,
          encounterId: null,
          patientId: null,
          dateOfService: null,
          visitStatus: null,
        };
        const dos = line.match(/\bDOS\s+(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/i);
        if (dos) pending.dateOfService = dos[1];
        const statusBits = line.split("—").map((s) => s.trim());
        if (statusBits.length >= 4) {
          pending.visitStatus = statusBits[statusBits.length - 1]
            .replace(/\s*—\s*Sidelist.*/i, "")
            .replace(/\s*—\s*Note:.*/i, "")
            .trim();
        }
        continue;
      }
      const idLine = line.match(/Encounter ID:\s*([0-9a-f-]{36})/i);
      if (idLine && pending) {
        pending.encounterId = idLine[1];
        items.push(pending);
        pending = null;
      }
    }
    if (items.length) break;
  }
  return items.filter((i) => i.encounterId);
}

function collectionItems(collectionRef) {
  if (Array.isArray(collectionRef?.items) && collectionRef.items.length) {
    return compactWorklistItems(collectionRef.items);
  }
  return [];
}

/**
 * Match a name/MRN query against worklist identity items.
 * @returns {{ status: 'unique'|'ambiguous'|'none', matches: array, query: object }}
 */
function matchNamedPatientInWorklistItems(items, query = {}) {
  const list = Array.isArray(items) ? items : [];
  const name = query.name || query.patientName || null;
  const mrn = query.mrn || null;
  const dos = normalizeDosYmd(query.dos || query.dateOfService || null);
  if (!name && !mrn) {
    return { status: "none", matches: [], query };
  }

  let matches = list.filter((item) => {
    if (mrn && mrnMatch(item.mrn, mrn)) return true;
    if (name && namesMatch(item.patientName, name)) return true;
    return false;
  });

  // Patient + DOS → prefer the unique same-day encounter (never latest fallback)
  if (dos && matches.length) {
    const sameDay = matches.filter(
      (item) => normalizeDosYmd(item.dateOfService) === dos,
    );
    if (sameDay.length === 1) {
      return {
        status: "unique",
        match: sameDay[0],
        matches: sameDay,
        query: { ...query, dos },
      };
    }
    if (sameDay.length > 1) {
      return {
        status: "ambiguous",
        matches: sameDay,
        query: { ...query, dos },
      };
    }
    // Named patient found but no encounter on that DOS
    return {
      status: "none",
      matches: [],
      query: { ...query, dos },
      reason: "no_encounter_on_dos",
    };
  }

  if (!matches.length) return { status: "none", matches: [], query };

  const uniqueEncounterIds = [
    ...new Set(matches.map((m) => String(m.encounterId))),
  ];
  if (uniqueEncounterIds.length === 1) {
    return { status: "unique", match: matches[0], matches, query };
  }

  // Same patient, multiple encounters in the collection
  const uniquePatients = [
    ...new Set(matches.map((m) => String(m.patientId || m.patientName || ""))),
  ];
  if (uniquePatients.length === 1) {
    return { status: "ambiguous", matches, query };
  }
  return { status: "ambiguous", matches, query };
}

/**
 * Resolve named mark-seen / workflow target against stored worklist.
 *
 * @returns {{
 *   status: 'explicit_uuid'|'worklist_unique'|'worklist_ambiguous'|'no_named_query'|'not_in_worklist',
 *   encounterId?: string|null,
 *   patientId?: string|null,
 *   match?: object,
 *   matches?: array,
 *   extracted?: object,
 * }}
 */
function resolveNamedWorklistTarget({
  prompt,
  history = [],
  collectionRef = null,
  clinicalContext = null,
} = {}) {
  const text = String(prompt || "");
  const uuids = extractUuids(text);
  if (uuids.length === 1) {
    return {
      status: "explicit_uuid",
      encounterId: uuids[0],
      patientId: null,
      extracted: { encounterId: uuids[0] },
    };
  }
  if (uuids.length > 1) {
    return {
      status: "worklist_ambiguous",
      encounterId: null,
      matches: uuids.map((id) => ({ encounterId: id })),
      extracted: {},
    };
  }

  const extracted = extractPatientQueryDeterministic(text);
  if (!hasPatientSearchCriteria(extracted)) {
    return {
      status: "no_named_query",
      encounterId: null,
      extracted,
    };
  }

  // Attach DOS from prompt when present (patient + DOS → unique encounter)
  const promptDates = extractDates(text);
  if (promptDates.length === 1) {
    extracted.dos = promptDates[0];
  }

  const items = [
    ...collectionItems(collectionRef),
    ...parseWorklistItemsFromHistory(history),
  ];
  // Dedupe by encounterId (collection preferred)
  const byId = new Map();
  for (const item of items) {
    if (!byId.has(item.encounterId)) byId.set(item.encounterId, item);
  }
  const deduped = [...byId.values()];

  const matched = matchNamedPatientInWorklistItems(deduped, extracted);

  logInfo("target.named_worklist.resolve", {
    hasCollection: Boolean(collectionRef?.collectionId),
    collectionId: collectionRef?.collectionId || null,
    itemCount: deduped.length,
    extractedName: extracted.name || null,
    extractedMrn: extracted.mrn ? "[redacted]" : null,
    activePatientId: clinicalContext?.patientId || null,
    activeEncounterId: clinicalContext?.encounterId || null,
    matchStatus: matched.status,
    matchedEncounterId:
      matched.status === "unique" ? matched.match?.encounterId : null,
    matchedPatientId:
      matched.status === "unique" ? matched.match?.patientId : null,
  });

  if (matched.status === "unique") {
    return {
      status: "worklist_unique",
      encounterId: matched.match.encounterId,
      patientId: matched.match.patientId || null,
      match: matched.match,
      matches: matched.matches,
      extracted,
    };
  }
  if (matched.status === "ambiguous") {
    return {
      status: "worklist_ambiguous",
      encounterId: null,
      matches: matched.matches,
      extracted,
    };
  }
  return {
    status: "not_in_worklist",
    encounterId: null,
    extracted,
    matches: [],
  };
}

/**
 * True when the prompt names a patient that conflicts with sticky context.
 * Used to block context_encounter / latest fallback.
 */
function namedPatientConflictsWithContext(prompt, clinicalContext) {
  const extracted = extractPatientQueryDeterministic(prompt);
  if (!hasPatientSearchCriteria(extracted)) return false;
  if (!clinicalContext?.patientId && !clinicalContext?.encounterId) {
    return false;
  }
  // Without worklist identity for the sticky patient, a named query is a
  // conflict signal — do not apply sticky encounter.
  return Boolean(extracted.name || extracted.mrn);
}

function formatAmbiguousWorklistAsk(matches = [], extracted = {}) {
  const label = extracted.name || extracted.mrn || "that patient";
  const lines = [
    `I found more than one encounter for ${label} in the current worklist. Which should I use?`,
  ];
  matches.slice(0, 12).forEach((m, i) => {
    lines.push(
      `${i + 1}. ${m.patientName || "Patient"} (MRN ${m.mrn || "—"}) — DOS ${m.dateOfService || "—"} — ${m.visitStatus || "—"}`,
    );
    lines.push(`   Encounter ID: ${m.encounterId}`);
  });
  lines.push('Reply with the Encounter ID or the list number (e.g. "1").');
  return lines.join("\n");
}

module.exports = {
  normalizeNameKey,
  namesMatch,
  compactWorklistItems,
  parseWorklistItemsFromHistory,
  matchNamedPatientInWorklistItems,
  resolveNamedWorklistTarget,
  namedPatientConflictsWithContext,
  formatAmbiguousWorklistAsk,
  UUID_RE,
};
