/**
 * Regression: "today DOS" must never become physicianName.
 *
 * Usage:
 *   node scripts/test-today-dos-not-physician.js
 */

require("dotenv").config();

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const {
  detectPracticeWorklistIntent,
  resolveWorklistFilters,
  mergeWorklistFilters,
  buildFilterClauses,
  describeFilters,
  SEEN_FILTER,
  SIDELIST_FILTER,
  ASSIGNMENT_FILTER,
  NOTE_FILTER,
} = require("../services/practiceWorklistService");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");

const practiceA = "11111111-1111-4111-8111-111111111111";
const actorId = "44444444-4444-4444-8444-444444444444";
const today = () => {
  // Match clinicTodayYmd used by worklist service (local calendar date)
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

function assertPracticeWideToday(label, prompt) {
  const f = detectPracticeWorklistIntent(prompt);
  const ok =
    f &&
    f.dos === today() &&
    f.physicianName == null &&
    f.mineOnly !== true &&
    f.patientId == null &&
    f.patientScopeRequired !== true &&
    !/physician/i.test(describeFilters(f));
  pass(
    label,
    ok,
    JSON.stringify({
      dos: f?.dos || null,
      physicianName: f?.physicianName || null,
      mineOnly: Boolean(f?.mineOnly),
      label: f ? describeFilters(f) : null,
    }),
  );
  return f;
}

function main() {
  // 1–3 practice-wide today DOS / today's encounters
  assertPracticeWideToday(
    "1 patients for today DOS → dos only, no physician",
    "Give me list of patient for today DOS",
  );
  assertPracticeWideToday(
    "2 encounters for today DOS → dos only, no physician",
    "Give me list of encounter for today DOS",
  );
  assertPracticeWideToday(
    "3 today's encounters → dos only, no physician",
    "Show today's encounters",
  );

  // 4 assigned to me
  const mine = detectPracticeWorklistIntent(
    "Show today's encounters assigned to me",
  );
  pass(
    "4 today's encounters assigned to me",
    mine?.dos === today() &&
      mine?.mineOnly === true &&
      mine?.physicianName == null,
    JSON.stringify({ dos: mine?.dos, mineOnly: mine?.mineOnly }),
  );

  // 5 named physician
  const named = detectPracticeWorklistIntent(
    "Show today's encounters assigned to Dr. Smith",
  );
  pass(
    "5 today's encounters assigned to Dr. Smith",
    named?.dos === today() &&
      named?.physicianName === "smith" &&
      named?.mineOnly !== true,
    JSON.stringify({
      dos: named?.dos,
      physicianName: named?.physicianName,
    }),
  );

  // 6 unassigned
  const unassigned = detectPracticeWorklistIntent(
    "Show today's unassigned encounters",
  );
  pass(
    "6 today's unassigned encounters",
    unassigned?.dos === today() &&
      unassigned?.assignment === ASSIGNMENT_FILTER.UNASSIGNED &&
      unassigned?.physicianName == null,
  );

  // 7 explicit ISO DOS
  const iso = detectPracticeWorklistIntent(
    "List encounters dated 2026-12-03",
  );
  pass(
    "7 DOS 2026-12-03",
    iso?.dos === "2026-12-03" && iso?.physicianName == null,
    JSON.stringify({ dos: iso?.dos, physician: iso?.physicianName }),
  );

  // 8 established date convention — unambiguous day>12 → DMY
  const slash = detectPracticeWorklistIntent(
    "Provide me a list of patients for 03 Dec 2026",
  );
  pass(
    "8 DOS 03 Dec 2026",
    slash?.dos === "2026-12-03" && slash?.physicianName == null,
    JSON.stringify({ dos: slash?.dos, physician: slash?.physicianName }),
  );

  // 9 prior physician filter then practice-wide today DOS
  const priorNamed = detectPracticeWorklistIntent(
    "show encounters assigned to Dr. Smith",
  );
  const afterToday = resolveWorklistFilters(
    "Give me list of patients for today DOS",
    priorNamed,
  );
  pass(
    "9 prior physician then today DOS clears physician",
    afterToday?.dos === today() &&
      afterToday?.physicianName == null &&
      afterToday?.mineOnly !== true,
    JSON.stringify({
      priorPhysician: priorNamed?.physicianName,
      after: {
        dos: afterToday?.dos,
        physicianName: afterToday?.physicianName,
      },
    }),
  );

  // 10 prior patient-scoped then practice-wide
  const priorPatient = {
    ...detectPracticeWorklistIntent("show today's encounters"),
    patientId: "33333333-3333-4333-8333-333333333333",
    patientScopeRequired: true,
  };
  const afterPractice = resolveWorklistFilters(
    "Give me list of encounters for today DOS",
    priorPatient,
  );
  pass(
    "10 prior patient worklist then practice-wide clears patientId",
    afterPractice?.dos === today() &&
      afterPractice?.patientId == null &&
      afterPractice?.patientScopeRequired !== true &&
      afterPractice?.physicianName == null,
    JSON.stringify({
      patientId: afterPractice?.patientId,
      patientScopeRequired: afterPractice?.patientScopeRequired,
    }),
  );

  // 11 pagination keeps filters (including cleared physician)
  const page1 = resolveWorklistFilters(
    "Give me list of patients for today DOS",
    null,
  );
  const page2 = resolveWorklistFilters("next page", page1);
  pass(
    "11 pagination after today's DOS keeps dos, no physician",
    page2?.dos === today() &&
      page2?.physicianName == null &&
      Number(page2?.offset) > 0,
    JSON.stringify({
      dos: page2?.dos,
      offset: page2?.offset,
      physicianName: page2?.physicianName,
    }),
  );

  // 12 SQL clauses: practice + dos only (no physician LIKE)
  const ctx = createClinicalContext({
    actorId,
    practiceId: practiceA,
    epoch: 1,
  });
  const f = detectPracticeWorklistIntent(
    "Give me list of patient for today DOS",
  );
  const built = buildFilterClauses(f, ctx);
  const sql = String(built.whereSql || "");
  const params = built.params || [];
  pass(
    "12 SQL has practice+dos, no physician param",
    sql.includes("l.practice_id = ?") &&
      sql.includes("e.date_of_service") &&
      !/%/.test(sql) &&
      !params.some((p) => String(p).includes("%")) &&
      params[0] === practiceA &&
      params.includes(today()) &&
      params.length === 2,
    JSON.stringify({ sql, params }),
  );

  // Extra: "for today" alone must not set physician via merge either
  const mergedNoise = mergeWorklistFilters(
    {
      dos: null,
      physicianName: "smith",
      mineOnly: false,
      otherPhysiciansOnly: false,
      seen: SEEN_FILTER.ANY,
      sidelist: SIDELIST_FILTER.ANY,
      assignment: ASSIGNMENT_FILTER.ANY,
      noteFilter: NOTE_FILTER.ANY,
      limit: 10,
      offset: 0,
    },
    detectPracticeWorklistIntent("Show patients for today's date of service"),
  );
  pass(
    "extra today's date of service clears stale smith",
    mergedNoise?.dos === today() && mergedNoise?.physicianName == null,
    JSON.stringify({
      dos: mergedNoise?.dos,
      physicianName: mergedNoise?.physicianName,
    }),
  );

  // Before/after snapshot for the report
  const brokenBefore = {
    dos: today(),
    physicianName: "today dos",
    label: `date ${today()}, physician today dos`,
  };
  const fixed = detectPracticeWorklistIntent(
    "Give me list of patient for today DOS",
  );
  console.log(
    "\nBefore/after filter snapshot:\n",
    JSON.stringify(
      {
        before: brokenBefore,
        after: {
          dos: fixed?.dos || null,
          physicianName: fixed?.physicianName || null,
          patientId: fixed?.patientId || null,
          mineOnly: Boolean(fixed?.mineOnly),
          label: fixed ? describeFilters(fixed) : null,
        },
      },
      null,
      2,
    ),
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `Results: ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    for (const f of failed) {
      console.log(`FAIL detail: ${f.name} — ${f.detail || ""}`);
    }
    process.exitCode = 1;
  }
}

main();
