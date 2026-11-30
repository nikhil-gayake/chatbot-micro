// =====================================================
// PATIENT UTILS
// =====================================================
// Date/demographic helpers extracted from aiController.js

const DATE_DISPLAY_TIME_ZONE =
  process.env.DATE_DISPLAY_TIME_ZONE || "America/New_York";

// =====================================================
// NORMALIZE DATE TO YYYY-MM-DD
// =====================================================

function normalizeDateToYMD(value) {
  if (!value) return "";

  // Already a plain YYYY-MM-DD string — return as-is (no timezone shift)
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }

  // JS Date object from PostgreSQL driver — extract local calendar date
  // by using Intl to avoid UTC-shift (e.g. 1980-06-02T00:00:00Z → Jun 01 in EST)
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DATE_DISPLAY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

// =====================================================
// FORMAT DATE FOR DISPLAY
// =====================================================

function formatDateForDisplay(value) {
  if (!value) return "";
  const raw = String(value);

  // Plain YYYY-MM-DD string — return as-is, no conversion needed
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    return raw.trim();
  }

  // JS Date object or timestamp string — convert via timezone-aware Intl
  // to prevent UTC-midnight shift (e.g. 1980-06-02T00:00:00Z → Jun 01 in EST)
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return raw;
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DATE_DISPLAY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const byType = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );

  return `${byType.year}-${byType.month}-${byType.day}`;
}

// =====================================================
// CALCULATE AGE
// =====================================================

const DOB_MONTHS = Object.freeze([
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]);

/**
 * Calendar date in the clinic display timezone. Used as "today" for age.
 * Date of birth stays a stored YYYY-MM-DD string and is never passed through here.
 */
function calendarDateYmd(date = new Date(), timeZone = DATE_DISPLAY_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

/** "June 7, 1993" from a YYYY-MM-DD string. No Date conversion, so no timezone shift. */
function formatDobLong(ymd) {
  const match = String(ymd || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  const month = DOB_MONTHS[Number(match[2]) - 1];
  if (!month) return "";
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

function calculateAge(dobYmd, asOfYmd) {
  if (!dobYmd || !asOfYmd) return "";

  const dobMatch = dobYmd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const asOfMatch = asOfYmd.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (!dobMatch || !asOfMatch) return "";

  const [, birthYear, birthMonth, birthDay] = dobMatch.map(Number);
  const [, asOfYear, asOfMonth, asOfDay] = asOfMatch.map(Number);

  let age = asOfYear - birthYear;

  if (
    asOfMonth < birthMonth ||
    (asOfMonth === birthMonth && asOfDay < birthDay)
  ) {
    age -= 1;
  }

  return age >= 0 ? age : "";
}

// =====================================================
// EXTRACT REQUESTED DATE FROM PROMPT
// =====================================================

function extractRequestedDate(prompt) {
  const isoMatch = prompt.match(/\b\d{4}-\d{1,2}-\d{1,2}\b/);
  if (isoMatch) {
    return normalizeDateToYMD(isoMatch[0]);
  }

  const slashMatch = prompt.match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/);
  if (slashMatch) {
    return normalizeDateToYMD(slashMatch[0]);
  }

  const monthMatch = prompt.match(
    /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}\b/i,
  );
  if (monthMatch) {
    return normalizeDateToYMD(monthMatch[0]);
  }

  return "";
}

// =====================================================
// BUILD AUTHORITATIVE PATIENT DEMOGRAPHICS
// =====================================================

function buildAuthoritativePatientDemographics(patient = {}) {
  const dobDisplay = formatDateForDisplay(patient.dob);

  return {
    id: patient.id || "",
    firstName: patient.first_name || "",
    lastName: patient.last_name || "",
    dobDisplay,
    dobRaw: patient.dob || "",
    gender: patient.gender || "",
    patientType: patient.patient_type || "",
  };
}

// =====================================================
// BUILD AUTHORITATIVE ENCOUNTERS
// =====================================================

function buildAuthoritativeEncounters(encounters = [], patient = {}) {
  const dobDisplay = formatDateForDisplay(patient.dob);

  return (Array.isArray(encounters) ? encounters : []).map((encounter) => {
    const dateOfServiceDisplay = formatDateForDisplay(encounter.date_of_service);
    const ageAtEncounter = calculateAge(dobDisplay, dateOfServiceDisplay);

    return {
      id: encounter.id || "",
      dateOfServiceDisplay,
      dateOfServiceRaw: encounter.date_of_service || "",
      visitType: encounter.visit_type || "",
      visitStatus: encounter.visit_status || "",
      location: encounter.location || encounter.location_name || "",
      bedAssignment: encounter.bed_assignment || "",
      mrn: encounter.mrn || "",
      fin: encounter.fin || "",
      ageAtEncounter,
    };
  });
}

// =====================================================
// INTERNAL: HAS CLINICAL NOTE TEXT
// =====================================================

function hasClinicalNoteText(note = {}) {
  return Boolean(
    String(note.summarized_text || "").trim() ||
    String(note.raw_transcript || "").trim(),
  );
}

// =====================================================
// INTERNAL: SELECT AUTHORITATIVE ENCOUNTER
// =====================================================

function selectAuthoritativeEncounter({
  patientData,
  prompt,
  authoritativeEncounters,
}) {
  const requestedDate = extractRequestedDate(prompt);
  const encounters = Array.isArray(authoritativeEncounters)
    ? authoritativeEncounters
    : [];

  if (!encounters.length) {
    return null;
  }

  if (requestedDate) {
    const matchingEncounter = encounters.find(
      (encounter) =>
        encounter.dateOfServiceDisplay === requestedDate ||
        normalizeDateToYMD(encounter.dateOfServiceRaw) === requestedDate,
    );
    if (matchingEncounter) {
      return matchingEncounter;
    }
  }

  const noteWithContent = (patientData.notes || []).find(hasClinicalNoteText);

  if (noteWithContent?.encounter_id) {
    const matchingEncounter = encounters.find(
      (encounter) => encounter.id === noteWithContent.encounter_id,
    );
    if (matchingEncounter) {
      return matchingEncounter;
    }
  }

  return encounters[0];
}

// =====================================================
// BUILD NOTE HEADER SOURCE OF TRUTH
// =====================================================

function buildNoteHeaderSourceOfTruth({
  patientData,
  prompt,
  authoritativePatientDemographics,
  authoritativeEncounters,
}) {
  const selectedEncounter = selectAuthoritativeEncounter({
    patientData,
    prompt,
    authoritativeEncounters,
  });

  const patientName = [
    authoritativePatientDemographics.firstName,
    authoritativePatientDemographics.lastName,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    patientName,
    dob: authoritativePatientDemographics.dobDisplay,
    gender: authoritativePatientDemographics.gender,
    ageAtEncounter: selectedEncounter?.ageAtEncounter ?? "",
    dateOfService: selectedEncounter?.dateOfServiceDisplay || "",
    encounterId: selectedEncounter?.id || "",
    mrn: selectedEncounter?.mrn || "",
    fin: selectedEncounter?.fin || "",
    location: selectedEncounter?.location || "",
    bedAssignment: selectedEncounter?.bedAssignment || "",
    visitType: selectedEncounter?.visitType || "",
    visitStatus: selectedEncounter?.visitStatus || "",
  };
}

// =====================================================
// IS ADMINISTRATIVE ONLY SUMMARY
// =====================================================

function isAdministrativeOnlySummary(text = "") {
  const normalized = String(text)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  if (!normalized) return true;

  const withoutIdentifiers = normalized
    .replace(/\bmrn\b\s*[:#-]?\s*[a-z0-9-]+/gi, "")
    .replace(/\bfin\b\s*[:#-]?\s*[a-z0-9-]+/gi, "")
    .replace(/\bdob\b\s*[:#-]?\s*\d{1,4}[-/]\d{1,2}[-/]\d{1,4}/gi, "")
    .replace(/\b(date|dos|location|bed|room)\b\s*[:#-]?\s*[a-z0-9\s-]+/gi, "")
    .replace(/[^a-z]/g, "")
    .trim();

  return withoutIdentifiers.length < 25;
}

// =====================================================
// BUILD SUMMARIZED NOTES SOURCE OF TRUTH
// =====================================================

function buildSummarizedNotesSourceOfTruth(patientData = {}) {
  const notes = Array.isArray(patientData.notes) ? patientData.notes : [];

  return notes
    .filter((note) => String(note.summarized_text || "").trim())
    .map((note, index) => {
      const summarizedText = String(note.summarized_text || "").trim();

      return {
        noteNumber: index + 1,
        encounterId: note.encounter_id || "",
        transcriptionId: note.transcription_id || "",
        dateOfService: formatDateForDisplay(note.date_of_service),
        dateOfServiceRaw: note.date_of_service || "",
        location: note.location_name || "",
        summarizedText,
        isAdministrativeOnly: isAdministrativeOnlySummary(summarizedText),
        hasRawTranscript: Boolean(String(note.raw_transcript || "").trim()),
      };
    });
}

// =====================================================
// GET RELEVANT TRANSCRIPTS
// =====================================================

function getRelevantTranscripts(patientData, prompt) {
  const transcripts = Array.isArray(patientData?.transcripts)
    ? patientData.transcripts
    : [];

  const requestedDate = extractRequestedDate(prompt);

  if (!requestedDate) {
    return transcripts.slice(0, 3);
  }

  const matchingTranscripts = transcripts.filter(
    (item) => normalizeDateToYMD(item.date) === requestedDate,
  );

  return matchingTranscripts.length
    ? matchingTranscripts
    : transcripts.slice(0, 3);
}

/**
 * Deterministic sentence for one demographic field.
 * Missing or blank values are reported as not documented. Nothing is inferred.
 *
 * @param {{ field: string, label: string }} detection
 * @param {object|null} row patients-table row
 * @param {string} asOfYmd YYYY-MM-DD clinic date used only for age
 */
function formatDemographicAnswer(detection, row, asOfYmd) {
  const label = detection?.label || "information";
  const missing = `The patient's ${label} is not documented.`;
  if (!row) return missing;

  if (detection.field === "age") {
    const age = calculateAge(normalizeDateToYMD(row.dob), asOfYmd);
    if (age === "") return missing;
    const years = Number(age);
    return `The patient's age is ${years} ${years === 1 ? "year" : "years"}.`;
  }

  if (detection.field === "dob") {
    const pretty = formatDobLong(normalizeDateToYMD(row.dob));
    if (!pretty) return missing;
    return `The patient's date of birth is ${pretty}.`;
  }

  if (detection.field === "name") {
    const name = [row.first_name, row.last_name]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join(" ");
    if (!name) return missing;
    return `The patient's name is ${name}.`;
  }

  if (detection.field === "sex") {
    const value = String(row.gender || "").trim();
    if (!value) return missing;
    return `The patient's ${label} is ${value}.`;
  }

  if (detection.field === "mrn") {
    const value = String(row.mrn || "").trim();
    if (!value) return missing;
    return `The patient's MRN is ${value}.`;
  }

  return missing;
}

function projectDemographicPatient(row) {
  if (!row) return null;
  return {
    id: row.id,
    first_name: row.first_name || "",
    last_name: row.last_name || "",
    dob: normalizeDateToYMD(row.dob) || "",
    gender: row.gender || "",
    mrn: row.mrn || "",
  };
}

module.exports = {
  normalizeDateToYMD,
  formatDateForDisplay,
  calendarDateYmd,
  formatDobLong,
  calculateAge,
  formatDemographicAnswer,
  projectDemographicPatient,
  extractRequestedDate,
  buildAuthoritativePatientDemographics,
  buildAuthoritativeEncounters,
  buildNoteHeaderSourceOfTruth,
  buildSummarizedNotesSourceOfTruth,
  getRelevantTranscripts,
  isAdministrativeOnlySummary,
};
