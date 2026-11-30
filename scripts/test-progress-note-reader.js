/**
 * Slice 01 Step 1.4 — Progress Note Reader & EvidenceRecord tests
 *
 * Usage:
 *   node scripts/test-progress-note-reader.js
 */

require("dotenv").config();

const {
  AuthorizationError,
  createClinicalContext,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");

const {
  ELIGIBLE_STATUSES,
  isEmptyNoteContent,
  buildProgressNoteQuery,
  buildQueryParams,
  listProgressNotes,
  getLatestProgressNote,
} = require("../services/progressNoteService");

const {
  createEvidenceRecord,
  evidenceFromProgressNoteRow,
} = require("../utils/evidenceRecord");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";

function mockPool(handler) {
  return {
    execute: async (sql, params = []) => handler(sql, params),
  };
}

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    encounterId: null,
    epoch: 1,
    ...overrides,
  });
}

function sampleRow(overrides = {}) {
  return {
    note_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    encounter_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    note_type: "progress_note",
    specialty: "IM",
    dos: "2026-01-15",
    status: "Final",
    source: null,
    updated_at: "2026-01-16 10:00:00",
    created_at: "2026-01-15 09:00:00",
    patient_id: patientA,
    encounter_dos: "2026-01-15",
    is_signed_notes: false,
    practice_id: practiceA,
    transcription_session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    raw_transcript: "Subjective findings documented",
    summarized_text: "Generated clinical summary",
    is_original_deleted: false,
    is_summary_deleted: false,
    session_ended_at: "2026-01-16 10:00:00",
    session_started_at: "2026-01-16 09:00:00",
    ...overrides,
  };
}

async function runTests() {
  console.log("\n=== UNIT: EvidenceRecord ===");

  {
    const ev = createEvidenceRecord({
      evidenceId: "clinical_note:x",
      evidenceType: "progress_note",
      patientId: patientA,
      practiceId: practiceA,
    });
    pass(
      "1 EvidenceRecord frozen shape",
      Object.isFrozen(ev) &&
        ev.evidenceType === "progress_note" &&
        ev.patientId === patientA,
    );
  }

  {
    const ev = evidenceFromProgressNoteRow(sampleRow(), {
      patientId: patientA,
      practiceId: practiceA,
    });
    pass(
      "2 EvidenceRecord preserves provenance",
      ev.evidenceId.includes("clinical_note:") &&
        ev.evidenceId.includes("transcription_session:") &&
        ev.noteId === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" &&
        ev.originalTranscript === "Subjective findings documented" &&
        ev.generatedSummary === "Generated clinical summary" &&
        ev.originalDeleted === false &&
        ev.summaryDeleted === false &&
        ev.noteStatus === "Final",
      ev.evidenceId,
    );
  }

  {
    const ev = evidenceFromProgressNoteRow(
      sampleRow({
        is_original_deleted: true,
        is_summary_deleted: false,
        raw_transcript: "should be hidden",
        summarized_text: "kept summary",
      }),
      { patientId: patientA, practiceId: practiceA },
    );
    pass(
      "3 soft-deleted original cleared; summary kept",
      ev.originalTranscript === null &&
        ev.originalDeleted === true &&
        ev.generatedSummary === "kept summary",
    );
  }

  console.log("\n=== UNIT: query filters / ordering ===");

  {
    const sql = buildProgressNoteQuery({ includeDraft: false, signedOnly: false });
    pass(
      "4 SQL joins clinical_notes→encounters→locations",
      sql.includes("FROM public.clinical_notes cn") &&
        sql.includes("INNER JOIN public.encounters e") &&
        sql.includes("INNER JOIN public.locations l") &&
        sql.includes("transcription_sessions"),
    );
    pass(
      "5 sticky + draft filters present",
      sql.includes("progress_note") &&
        sql.includes("sticky_note") &&
        sql.includes("is_delete") &&
        sql.includes("cn.status = ANY"),
    );
    pass(
      "6 deterministic ordering",
      sql.includes("cn.dos DESC NULLS LAST") &&
        sql.includes("cn.updated_at DESC") &&
        sql.includes("cn.id DESC") &&
        sql.includes("ts.ended_at DESC NULLS LAST"),
    );
  }

  {
    const sqlSigned = buildProgressNoteQuery({ signedOnly: true });
    pass(
      "7 signed-only filter uses encounters.is_signed_notes",
      sqlSigned.includes("is_signed_notes"),
    );
  }

  {
    const params = buildQueryParams(authorizedContext(), { limit: 5 });
    pass(
      "8 query params scoped to patient/practice + statuses",
      params[0] === patientA &&
        params[1] === practiceA &&
        Array.isArray(params[2]) &&
        params[2].includes("Final") &&
        params[2].includes("Signed") &&
        params[3] === 5,
      JSON.stringify(params),
    );
  }

  {
    pass(
      "9 empty content detection",
      isEmptyNoteContent({
        raw_transcript: " ",
        summarized_text: "",
        is_original_deleted: false,
        is_summary_deleted: false,
      }) === true &&
        isEmptyNoteContent(sampleRow()) === false &&
        isEmptyNoteContent({
          raw_transcript: "x",
          summarized_text: "y",
          is_original_deleted: true,
          is_summary_deleted: true,
        }) === true,
    );
  }

  console.log("\n=== UNIT: authorization + scoping ===");

  {
    try {
      await listProgressNotes(mockPool(async () => [[]]), createClinicalContext({
        actorId,
        practiceId: practiceA,
        // missing patient
      }));
      pass("10 missing patient scope rejected", false, "expected throw");
    } catch (err) {
      pass(
        "10 missing patient scope rejected",
        err instanceof AuthorizationError && err.status === 403,
        err.message,
      );
    }
  }

  {
    const pool = mockPool(async (sql) => {
      if (String(sql).includes("SELECT 1 AS ok")) {
        // patient not in practice
        return [[]];
      }
      return [[]];
    });
    try {
      await listProgressNotes(pool, authorizedContext({ practiceId: practiceB }));
      pass("11 cross-practice access rejection", false, "expected throw");
    } catch (err) {
      pass(
        "11 cross-practice access rejection",
        err instanceof AuthorizationError && err.status === 404,
        err.message,
      );
    }
  }

  {
    const calls = [];
    const pool = mockPool(async (sql, params) => {
      calls.push({ sql: String(sql), params });
      if (String(sql).includes("SELECT 1 AS ok")) {
        return [[{ ok: 1 }]];
      }
      // Return mixed rows: sticky-like shouldn't appear from SQL, but include
      // empty content + valid + draft already filtered by SQL statuses
      return [[
        sampleRow({
          note_id: "n-empty",
          raw_transcript: "",
          summarized_text: null,
          transcription_session_id: "ts-empty",
        }),
        sampleRow({
          note_id: "n-latest",
          dos: "2026-02-01",
          updated_at: "2026-02-02 12:00:00",
          raw_transcript: "latest original",
          summarized_text: "latest summary",
        }),
        sampleRow({
          note_id: "n-older",
          dos: "2026-01-01",
          updated_at: "2026-01-02 12:00:00",
          raw_transcript: "older original",
          summarized_text: "older summary",
          transcription_session_id: "ts-older",
        }),
      ]];
    });

    const list = await listProgressNotes(pool, authorizedContext(), { limit: 10 });
    const authCall = calls.find((c) => c.sql.includes("SELECT 1 AS ok"));
    const noteCall = calls.find((c) => c.sql.includes("clinical_notes"));

    pass(
      "12 correct patient/practice scoping in authz + query",
      authCall?.params?.[0] === patientA &&
        authCall?.params?.[1] === practiceA &&
        noteCall?.params?.[0] === patientA &&
        noteCall?.params?.[1] === practiceA,
    );

    pass(
      "13 empty notes excluded from evidence list",
      list.length === 2 && list.every((e) => e.noteId !== "n-empty"),
      `len=${list.length}`,
    );

    pass(
      "14 list preserves source provenance fields",
      list[0].originalTranscript &&
        list[0].generatedSummary &&
        list[0].evidenceType === "progress_note" &&
        list[0].practiceId === practiceA &&
        list[0].patientId === patientA,
    );

    const latest = await getLatestProgressNote(pool, authorizedContext());
    pass(
      "15 getLatestProgressNote returns first eligible",
      latest && latest.noteId === "n-latest",
      latest?.noteId,
    );
  }

  {
    const pool = mockPool(async (sql) => {
      if (String(sql).includes("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      return [[]];
    });
    const latest = await getLatestProgressNote(pool, authorizedContext());
    const list = await listProgressNotes(pool, authorizedContext());
    pass(
      "16 no progress note returns explicit empty",
      latest === null && Array.isArray(list) && list.length === 0,
    );
  }

  {
    // Draft exclusion encoded in default statuses
    pass(
      "17 Draft excluded by default statuses",
      ELIGIBLE_STATUSES.includes("Final") &&
        ELIGIBLE_STATUSES.includes("Signed") &&
        !ELIGIBLE_STATUSES.includes("Draft"),
    );
  }

  {
    let noteSql = "";
    const pool = mockPool(async (sql) => {
      if (String(sql).includes("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      noteSql = String(sql);
      return [[sampleRow({ is_signed_notes: true, status: "Final" })]];
    });
    const list = await listProgressNotes(pool, authorizedContext(), {
      signedOnly: true,
      limit: 1,
    });
    pass(
      "18 signed-only path uses is_signed_notes filter",
      noteSql.includes("is_signed_notes"),
    );
    pass(
      "19 Final/Signed handling via EvidenceRecord status",
      list[0]?.noteStatus === "Final" && list[0]?.encounterSigned === true,
    );
  }

  {
    // Multiple transcription sessions: SQL lateral orders ended_at/started_at/id
    const sql = buildProgressNoteQuery({});
    pass(
      "20 latest transcription session ordering in lateral join",
      sql.includes("ORDER BY") &&
        sql.includes("ts.ended_at DESC NULLS LAST") &&
        sql.includes("ts.started_at DESC NULLS LAST") &&
        sql.includes("ts.id DESC"),
    );
  }

  {
    // Deleted encounters excluded in SQL
    const sql = buildProgressNoteQuery({});
    pass(
      "21 deleted encounters excluded",
      sql.includes("COALESCE(e.is_delete, false) = false"),
    );
  }

  {
    const ctx = authorizedContext();
    pass(
      "22 ClinicalContext remains authorized patient scope",
      hasAuthorizedPatientScope(ctx) === true,
    );
  }
}

(async () => {
  try {
    await runTests();
  } catch (err) {
    pass("fatal", false, err.stack || err.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\nSummary: ${results.length - failed.length}/${results.length} passed`,
  );
  process.exit(failed.length ? 1 : 0);
})();
