// =====================================================
// PATIENT FETCH
// =====================================================
// Full patient data fetcher extracted from aiController.js.
// Clinical rows are scoped to an authorized practice via
// encounters → locations.practice_id.

const { formatDateForDisplay } = require("./patientUtils");

// Not copied by object spread or JSON, so a Redis round-trip drops it.
const LOADED_FROM_DATABASE = Symbol("loadedFromDatabase");
const {
  AuthorizationError,
  assertPatientInPractice,
} = require("../services/authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");

// ── Normalize a raw DB date value to a plain "YYYY-MM-DD" string.
// The pg driver returns DATE columns as JS Date objects (UTC midnight),
// which causes off-by-one day shifts in US timezones.
// We extract the UTC date parts directly so no timezone conversion occurs.
function normalizeDateField(value) {
  if (!value) return value;
  // Already a plain YYYY-MM-DD string — return as-is
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  // JS Date object (from pg driver) — use UTC getters to read the stored date
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return value;
  const yyyy = d.getUTCFullYear();
  const mm   = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd   = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// =====================================================
// FETCH FULL PATIENT DATA (practice-scoped)
// =====================================================
// Caller MUST have already verified practice membership and
// assertPatientInPractice(patientId, practiceId).

async function fetchFullPatientData(pool, patientId, practiceId) {
  if (!practiceId) {
    throw new Error("practiceId is required for patient chart retrieval");
  }

  // PATIENT demographics (only after authz gate in controller)
  const [patients] = await pool.execute(
    `
      SELECT *
      FROM public.patients
      WHERE id = ?
      LIMIT 1
    `,
    [patientId],
  );

  const patient = patients[0] || {};

  // Normalize all date fields on the patient row so downstream code
  // (JSON.stringify into AI prompts, formatDateForDisplay, etc.) always
  // sees a plain "YYYY-MM-DD" string — never a JS Date / UTC timestamp.
  if (patient.dob)             patient.dob             = normalizeDateField(patient.dob);
  if (patient.created_at)      patient.created_at      = normalizeDateField(patient.created_at);
  if (patient.updated_at)      patient.updated_at      = normalizeDateField(patient.updated_at);

  // ENCOUNTERS — authorized practice only
  const [encounters] = await pool.execute(
    `
      SELECT
        e.*,
        l.location_name,
        l.location_code
      FROM public.encounters e
      INNER JOIN public.locations l
        ON l.id = e.location_id
      WHERE e.patient_id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false
      ORDER BY e.date_of_service DESC
    `,
    [patientId, practiceId],
  );

  // Normalize date fields on each encounter
  encounters.forEach((e) => {
    if (e.date_of_service) e.date_of_service = normalizeDateField(e.date_of_service);
    if (e.admit_date)      e.admit_date      = normalizeDateField(e.admit_date);
    if (e.created_at)      e.created_at      = normalizeDateField(e.created_at);
    if (e.updated_at)      e.updated_at      = normalizeDateField(e.updated_at);
  });

  // Align chart PATIENT.mrn with worklist (encounters.mrn) when patients.mrn is blank
  if (!String(patient.mrn || "").trim()) {
    const fromEncounter = (encounters || []).find(
      (e) => String(e.mrn || "").trim() !== "",
    );
    if (fromEncounter) patient.mrn = String(fromEncounter.mrn).trim();
  }

  // NOTES + TRANSCRIPTS — same practice-scoped encounters only
  const [notes] = await pool.execute(
    `
      SELECT

        e.id as encounter_id,

        e.date_of_service,

        ts.id as transcription_id,

        ts.summarized_text,

        ts.raw_transcript,

        l.location_name,

        l.location_code

      FROM public.encounters e

      INNER JOIN public.locations l
        ON l.id = e.location_id

      LEFT JOIN public.clinical_notes cn
        ON cn.encounter_id = e.id

      LEFT JOIN LATERAL (
        SELECT *
        FROM public.transcription_sessions ts
        WHERE ts.note_id = cn.id
        ORDER BY ts.ended_at DESC NULLS LAST,
                 ts.started_at DESC NULLS LAST
        LIMIT 1
      ) ts ON true

      WHERE e.patient_id = ?
        AND l.practice_id = ?
        AND COALESCE(e.is_delete, false) = false

      ORDER BY e.date_of_service DESC
    `,
    [patientId, practiceId],
  );

  // Normalize date fields on each note row
  notes.forEach((n) => {
    if (n.date_of_service) n.date_of_service = normalizeDateField(n.date_of_service);
  });

  // COMPRESSED SUMMARY
  const compressedSummary = notes
    .map(
      (n, index) => `

==================================================
VISIT ${index + 1}
==================================================

Date:
${formatDateForDisplay(n.date_of_service)}

Location:
${n.location_name || "Not documented"}


Clinical Summary:
${
  String(n.summarized_text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/patient demographics/gi, "")
    .replace(/name:.*?(?=\n|$)/gi, "")
    .replace(/dob:.*?(?=\n|$)/gi, "")
    .replace(/mrn:.*?(?=\n|$)/gi, "")
    .replace(/fin:.*?(?=\n|$)/gi, "")
    .replace(/patient:.*?(?=\n|$)/gi, "")
    .replace(/sex:.*?(?=\n|$)/gi, "")
    .replace(/gender:.*?(?=\n|$)/gi, "")
    .replace(/age:.*?(?=\n|$)/gi, "")
    .replace(/\s+/g, " ")
    .trim() || "No summarized note"
}



Transcript Preview:
${String(n.raw_transcript || "")
  .replace(/\s+/g, " ")
  .slice(0, 4000)}

`,
    )
    .join("\n");

  // RAW TRANSCRIPTS
  const transcripts = notes
    .filter((n) => n.raw_transcript)
    .map((n, index) => ({
      visit: index + 1,
      encounterId: n.encounter_id,
      date: n.date_of_service,
      dateDisplay: formatDateForDisplay(n.date_of_service),
      location: n.location_name || "",
      transcript: n.raw_transcript,
    }));

  const chart = {
    patient,
    encounters,
    notes,
    compressedSummary,
    transcripts,
    practiceId,
    createdAt: new Date().toISOString(),
  };
  return markChartLoadedFromDatabase(chart);
}

function markChartLoadedFromDatabase(chart) {
  if (!chart || typeof chart !== "object") return chart;
  Object.defineProperty(chart, LOADED_FROM_DATABASE, {
    value: true,
    enumerable: false,
  });
  return chart;
}

function chartWasLoadedFromDatabase(chart) {
  return Boolean(chart && chart[LOADED_FROM_DATABASE] === true);
}

/**
 * True only when this server-built chart is for the authorized patient and practice.
 * Client payloads are never passed here.
 */
function chartMatchesAuthorizedContext(chart, context) {
  if (!chart || typeof chart !== "object" || !context) return false;
  if (!context.practiceId || !context.patientId || !context.actorId) return false;
  if (String(chart.practiceId || "") !== String(context.practiceId)) return false;
  const chartPatientId = chart.patient?.id || chart.patient?.patient_id || null;
  if (!chartPatientId || String(chartPatientId) !== String(context.patientId)) return false;
  return true;
}

/** Chart loaded from SQL in this process for this authorized context. Redis copies are not reused for fingerprints. */
function reusableDatabaseChart(chart, context) {
  if (!chartWasLoadedFromDatabase(chart)) return null;
  if (!chartMatchesAuthorizedContext(chart, context)) return null;
  return chart;
}

/**
 * One authorized identity read for the demographics fast path.
 * MRN source of truth matches Rounding List / worklist: prefer patients.mrn,
 * else the practice-scoped encounter MRN (selected encounter first, else latest).
 * Caller must already hold a trusted ClinicalContext. Ownership is checked
 * again unless the caller just ran authorizePatientInContext for this same
 * patient and practice (recheckOwnership: false).
 *
 * @returns {Promise<object|null>}
 */
async function readAuthorizedPatientDemographics(pool, clinicalContext, options = {}) {
  if (!hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
  if (options.recheckOwnership !== false) {
    await assertPatientInPractice(
      pool,
      clinicalContext.patientId,
      clinicalContext.practiceId,
    );
  }
  const encounterId =
    clinicalContext.encounterId == null || clinicalContext.encounterId === ""
      ? null
      : String(clinicalContext.encounterId);
  const [rows] = await pool.execute(
    `
      SELECT
        p.id,
        p.first_name,
        p.last_name,
        p.dob,
        p.gender,
        COALESCE(
          NULLIF(TRIM(CAST(p.mrn AS TEXT)), ''),
          (
            SELECT NULLIF(TRIM(CAST(e.mrn AS TEXT)), '')
            FROM public.encounters e
            INNER JOIN public.locations l ON l.id = e.location_id
            WHERE e.patient_id = p.id
              AND l.practice_id = ?
              AND COALESCE(e.is_delete, false) = false
              AND e.mrn IS NOT NULL
              AND TRIM(CAST(e.mrn AS TEXT)) <> ''
            ORDER BY
              CASE WHEN ?::uuid IS NOT NULL AND e.id = ?::uuid THEN 0 ELSE 1 END,
              e.date_of_service DESC NULLS LAST,
              e.created_at DESC NULLS LAST
            LIMIT 1
          )
        ) AS mrn
      FROM public.patients p
      WHERE p.id = ?
      LIMIT 1
    `,
    [
      clinicalContext.practiceId,
      encounterId,
      encounterId,
      clinicalContext.patientId,
    ],
  );
  return rows?.[0] || null;
}

module.exports = {
  fetchFullPatientData,
  readAuthorizedPatientDemographics,
  markChartLoadedFromDatabase,
  chartWasLoadedFromDatabase,
  chartMatchesAuthorizedContext,
  reusableDatabaseChart,
};
