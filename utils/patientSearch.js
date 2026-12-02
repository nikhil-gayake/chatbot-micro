// =====================================================
// PATIENT SEARCH UTILS
// =====================================================
// Patient query parsing and DB search extracted from aiController.js.
// Search is always practice-scoped via encounters → locations.practice_id.

const { runChatEngine } = require("../services/aiChatEngine");
const { AuthorizationError } = require("../services/authorizationService");

const SEARCH_RESULT_LIMIT = 50;

// =====================================================
// SAFE JSON PARSE
// =====================================================

function safeParseJSON(text) {
  if (!text) return {};

  try {
    const cleaned = text
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return {};

    return JSON.parse(match[0]);
  } catch {
    return {};
  }
}

// =====================================================
// EXTRACT PATIENT QUERY
// =====================================================

const ACTION_NAME_STOPWORDS = new Set(
  [
    "sign",
    "note",
    "notes",
    "today",
    "tomorrow",
    "yesterday",
    "encounter",
    "encounters",
    "patient",
    "patients",
    "please",
    "show",
    "list",
    "mark",
    "seen",
    "unseen",
    "assign",
    "assigned",
    "physician",
    "provider",
    "doctor",
    "rounding",
    "selected",
    "select",
    "this",
    "that",
    "name",
    "named",
    "give",
    "provide",
    "dos",
    "mrn",
    "dob",
    "fin",
    "csn",
    "visit",
  ].map((s) => s.toLowerCase()),
);

/**
 * Deterministic patient identity from chat prompts (no LLM).
 * Supports "Last, First" (e.g. Wright, Samuel) and simple MRN/UUID tokens.
 */
function extractPatientQueryDeterministic(message) {
  const text = String(message || "").trim();
  if (!text) return {};

  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      text,
    )
  ) {
    return { patientId: text };
  }

  const lastFirst = text.match(
    /\b([A-Za-z][A-Za-z'\-]{1,40}),\s*([A-Za-z][A-Za-z'\-]{1,40})\b/,
  );
  if (lastFirst) {
    const last = lastFirst[1].trim();
    const first = lastFirst[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase())
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  // "Select patient name Matthew Clark" / "select patient Matthew Clark"
  const selectPatientName = text.match(
    /\bselect\s+patient(?:\s+name)?\s+([A-Za-z][A-Za-z'\-]{1,40})\s+([A-Za-z][A-Za-z'\-]{1,40})\b/i,
  );
  if (selectPatientName) {
    const first = selectPatientName[1].trim();
    const last = selectPatientName[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase()) &&
      first.toLowerCase() !== "name"
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  // "patient name Matthew Clark" / "patient named Matthew Clark"
  const patientNamePhrase = text.match(
    /\bpatient\s+(?:name|named)\s+([A-Za-z][A-Za-z'\-]{1,40})\s+([A-Za-z][A-Za-z'\-]{1,40})\b/i,
  );
  if (patientNamePhrase) {
    const first = patientNamePhrase[1].trim();
    const last = patientNamePhrase[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase())
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  // "patient WALTER LASHAR" / "Patient Walter Lashar DOS 2026-12-03"
  // Explicit patient selection — not "Patient Name:" labels inside clinical pastes
  // (those use a colon after Name and are handled only as identity hints elsewhere).
  const patientFirstLast = text.match(
    /\bpatient\s+([A-Za-z][A-Za-z'\-]{1,40})\s+([A-Za-z][A-Za-z'\-]{1,40})\b/i,
  );
  if (patientFirstLast) {
    const first = patientFirstLast[1].trim();
    const last = patientFirstLast[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase()) &&
      first.toLowerCase() !== "name" &&
      last.toLowerCase() !== "name"
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  // "mark Jennifer Robinson as seen" / "Can you mark Jennifer Robinson as seen?"
  const markFirstLast = text.match(
    /\b(?:mark|unseen|seen)\s+([A-Za-z][A-Za-z'\-]{1,40})\s+([A-Za-z][A-Za-z'\-]{1,40})\s+(?:as\s+)?(?:un)?seen\b/i,
  );
  if (markFirstLast) {
    const first = markFirstLast[1].trim();
    const last = markFirstLast[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase())
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  // "Give me MRN for Matthew Clark" / "MRN for Jennifer Robinson"
  const identityForName = text.match(
    /\b(?:mrn|dob|date of birth|age|name)\s+for\s+([A-Za-z][A-Za-z'\-]{1,40})\s+([A-Za-z][A-Za-z'\-]{1,40})\b/i,
  );
  if (identityForName) {
    const first = identityForName[1].trim();
    const last = identityForName[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase())
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  // Broader "First Last" near mark/for — avoid "patient name …" (handled above)
  const firstLastNearAction = text.match(
    /\b(?:mark|for)\s+([A-Za-z][A-Za-z'\-]{1,40})\s+([A-Za-z][A-Za-z'\-]{1,40})\b/i,
  );
  if (firstLastNearAction) {
    const first = firstLastNearAction[1].trim();
    const last = firstLastNearAction[2].trim();
    if (
      !ACTION_NAME_STOPWORDS.has(first.toLowerCase()) &&
      !ACTION_NAME_STOPWORDS.has(last.toLowerCase())
    ) {
      return { name: `${last}, ${first}` };
    }
  }

  const mrn = text.match(/\bmrn\s*[:#]?\s*([A-Za-z0-9_-]{2,})\b/i);
  if (mrn) {
    return { mrn: mrn[1] };
  }

  return {};
}

function hasPatientSearchCriteria(query) {
  return !!(query?.patientId || query?.mrn || query?.name || query?.dob);
}

async function extractPatientQuery(message) {
  const deterministic = extractPatientQueryDeterministic(message);
  if (hasPatientSearchCriteria(deterministic)) {
    return deterministic;
  }

  // Tests / offline: do not call the model when Gemini intent is disabled
  if (process.env.INTENT_USE_GEMINI === "0") {
    return {};
  }

  const prompt = `

Extract patient search details from user query.

Return ONLY valid JSON.

{
  "name": "",
  "dob": "",
  "mrn": "",
  "patientId": ""
}

Rules:
- Extract full patient name if present
- Extract DOB in YYYY-MM-DD format
- Extract MRN if present
- Extract UUID patientId if present
- If missing return empty string

User Query:
"${message}"

`;

  const response = await runChatEngine(prompt);
  return safeParseJSON(response);
}

/**
 * Practice-scoped named-patient resolution for clinical actions.
 * Never auto-picks when multiple matches exist.
 */
async function resolveNamedPatientFromPrompt(pool, prompt, practiceId) {
  const extracted = await extractPatientQuery(prompt);
  if (!hasPatientSearchCriteria(extracted)) {
    return { status: "no_query", extracted };
  }
  const results = await findPatients(pool, extracted, practiceId);
  if (!results.length) {
    return { status: "not_found", extracted, results: [] };
  }
  if (results.length > 1) {
    return { status: "ambiguous", extracted, results };
  }
  return { status: "unique", extracted, patient: results[0], results };
}

// =====================================================
// FIND PATIENTS (practice-scoped)
// =====================================================

async function findPatients(pool, query, practiceId) {
  if (!practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }

  const conditions = [
    `l.practice_id = ?`,
    `COALESCE(e.is_delete, false) = false`,
  ];
  const params = [practiceId];

  // PATIENT ID
  if (query.patientId) {
    conditions.push(`p.id = ?`);
    params.push(query.patientId);
  }

  // MRN
  if (query.mrn) {
    conditions.push(`CAST(e.mrn AS TEXT) ILIKE ?`);
    params.push(`%${query.mrn}%`);
  }

  // NAME
  if (query.name) {
    // Handle "Last, First" format (e.g. "Corbett, Andy") or plain "First Last"
    const rawName = query.name.trim();
    let nameParts = [];

    if (rawName.includes(",")) {
      // "Corbett, Andy" → ["Corbett", "Andy"]
      nameParts = rawName
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
    } else {
      // "Andy Corbett" → ["Andy", "Corbett"]
      nameParts = rawName.split(/\s+/).filter(Boolean);
    }

    if (nameParts.length >= 2) {
      // Each part must match either first_name or last_name
      const nameConditions = nameParts.map(() => `
        (
          LOWER(COALESCE(p.first_name, '')) ILIKE LOWER(?)
          OR
          LOWER(COALESCE(p.last_name, '')) ILIKE LOWER(?)
        )
      `);
      conditions.push(`(${nameConditions.join(" AND ")})`);
      nameParts.forEach((part) => {
        params.push(`%${part}%`);
        params.push(`%${part}%`);
      });
    } else {
      // Single word — check both first and last name
      conditions.push(`
        (
          LOWER(COALESCE(p.first_name, '')) ILIKE LOWER(?)
          OR
          LOWER(COALESCE(p.last_name, '')) ILIKE LOWER(?)
          OR
          LOWER(COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')) ILIKE LOWER(?)
        )
      `);
      params.push(`%${rawName}%`, `%${rawName}%`, `%${rawName}%`);
    }
  }

  // DOB
  if (query.dob) {
    conditions.push(`DATE(p.dob) = DATE(?)`);
    params.push(query.dob);
  }

  // Only practice filter + no search criteria → do not dump directory
  const hasSearchCriteria = !!(
    query.patientId ||
    query.mrn ||
    query.name ||
    query.dob
  );

  if (!hasSearchCriteria) {
    return [];
  }

  params.push(SEARCH_RESULT_LIMIT);

  const sql = `

    SELECT DISTINCT ON (p.id)

      p.id as patient_id,

      e.mrn,

      p.first_name,

      p.last_name,

      p.dob,

      p.gender,

      p.patient_type

    FROM public.patients p

    INNER JOIN public.encounters e
      ON e.patient_id = p.id

    INNER JOIN public.locations l
      ON l.id = e.location_id

    WHERE ${conditions.join(" AND ")}

    ORDER BY p.id, e.date_of_service DESC NULLS LAST

    LIMIT ?

  `;

  const [rows] = await pool.execute(sql, params);
  return rows;
}

module.exports = {
  safeParseJSON,
  extractPatientQuery,
  extractPatientQueryDeterministic,
  hasPatientSearchCriteria,
  resolveNamedPatientFromPrompt,
  findPatients,
  SEARCH_RESULT_LIMIT,
  ACTION_NAME_STOPWORDS,
};
