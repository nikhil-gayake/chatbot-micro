/**
 * Phase 1 — Practice-level worklist intelligence (READ ONLY)
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-practice-worklist.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  createClinicalContext,
  hasAuthorizedPatientScope,
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  SEEN_FILTER,
  SIDELIST_FILTER,
  ASSIGNMENT_FILTER,
  NOTE_FILTER,
  clinicTodayYmd,
  shiftYmd,
  parseWorklistDateExpression,
  detectPracticeWorklistIntent,
  isPatientScopedEncounterListPrompt,
  detectWorklistFollowUpDelta,
  detectWorklistPaginationFollowUp,
  resolveWorklistFilters,
  mergeWorklistFilters,
  sanitizeWorklistFilters,
  getPracticeEncounterWorklist,
  formatWorklistMessage,
  buildCollectionRef,
  buildFilterClauses,
  validateWorklistCollection,
} = require("../services/practiceWorklistService");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  clearMethodsForTests,
  getMethod,
} = require("../services/apiMethods/methodRegistry");
const { routeByFastMatch } = require("../services/apiMethods/methodRouter");
const {
  handlePracticeWorklist,
} = require("../handlers/practiceWorklistHandler");
const { dispatchToHandler } = require("../controllers/aiController");
const backendApiClient = require("../services/backendApiClient");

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
const otherActor = "55555555-5555-4555-8555-555555555555";
const locA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const locB = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const enc1 = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const enc2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const enc3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encMine = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const encOtherPractice = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encYesterday = "12121212-1212-4121-8121-121212121212";
const encTomorrow = "13131313-1313-4131-8131-131313131313";
const providerSmith = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function practiceCtx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: null,
    epoch: 1,
    ...overrides,
  });
}

function today() {
  return clinicTodayYmd();
}

function memoryPool({ empty = false } = {}) {
  const dosToday = today();
  const dosYesterday = shiftYmd(dosToday, -1);
  const dosTomorrow = shiftYmd(dosToday, 1);
  const encounters = empty
    ? []
    : [
        {
          id: enc1,
          patient_id: patientA,
          first_name: "Ann",
          last_name: "Alpha",
          mrn: "MRN-A",
          date_of_service: dosToday,
          visit_status: "Not Seen",
          visit_type: "IP Visit",
          provider_id: null,
          provider_first: null,
          provider_last: null,
          location_id: locA,
          location_name: "Main Hospital",
          practice_id: practiceA,
          is_sidelist: false,
          is_signed_notes: false,
          is_delete: false,
          note_status: null,
        },
        {
          id: enc2,
          patient_id: patientA,
          first_name: "Ann",
          last_name: "Alpha",
          mrn: "MRN-A",
          date_of_service: dosToday,
          visit_status: "Completed",
          visit_type: "IP Visit",
          provider_id: providerSmith,
          provider_first: "Jane",
          provider_last: "Smith",
          location_id: locA,
          location_name: "Main Hospital",
          practice_id: practiceA,
          is_sidelist: false,
          is_signed_notes: true,
          is_delete: false,
          note_status: "Final",
        },
        {
          id: enc3,
          patient_id: patientB,
          first_name: "Bob",
          last_name: "Beta",
          mrn: "MRN-B",
          date_of_service: dosToday,
          visit_status: "Not Seen",
          visit_type: "OP Visit",
          provider_id: providerSmith,
          provider_first: "Jane",
          provider_last: "Smith",
          location_id: locA,
          location_name: "Main Hospital",
          practice_id: practiceA,
          is_sidelist: true,
          is_signed_notes: false,
          is_delete: false,
          note_status: "Draft",
        },
        {
          id: encMine,
          patient_id: patientB,
          first_name: "Bob",
          last_name: "Beta",
          mrn: "MRN-B",
          date_of_service: dosToday,
          visit_status: "Not Seen",
          visit_type: "IP Visit",
          provider_id: actorId,
          resident_id: null,
          provider_first: "Curr",
          provider_last: "Actor",
          location_id: locA,
          location_name: "Main Hospital",
          practice_id: practiceA,
          is_sidelist: false,
          is_signed_notes: false,
          is_delete: false,
          note_status: "Draft",
        },
        {
          id: encYesterday,
          patient_id: patientA,
          first_name: "Yester",
          last_name: "Day",
          mrn: "MRN-Y",
          date_of_service: dosYesterday,
          visit_status: "Not Seen",
          visit_type: "IP Visit",
          provider_id: null,
          provider_first: null,
          provider_last: null,
          location_id: locA,
          location_name: "Main Hospital",
          practice_id: practiceA,
          is_sidelist: false,
          is_signed_notes: false,
          is_delete: false,
          note_status: null,
        },
        {
          id: encTomorrow,
          patient_id: patientA,
          first_name: "Tomor",
          last_name: "Row",
          mrn: "MRN-T",
          date_of_service: dosTomorrow,
          visit_status: "Not Seen",
          visit_type: "IP Visit",
          provider_id: null,
          provider_first: null,
          provider_last: null,
          location_id: locA,
          location_name: "Main Hospital",
          practice_id: practiceA,
          is_sidelist: false,
          is_signed_notes: false,
          is_delete: false,
          note_status: null,
        },
        {
          id: encOtherPractice,
          patient_id: patientB,
          first_name: "Other",
          last_name: "Practice",
          mrn: "MRN-X",
          date_of_service: dosToday,
          visit_status: "Not Seen",
          visit_type: "IP Visit",
          provider_id: null,
          provider_first: null,
          provider_last: null,
          location_id: locB,
          location_name: "Other Loc",
          practice_id: practiceB,
          is_sidelist: false,
          is_signed_notes: false,
          is_delete: false,
          note_status: null,
        },
      ];

  return {
    async execute(sql, params = []) {
      const s = String(sql).replace(/\s+/g, " ");

      if (/FROM public\.locations/i.test(s) && /practice_id/i.test(s)) {
        const practiceId = params[0];
        const ids = params.slice(1);
        const rows = ids
          .filter((id) => {
            if (practiceId === practiceA && id === locA) return true;
            if (practiceId === practiceB && id === locB) return true;
            return false;
          })
          .map((id) => ({ id }));
        return [rows];
      }

      if (/user_practice_access/i.test(s)) {
        const [userId, practiceId] = params;
        if (userId === providerSmith && practiceId === practiceA) {
          return [[{ ok: 1 }]];
        }
        return [[]];
      }

      if (/provider_id = \?/i.test(s) && /LIMIT 1/i.test(s) && /SELECT 1/i.test(s)) {
        const [providerId, practiceId] = params;
        const hit = encounters.some(
          (e) =>
            e.provider_id === providerId && e.practice_id === practiceId,
        );
        return [hit ? [{ ok: 1 }] : []];
      }

      const scoped = encounters.filter((e) => {
        if (e.is_delete) return false;
        // practice scope from params[0] typically
        const practiceId = params[0];
        if (practiceId && e.practice_id !== practiceId) return false;

        // Heuristic filter application based on SQL fragments.
        // When patient_id is bound, DOS is no longer params[1] — match by shape.
        if (/\be\.patient_id = \?/i.test(s)) {
          const pid = params.find(
            (p, i) =>
              i > 0 &&
              typeof p === "string" &&
              /^[0-9a-f-]{36}$/i.test(p) &&
              p !== practiceA &&
              p !== practiceB &&
              p !== actorId &&
              p !== otherActor &&
              p !== providerSmith &&
              p !== locA &&
              p !== locB,
          );
          if (pid && String(e.patient_id) !== String(pid)) return false;
        }
        if (/date_of_service::date = \?::date/i.test(s)) {
          const dos = params.find((p) => /^\d{4}-\d{2}-\d{2}$/.test(String(p)));
          if (dos && String(e.date_of_service) !== String(dos)) return false;
        }
        if (/e\.is_sidelist = true/i.test(s)) {
          if (!e.is_sidelist) return false;
        }
        if (/COALESCE\(e\.is_sidelist, false\) = false/i.test(s)) {
          if (e.is_sidelist) return false;
        }
        if (/IN \('seen', 'completed'\)/i.test(s) && /NOT IN/i.test(s) === false) {
          // seen filter — but also appears in summary FILTER; for WHERE path:
          if (
            /WHERE[\s\S]*IN \('seen', 'completed'\)/i.test(s) &&
            !/FILTER/i.test(s.split("WHERE")[1] || "")
          ) {
            const st = String(e.visit_status || "").toLowerCase();
            if (st !== "seen" && st !== "completed") return false;
          }
        }
        // Unseen WHERE (NOT IN seen/completed)
        if (/NOT IN \('seen', 'completed'\)/i.test(s) && !/FILTER/i.test(s)) {
          const st = String(e.visit_status || "").toLowerCase();
          if (st === "seen" || st === "completed") return false;
        }
        if (/e\.provider_id IS NULL/i.test(s) && !/FILTER/i.test(s)) {
          if (e.provider_id != null) return false;
        }
        if (/e\.provider_id IS NOT NULL/i.test(s) && !/FILTER/i.test(s)) {
          if (e.provider_id == null) return false;
        }
        if (/e\.provider_id = \?/i.test(s) && !/SELECT 1/i.test(s)) {
          // may be mineOnly (provider OR resident) — params include actor
        }
        if (/LIKE \?/i.test(s) && /provider/i.test(s)) {
          // physician name filter handled loosely below
        }
        if (/LOWER\(l\.location_name\) LIKE \?/i.test(s)) {
          const like = String(params.find((x) => String(x).includes("%")) || "")
            .replace(/%/g, "")
            .toLowerCase();
          if (like && !String(e.location_name).toLowerCase().includes(like)) {
            return false;
          }
        }
        if (/e\.location_id = \?/i.test(s)) {
          const locIdx = params.findIndex(
            (x, i) => i > 0 && String(x) === locA || String(x) === locB,
          );
          // skip complex — locationId tests use assertLocations
        }
        if (/e\.is_signed_notes = true/i.test(s) && !/FILTER/i.test(s)) {
          if (!e.is_signed_notes) return false;
        }
        if (/status = 'Draft'/i.test(s) && /UNSIGNED|pending|Draft/i.test(s)) {
          // unsigned/pending — keep drafts and no-note
          if (e.note_status === "Final" && e.is_signed_notes) return false;
        }
        if (/NOT EXISTS[\s\S]*clinical_notes cnn/i.test(s)) {
          if (e.note_status != null) return false;
        }
        if (/cnf\.status = 'Final'/i.test(s) && !/FILTER/i.test(s)) {
          if (e.note_status !== "Final") return false;
        }
        if (/ILIKE \?/i.test(s) && /mrn|first_name/i.test(s)) {
          const term = String(
            params.find((x) => String(x).startsWith("%")) || "",
          )
            .replace(/%/g, "")
            .toLowerCase();
          if (term) {
            const blob = `${e.first_name} ${e.last_name} ${e.mrn}`.toLowerCase();
            if (!blob.includes(term)) return false;
          }
        }
        return true;
      });

      // Re-apply seen/unseen/sidelist more carefully for WHERE (not FILTER)
      let filtered = scoped.filter((e) => e.practice_id === params[0]);

      if (/\be\.patient_id = \?/i.test(s)) {
        const patientId = params.find(
          (p, i) =>
            i > 0 &&
            typeof p === "string" &&
            /^[0-9a-f-]{36}$/i.test(p) &&
            p !== practiceA &&
            p !== practiceB &&
            p !== actorId &&
            p !== otherActor &&
            p !== providerSmith &&
            p !== locA &&
            p !== locB,
        );
        if (patientId) {
          filtered = filtered.filter((e) => String(e.patient_id) === String(patientId));
        }
      }

      if (/date_of_service::date = \?::date/i.test(s)) {
        const dos = params.find((p) => /^\d{4}-\d{2}-\d{2}$/.test(String(p)));
        if (dos) {
          filtered = filtered.filter((e) => String(e.date_of_service) === String(dos));
        }
      }

      if (/\be\.is_sidelist = true\b/i.test(s) && !/FILTER/i.test(s)) {
        filtered = filtered.filter((e) => e.is_sidelist === true);
      }
      if (/COALESCE\(e\.is_sidelist, false\) = false/i.test(s)) {
        filtered = filtered.filter((e) => !e.is_sidelist);
      }

      // Detect WHERE-level seen vs unseen by checking clause outside FILTER
      const wherePart = s.split(/ORDER BY|LIMIT|SELECT COUNT/i)[0] || s;
      if (
        /LOWER\(TRIM\(COALESCE\(e\.visit_status/i.test(wherePart) &&
        /IN \('seen', 'completed'\)/i.test(wherePart) &&
        !/NOT IN/i.test(wherePart)
      ) {
        filtered = filtered.filter((e) => {
          const st = String(e.visit_status || "").toLowerCase();
          return st === "seen" || st === "completed";
        });
      } else if (/NOT IN \('seen', 'completed'\)/i.test(wherePart)) {
        filtered = filtered.filter((e) => {
          const st = String(e.visit_status || "").toLowerCase();
          return st !== "seen" && st !== "completed";
        });
      }

      if (/e\.provider_id IS NULL/i.test(wherePart) && !/FILTER \(WHERE e\.provider_id IS NULL/i.test(s)) {
        filtered = filtered.filter((e) => e.provider_id == null);
      }

      const uuidCounts = {};
      for (const p of params) {
        if (typeof p === "string" && /^[0-9a-f-]{36}$/i.test(p)) {
          uuidCounts[p] = (uuidCounts[p] || 0) + 1;
        }
      }
      // mineOnly / otherPhysiciansOnly bind actorId twice
      const boundActor = Object.keys(uuidCounts).find(
        (id) => uuidCounts[id] >= 2 && id !== params[0],
      );

      if (/provider_id = \? OR e\.resident_id = \?/i.test(s)) {
        const actor =
          boundActor ||
          params.find((p) => p === actorId || p === otherActor || p === providerSmith);
        filtered = filtered.filter(
          (e) =>
            e.provider_id === actor ||
            e.resident_id === actor,
        );
      }

      if (
        /e\.provider_id <> \?/i.test(s) ||
        /e\.provider_id != \?/i.test(s)
      ) {
        const actor =
          boundActor ||
          params.find((p) => p === actorId || p === otherActor || p === providerSmith);
        filtered = filtered.filter(
          (e) =>
            e.provider_id != null &&
            e.provider_id !== actor &&
            (e.resident_id == null || e.resident_id !== actor),
        );
      }

      if (/LIKE \?/i.test(s) && /u\.last_name/i.test(s)) {
        const like = String(params.find((x) => /%smith%/i.test(String(x))) || "")
          .replace(/%/g, "")
          .toLowerCase();
        if (like) {
          filtered = filtered.filter((e) =>
            `${e.provider_first || ""} ${e.provider_last || ""}`
              .toLowerCase()
              .includes(like),
          );
        }
      }

      if (/LOWER\(l\.location_name\) LIKE \?/i.test(s)) {
        const like = String(
          params.find((x) => String(x).includes("%") && /main|other/i.test(String(x))) ||
            "",
        )
          .replace(/%/g, "")
          .toLowerCase();
        if (like) {
          filtered = filtered.filter((e) =>
            String(e.location_name).toLowerCase().includes(like),
          );
        }
      }

      if (/e\.location_id = \?/i.test(wherePart)) {
        const loc = params.find((p) => p === locA || p === locB);
        if (loc) filtered = filtered.filter((e) => e.location_id === loc);
      }

      if (/e\.is_signed_notes = true/i.test(wherePart) && !/FILTER/i.test(wherePart)) {
        filtered = filtered.filter((e) => e.is_signed_notes === true);
      }

      if (/NOT EXISTS[\s\S]*clinical_notes cnn/i.test(s)) {
        filtered = filtered.filter((e) => e.note_status == null);
      } else if (
        /status = 'Draft'/i.test(s) &&
        (/UNSIGNED|unsigned|pending|Draft/i.test(s) || /noteFilter/i.test(s))
      ) {
        filtered = filtered.filter(
          (e) =>
            e.note_status == null ||
            e.note_status === "Draft" ||
            e.is_signed_notes === false,
        );
      } else if (/cnf\.status = 'Final'/i.test(wherePart)) {
        filtered = filtered.filter((e) => e.note_status === "Final");
      }

      if (/ILIKE \?/i.test(s)) {
        const term = String(params.find((x) => String(x).startsWith("%")) || "")
          .replace(/%/g, "")
          .toLowerCase();
        if (term && !/smith|main/i.test(term)) {
          filtered = filtered.filter((e) =>
            `${e.first_name} ${e.last_name} ${e.mrn}`
              .toLowerCase()
              .includes(term),
          );
        }
      }

      if (/SELECT COUNT\(\*\)::int AS total/i.test(s) && !/FILTER/i.test(s)) {
        return [[{ total: filtered.length }]];
      }

      if (/AS seen,/i.test(s) && /AS unseen,/i.test(s)) {
        const base = filtered;
        return [
          [
            {
              total: base.length,
              seen: base.filter((e) => {
                const st = String(e.visit_status || "").toLowerCase();
                return (
                  !e.is_sidelist && (st === "seen" || st === "completed")
                );
              }).length,
              unseen: base.filter((e) => {
                const st = String(e.visit_status || "").toLowerCase();
                return (
                  !e.is_sidelist && st !== "seen" && st !== "completed"
                );
              }).length,
              sidelist: base.filter((e) => e.is_sidelist).length,
              unassigned: base.filter(
                (e) => !e.is_sidelist && e.provider_id == null,
              ).length,
              signed_notes: base.filter((e) => e.is_signed_notes).length,
              pending_notes: base.filter((e) => !e.is_signed_notes).length,
            },
          ],
        ];
      }

      // Row select
      if (/SELECT[\s\S]*encounter_id/i.test(s) || /AS encounter_id/i.test(s)) {
        let limit = 50;
        let offset = 0;
        if (/LIMIT \?/i.test(s)) {
          limit = Number(params[params.length - 2]) || 50;
          offset = Number(params[params.length - 1]) || 0;
        }
        const page = filtered.slice(offset, offset + limit).map((e) => ({
          encounter_id: e.id,
          patient_id: e.patient_id,
          first_name: e.first_name,
          last_name: e.last_name,
          mrn: e.mrn,
          date_of_service: e.date_of_service,
          visit_status: e.visit_status,
          visit_type: e.visit_type,
          provider_id: e.provider_id,
          is_sidelist: e.is_sidelist,
          is_signed_notes: e.is_signed_notes,
          location_id: e.location_id,
          location_name: e.location_name,
          note_status: e.note_status,
          provider_name: e.provider_id
            ? `${e.provider_first} ${e.provider_last}`.trim()
            : null,
        }));
        return [page];
      }

      return [[]];
    },
  };
}

async function runTests() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();

  let writeCalls = 0;
  const origInvoke = backendApiClient.invokeRegisteredBackendMethod;
  backendApiClient.invokeRegisteredBackendMethod = async (...args) => {
    writeCalls += 1;
    return origInvoke?.(...args);
  };

  try {
    console.log("\n=== UNIT: intent / methods ===");
    {
      pass(
        "1 PRACTICE_WORKFLOW for today's encounters",
        classifyIntentDeterministic("Show me today's encounters.").intent ===
          INTENTS.PRACTICE_WORKFLOW,
      );
      pass(
        "2 detect unseen today filters",
        detectPracticeWorklistIntent(
          "Show me all unseen encounters today.",
        )?.seen === SEEN_FILTER.UNSEEN &&
          detectPracticeWorklistIntent(
            "Show me all unseen encounters today.",
          )?.dos === today(),
      );
      pass(
        "3 methods registered read-only",
        getMethod("get_practice_encounter_worklist")?.requiresPatient ===
          false &&
          getMethod("get_practice_encounter_worklist")?.writeCapable ===
            false &&
          getMethod("get_practice_note_worklist") &&
          getMethod("get_practice_worklist_summary"),
      );
      pass(
        "4 fastMatch routes worklist prompts",
        routeByFastMatch("Show my unseen encounters")?.methodName ===
          "get_practice_encounter_worklist" ||
          routeByFastMatch("How many encounters do I have today?")
            ?.methodName === "get_practice_worklist_summary" ||
          routeByFastMatch("Show unsigned notes")?.methodName ===
            "get_practice_note_worklist",
      );
      pass(
        "5 practice scope helpers",
        hasAuthorizedPracticeScope(practiceCtx()) === true &&
          hasAuthorizedPatientScope(practiceCtx()) === false,
      );
    }

    const pool = memoryPool();
    const emptyPool = memoryPool({ empty: true });

    console.log("\n=== UNIT: retrieval / filters ===");
    {
      const todays = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        limit: 10,
        offset: 0,
      });
      pass(
        "6 today's encounter retrieval",
        todays.total === 4 &&
          todays.rows.length === 4 &&
          todays.rows.every((r) => r.dateOfService === today()),
        `total=${todays.total}`,
      );

      const empty = await getPracticeEncounterWorklist(
        emptyPool,
        practiceCtx(),
        { dos: today() },
      );
      pass(
        "7 empty worklist",
        empty.total === 0 && /Found 0 matching/i.test(empty.message),
      );

      const page = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        limit: 1,
        offset: 0,
      });
      const page2 = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        limit: 1,
        offset: 1,
      });
      pass(
        "8 pagination",
        page.total === 4 &&
          page.rows.length === 1 &&
          page2.rows.length === 1 &&
          page.rows[0].encounterId !== page2.rows[0].encounterId &&
          /Showing 1–1 of 4/i.test(page.message),
      );

      const unseen = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        seen: SEEN_FILTER.UNSEEN,
        sidelist: SIDELIST_FILTER.EXCLUDE,
      });
      pass(
        "9 unseen filtering",
        unseen.total === 2 &&
          unseen.rows.every((r) => r.visitStatus === "Not Seen") &&
          new Set(unseen.rows.map((r) => r.encounterId)).has(enc1) &&
          new Set(unseen.rows.map((r) => r.encounterId)).has(encMine),
        `total=${unseen.total}`,
      );

      const seen = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        seen: SEEN_FILTER.SEEN,
        sidelist: SIDELIST_FILTER.EXCLUDE,
      });
      pass(
        "10 seen filtering",
        seen.total === 1 && seen.rows[0].encounterId === enc2,
        `total=${seen.total}`,
      );

      const unsigned = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        noteFilter: NOTE_FILTER.UNSIGNED,
      });
      pass(
        "11 unsigned note filtering",
        unsigned.total >= 1 &&
          unsigned.rows.every((r) => r.notesSigned !== true || r.noteStatus === "Draft" || r.noteStatus == null),
        `total=${unsigned.total}`,
      );

      const unassigned = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        {
          dos: today(),
          assignment: ASSIGNMENT_FILTER.UNASSIGNED,
          sidelist: SIDELIST_FILTER.EXCLUDE,
        },
      );
      pass(
        "12 unassigned physician filtering",
        unassigned.total === 1 && unassigned.rows[0].providerId == null,
      );

      const side = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        sidelist: SIDELIST_FILTER.ONLY,
      });
      pass(
        "13 sidelist filtering",
        side.total === 1 && side.rows[0].isSidelist === true,
      );

      const byPhys = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        physicianName: "Smith",
        assignment: ASSIGNMENT_FILTER.ASSIGNED,
      });
      pass(
        "14 physician filtering",
        byPhys.total >= 1 &&
          byPhys.rows.every((r) => /Smith/i.test(r.providerName || "")),
        `total=${byPhys.total}`,
      );

      const byLoc = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        locationName: "Main",
      });
      pass(
        "15 location filtering",
        byLoc.total === 4 &&
          byLoc.rows.every((r) => /Main/i.test(r.locationName || "")),
      );

      const byDate = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: "2099-01-01",
      });
      pass("16 date filtering empty future", byDate.total === 0);

      const multi = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        search: "Ann",
      });
      pass(
        "17 multiple encounters for one patient stay distinct",
        multi.total === 2 &&
          multi.rows.every((r) => r.patientId === patientA) &&
          new Set(multi.rows.map((r) => r.encounterId)).size === 2,
      );

      const assignedMe = detectPracticeWorklistIntent(
        "today encounters assigned to me",
      );
      pass(
        "17b detect today encounters assigned to me",
        assignedMe?.mineOnly === true &&
          assignedMe?.dos === today() &&
          assignedMe?.seen === SEEN_FILTER.ANY &&
          assignedMe?.physicianName == null &&
          routeByFastMatch("today encounters assigned to me")?.methodName ===
            "get_practice_encounter_worklist",
      );
      pass(
        "17b2 Show today's encounters assigned to me → seen ANY (no default unseen)",
        (() => {
          const hit = detectPracticeWorklistIntent(
            "Show today's encounters assigned to me.",
          );
          return (
            hit?.mineOnly === true &&
            hit?.dos === today() &&
            hit?.seen === SEEN_FILTER.ANY &&
            hit?.assignment === ASSIGNMENT_FILTER.ANY
          );
        })(),
      );
      pass(
        "17c detect my encounters today",
        detectPracticeWorklistIntent("my encounters today")?.mineOnly ===
          true &&
          detectPracticeWorklistIntent("my encounters today")?.dos === today(),
      );
      pass(
        "17d detect my patients today",
        detectPracticeWorklistIntent("my patients today")?.mineOnly === true &&
          detectPracticeWorklistIntent("my patients today")?.dos === today(),
      );
      pass(
        "17e assigned to me without explicit date",
        detectPracticeWorklistIntent("show encounters assigned to me")
          ?.mineOnly === true &&
          detectPracticeWorklistIntent("show encounters assigned to me")
            ?.dos == null,
      );
      pass(
        "17f under my name today",
        detectPracticeWorklistIntent("encounters under my name today")
          ?.mineOnly === true &&
          detectPracticeWorklistIntent("encounters under my name today")
            ?.dos === today(),
      );

      const mineToday = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        detectPracticeWorklistIntent("today encounters assigned to me"),
      );
      pass(
        "17g mineOnly returns only current actor encounters",
        mineToday.total === 1 &&
          mineToday.rows[0].encounterId === encMine &&
          mineToday.rows.every((r) => r.providerId === actorId),
        `total=${mineToday.total}`,
      );

      const otherPhys = await getPracticeEncounterWorklist(
        pool,
        practiceCtx({ actorId: otherActor }),
        { dos: today(), mineOnly: true },
      );
      pass(
        "17h different physician does not see my encounters",
        otherPhys.total === 0 &&
          !otherPhys.rows.some((r) => r.encounterId === encMine),
      );

      let missingProvider = false;
      try {
        await getPracticeEncounterWorklist(
          pool,
          createClinicalContext({ actorId: null, practiceId: practiceA }),
          { dos: today(), mineOnly: true },
        );
      } catch (e) {
        missingProvider =
          e.status === 401 ||
          /Unauthorized|provider identity/i.test(String(e.message || ""));
      }
      pass("17i missing provider mapping / actor denied for mineOnly", missingProvider);

      pass(
        "17j physician-name filter still works (Dr. Smith)",
        detectPracticeWorklistIntent(
          "show encounters assigned to Dr. Smith",
        )?.physicianName === "smith" &&
          detectPracticeWorklistIntent(
            "show encounters assigned to Dr. Smith",
          )?.mineOnly !== true,
      );

      const assignToMe = detectPracticeWorklistIntent(
        "today encounter that assign to me?",
      );
      pass(
        "17k assign to me (grammar variant) sets mineOnly + today",
        assignToMe?.mineOnly === true &&
          assignToMe?.dos === today() &&
          assignToMe?.physicianName == null,
      );

      const physicianIsMe = detectPracticeWorklistIntent(
        "i want encounter thats Physician is me",
      );
      pass(
        "17l physician is me sets mineOnly without physicianName LIKE",
        physicianIsMe?.mineOnly === true &&
          physicianIsMe?.physicianName == null,
      );

      const priorMine = {
        kind: "encounters",
        dos: null,
        seen: SEEN_FILTER.ANY,
        sidelist: SIDELIST_FILTER.ANY,
        assignment: ASSIGNMENT_FILTER.ANY,
        noteFilter: NOTE_FILTER.ANY,
        mineOnly: true,
        physicianName: null,
        limit: 10,
        offset: 0,
      };

      const ofToday = resolveWorklistFilters("of today", priorMine);
      pass(
        "17m follow-up of today preserves mineOnly and adds dos",
        ofToday?.mineOnly === true &&
          ofToday?.dos === today() &&
          ofToday?.physicianName == null &&
          ofToday?.offset === 0,
      );

      const onlyUnseen = resolveWorklistFilters("only unseen", {
        ...priorMine,
        dos: today(),
      });
      pass(
        "17n follow-up only unseen preserves date + mineOnly",
        onlyUnseen?.mineOnly === true &&
          onlyUnseen?.dos === today() &&
          onlyUnseen?.seen === SEEN_FILTER.UNSEEN,
      );

      const completed = resolveWorklistFilters("completed", {
        ...priorMine,
        dos: today(),
        seen: SEEN_FILTER.UNSEEN,
      });
      pass(
        "17o follow-up completed preserves date + mineOnly and sets seen",
        completed?.mineOnly === true &&
          completed?.dos === today() &&
          completed?.seen === SEEN_FILTER.SEEN,
      );

      const nextPage = resolveWorklistFilters("next page", {
        ...priorMine,
        dos: today(),
        seen: SEEN_FILTER.UNSEEN,
        limit: 10,
        offset: 0,
      });
      pass(
        "17p follow-up next page preserves filters and increments offset",
        nextPage?.mineOnly === true &&
          nextPage?.dos === today() &&
          nextPage?.seen === SEEN_FILTER.UNSEEN &&
          nextPage?.offset === 10,
      );

      const otherDate = resolveWorklistFilters("of 2024-01-15", priorMine);
      pass(
        "17q follow-up with different date preserves mineOnly",
        otherDate?.mineOnly === true &&
          otherDate?.dos === "2024-01-15" &&
          otherDate?.physicianName == null,
      );

      pass(
        "17r no previous context: of today alone does not invent filters",
        resolveWorklistFilters("of today", null) == null &&
          detectWorklistFollowUpDelta("of today") != null,
      );

      // Explicit / relative DOS extraction (STG: "25 nov" must not reuse today)
      const ymdToday = today();
      const ymdYesterday = shiftYmd(ymdToday, -1);
      const ymdTomorrow = shiftYmd(ymdToday, 1);
      const [y, m] = ymdToday.split("-");
      const day25 = `${y}-${m}-25`;
      // When today is the 26th in Nov 2026, day25 = 2026-11-25
      pass(
        "18a relative today/yesterday/tomorrow",
        parseWorklistDateExpression("today encounter list").dos === ymdToday &&
          parseWorklistDateExpression("yesterday encounter list").dos ===
            ymdYesterday &&
          parseWorklistDateExpression("tomorrow encounter list").dos ===
            ymdTomorrow,
      );
      pass(
        "18b natural month-day forms",
        detectPracticeWorklistIntent("all 25 nov encounter list")?.dos ===
          day25 &&
          detectPracticeWorklistIntent("all 25 november encounter list")
            ?.dos === day25 &&
          detectPracticeWorklistIntent("encounters for november 25")?.dos ===
            day25,
      );
      pass(
        "18c ISO and DMY slash dates",
        detectPracticeWorklistIntent(`${day25} encounter list`)?.dos ===
          day25 &&
          detectPracticeWorklistIntent("25/11/2026 encounter list")?.dos ===
            "2026-11-25",
      );
      const afterToday = resolveWorklistFilters("all 25 nov encounter list", {
        dos: ymdToday,
        kind: "encounters",
        seen: SEEN_FILTER.ANY,
        sidelist: SIDELIST_FILTER.ANY,
        assignment: ASSIGNMENT_FILTER.ANY,
        noteFilter: NOTE_FILTER.ANY,
        mineOnly: false,
        limit: 10,
        offset: 0,
      });
      pass(
        "18d explicit date overrides prior today DOS",
        afterToday?.dos === day25 && !afterToday?.dateError,
      );
      const afterOther = resolveWorklistFilters(
        "all 25 november encounter list",
        { dos: "2026-11-01", kind: "encounters", limit: 10, offset: 0 },
      );
      pass(
        "18e explicit date overrides prior different DOS",
        afterOther?.dos === day25,
      );
      pass(
        "18f invalid month-day asks clarification (no today fallback)",
        detectPracticeWorklistIntent("all 31 nov encounter list")?.dateError &&
          detectPracticeWorklistIntent("all 31 nov encounter list")?.dos ==
            null &&
          resolveWorklistFilters("all 31 nov encounter list", {
            dos: ymdToday,
          })?.dos == null,
      );
      pass(
        "18g ambiguous slash date asks clarification",
        /ambiguous/i.test(
          detectPracticeWorklistIntent("encounters for 05/06/2026")
            ?.dateError || "",
        ),
      );

      const capturedDos = [];
      const origExecute = pool.execute.bind(pool);
      pool.execute = async (sql, params = []) => {
        if (/date_of_service::date = \?::date/i.test(String(sql))) {
          capturedDos.push(params[1]);
        }
        return origExecute(sql, params);
      };
      const listToday = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("all today encounter list", null),
      );
      const listYest = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("yesterday encounter list", null),
      );
      const listNov25 = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("all 25 nov encounter list", {
          dos: ymdToday,
        }),
      );
      pool.execute = origExecute;
      pass(
        "18h SQL DOS params match resolved dates",
        capturedDos.includes(ymdToday) &&
          capturedDos.includes(ymdYesterday) &&
          capturedDos.includes(day25),
        JSON.stringify(capturedDos),
      );
      pass(
        "18i returned rows match DOS filter",
        listToday.rows.every((r) => r.dateOfService === ymdToday) &&
          listYest.total >= 1 &&
          listYest.rows.every((r) => r.dateOfService === ymdYesterday) &&
          listYest.rows.some((r) => r.encounterId === encYesterday) &&
          listNov25.rows.every((r) => r.dateOfService === day25),
        `today=${listToday.total} yest=${listYest.total} nov25=${listNov25.total}`,
      );
      pass(
        "18j response message uses resolved DOS not prior today",
        new RegExp(`date ${day25.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(
          listNov25.message || "",
        ) && !new RegExp(`date ${ymdToday}`).test(listNov25.message || ""),
        listNov25.message,
      );

      const modelMe = sanitizeWorklistFilters({
        mineOnly: false,
        physicianName: "me",
        dos: today(),
      });
      pass(
        "17s model physicianName me cannot override auth self-scope",
        modelMe?.mineOnly === true && modelMe?.physicianName == null,
      );

      const mergedKeepMine = mergeWorklistFilters(priorMine, {
        dos: today(),
        mineOnly: false,
        physicianName: null,
        seen: SEEN_FILTER.ANY,
        sidelist: SIDELIST_FILTER.ANY,
        assignment: ASSIGNMENT_FILTER.ANY,
        noteFilter: NOTE_FILTER.ANY,
        limit: 10,
        offset: 0,
      });
      pass(
        "17t merge does not drop mineOnly when follow-up omits self-scope",
        mergedKeepMine?.mineOnly === true &&
          mergedKeepMine?.dos === today(),
      );

      // Stale conversation filters must not poison a new full worklist ask.
      const askTodayMine = "Show today's encounters assigned to me.";
      const priorUnseenOnly = detectPracticeWorklistIntent(
        "show unseen encounters",
      );
      const priorSeenOnly = detectPracticeWorklistIntent("show seen encounters");
      const priorUnassignedOnly = detectPracticeWorklistIntent(
        "show unassigned encounters",
      );
      const afterUnseen = resolveWorklistFilters(
        askTodayMine,
        priorUnseenOnly,
      );
      const afterSeen = resolveWorklistFilters(askTodayMine, priorSeenOnly);
      const afterUnassigned = resolveWorklistFilters(
        askTodayMine,
        priorUnassignedOnly,
      );
      const freshTodayMine = resolveWorklistFilters(askTodayMine, null);
      pass(
        "17t2 prior unseen must not stick on today's encounters assigned to me",
        afterUnseen?.seen === SEEN_FILTER.ANY &&
          afterUnseen?.mineOnly === true &&
          afterUnseen?.dos === today() &&
          afterUnseen?.assignment === ASSIGNMENT_FILTER.ANY &&
          afterUnseen?.sidelist === SIDELIST_FILTER.ANY &&
          JSON.stringify({
            dos: afterUnseen?.dos,
            seen: afterUnseen?.seen,
            mineOnly: afterUnseen?.mineOnly,
          }) ===
            JSON.stringify({
              dos: freshTodayMine?.dos,
              seen: freshTodayMine?.seen,
              mineOnly: freshTodayMine?.mineOnly,
            }),
        JSON.stringify({
          afterUnseen: {
            dos: afterUnseen?.dos,
            seen: afterUnseen?.seen,
            mineOnly: afterUnseen?.mineOnly,
            sidelist: afterUnseen?.sidelist,
          },
          fresh: {
            dos: freshTodayMine?.dos,
            seen: freshTodayMine?.seen,
            mineOnly: freshTodayMine?.mineOnly,
          },
        }),
      );
      pass(
        "17t3 prior seen must not stick on today's encounters assigned to me",
        afterSeen?.seen === SEEN_FILTER.ANY &&
          afterSeen?.mineOnly === true &&
          afterSeen?.dos === today(),
      );
      pass(
        "17t4 prior unassigned must not stick; mineOnly wins",
        afterUnassigned?.assignment === ASSIGNMENT_FILTER.ANY &&
          afterUnassigned?.mineOnly === true &&
          afterUnassigned?.seen === SEEN_FILTER.ANY &&
          afterUnassigned?.dos === today(),
      );
      pass(
        "17t5 explicit unseen / seen / all today still work after prior filters",
        resolveWorklistFilters(
          "Show today's unseen encounters assigned to me.",
          priorSeenOnly,
        )?.seen === SEEN_FILTER.UNSEEN &&
          resolveWorklistFilters(
            "Show today's seen encounters assigned to me.",
            priorUnseenOnly,
          )?.seen === SEEN_FILTER.SEEN &&
          resolveWorklistFilters(
            "Show all today's encounters.",
            priorUnseenOnly,
          )?.seen === SEEN_FILTER.ANY &&
          resolveWorklistFilters(
            "Show today's unassigned encounters.",
            priorUnseenOnly,
          )?.assignment === ASSIGNMENT_FILTER.UNASSIGNED &&
          resolveWorklistFilters(
            "Show yesterday's encounters assigned to me.",
            priorUnseenOnly,
          )?.dos === shiftYmd(today(), -1) &&
          resolveWorklistFilters(
            "Show yesterday's encounters assigned to me.",
            priorUnseenOnly,
          )?.seen === SEEN_FILTER.ANY,
      );

      // Pagination still preserves prior unseen after an unseen list.
      const unseenPage = {
        ...priorUnseenOnly,
        dos: today(),
        mineOnly: true,
        limit: 10,
        offset: 0,
      };
      const nextAfterUnseen = resolveWorklistFilters("next page", unseenPage, {
        priorTotal: 25,
      });
      pass(
        "17t6 next page preserves unseen + mineOnly from prior collection",
        nextAfterUnseen?.seen === SEEN_FILTER.UNSEEN &&
          nextAfterUnseen?.mineOnly === true &&
          nextAfterUnseen?.dos === today() &&
          nextAfterUnseen?.offset === 10,
      );

      // SQL: after stale unseen collection, today+mine returns seen+unseen actor rows.
      const staleUnseenCollection = {
        kind: "PRACTICE_WORKLIST",
        filter: priorUnseenOnly,
        encounterIds: [enc1],
        total: 1,
        practiceId: practiceA,
      };
      const sqlAfterStale = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters(askTodayMine, staleUnseenCollection.filter),
      );
      pass(
        "17t7 SQL after stale unseen returns actor today rows (seen ANY)",
        sqlAfterStale.total === 1 &&
          sqlAfterStale.rows[0]?.encounterId === encMine &&
          sqlAfterStale.collectionRef?.filter?.seen === SEEN_FILTER.ANY &&
          sqlAfterStale.collectionRef?.filter?.mineOnly === true &&
          !/unseen/i.test(sqlAfterStale.message || ""),
        `total=${sqlAfterStale.total} msg=${(sqlAfterStale.message || "").slice(0, 120)}`,
      );

      // Handler + session collectionRef: same conversation must clear stale unseen.
      const priorUnseenCollection = {
        kind: "PRACTICE_WORKLIST",
        filter: {
          ...priorUnseenOnly,
          dos: today(),
          mineOnly: true,
        },
        encounterIds: [enc1],
        total: 1,
        practiceId: practiceA,
      };
      const handledAfterUnseen = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx(),
        prompt: askTodayMine,
        history: [],
        priorCollectionRef: priorUnseenCollection,
      });
      const handledFresh = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx(),
        prompt: askTodayMine,
        history: [],
        priorCollectionRef: null,
      });
      pass(
        "17t8 handler prior unseen collection does not stick (same as fresh)",
        handledAfterUnseen?.collectionRef?.filter?.seen === SEEN_FILTER.ANY &&
          handledAfterUnseen?.collectionRef?.filter?.mineOnly === true &&
          handledAfterUnseen?.collectionRef?.filter?.dos === today() &&
          handledFresh?.collectionRef?.filter?.seen === SEEN_FILTER.ANY &&
          handledAfterUnseen?.result?.total === handledFresh?.result?.total &&
          !/unseen/i.test(String(handledAfterUnseen?.message || "")),
        JSON.stringify({
          after: {
            seen: handledAfterUnseen?.collectionRef?.filter?.seen,
            mineOnly: handledAfterUnseen?.collectionRef?.filter?.mineOnly,
            total: handledAfterUnseen?.result?.total,
          },
          fresh: {
            seen: handledFresh?.collectionRef?.filter?.seen,
            total: handledFresh?.result?.total,
          },
        }),
      );

      const handledAfterSeen = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx(),
        prompt: askTodayMine,
        priorCollectionRef: {
          kind: "PRACTICE_WORKLIST",
          filter: priorSeenOnly,
          encounterIds: [],
          total: 0,
          practiceId: practiceA,
        },
      });
      const handledAfterUnassigned = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx(),
        prompt: askTodayMine,
        priorCollectionRef: {
          kind: "PRACTICE_WORKLIST",
          filter: priorUnassignedOnly,
          encounterIds: [],
          total: 0,
          practiceId: practiceA,
        },
      });
      pass(
        "17t9 handler prior seen/unassigned cleared by today's assigned-to-me",
        handledAfterSeen?.collectionRef?.filter?.seen === SEEN_FILTER.ANY &&
          handledAfterUnassigned?.collectionRef?.filter?.assignment ===
            ASSIGNMENT_FILTER.ANY &&
          handledAfterUnassigned?.collectionRef?.filter?.mineOnly === true,
      );

      const explicitAll = resolveWorklistFilters(
        "Show all today's encounters assigned to me.",
        priorUnseenOnly,
        { withProvenance: true },
      );
      pass(
        "17t10 explicit all encounters clears prior unseen (provenance)",
        explicitAll?.filters?.seen === SEEN_FILTER.ANY &&
          explicitAll?.filters?.mineOnly === true &&
          explicitAll?.provenance?.sources?.seen === "current_message" &&
          explicitAll?.provenance?.previous?.seen === SEEN_FILTER.UNSEEN &&
          explicitAll?.provenance?.resolved?.seen === SEEN_FILTER.ANY,
        JSON.stringify(explicitAll?.provenance?.sources || {}),
      );

      const otherConversation = resolveWorklistFilters(askTodayMine, null, {
        withProvenance: true,
      });
      pass(
        "17t11 different conversation (no prior) does not inherit unseen",
        otherConversation?.filters?.seen === SEEN_FILTER.ANY &&
          otherConversation?.provenance?.previous == null &&
          otherConversation?.provenance?.sources?.seen === "defaulted",
      );

      const mineAll = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("i want encounter thats Physician is me", null),
      );
      pass(
        "17u all encounters assigned to me (SQL mineOnly)",
        mineAll.total === 1 &&
          mineAll.rows[0].encounterId === encMine &&
          mineAll.rows.every((r) => r.providerId === actorId),
        `total=${mineAll.total}`,
      );

      const followUpToday = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("of today", priorMine),
      );
      pass(
        "17v follow-up of today SQL still actor-scoped",
        followUpToday.total === 1 &&
          followUpToday.rows[0].encounterId === encMine,
        `total=${followUpToday.total}`,
      );

      const priorCollection = buildCollectionRef({
        filters: { ...priorMine, dos: null },
        encounterIds: [encMine],
        total: 1,
        practiceId: practiceA,
      });
      const handledFollowUp = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx(),
        prompt: "of today",
        history: [],
        priorCollectionRef: priorCollection,
      });
      pass(
        "17w handler follow-up of today uses priorCollectionRef",
        handledFollowUp?.collectionRef?.filter?.mineOnly === true &&
          handledFollowUp?.collectionRef?.filter?.dos === today() &&
          /assigned to you|today/i.test(String(handledFollowUp?.message || "")),
        `msg=${String(handledFollowUp?.message || "").slice(0, 80)}`,
      );

      const dispatched = await dispatchToHandler({
        patientData: null,
        history: [],
        prompt: "of today",
        classification: {
          intent: INTENTS.PRACTICE_WORKFLOW,
          source: "test",
        },
        clinicalContext: practiceCtx(),
        pool,
        collectionRef: priorCollection,
      });
      pass(
        "17x dispatch follow-up preserves physician self-scope",
        typeof dispatched === "string" &&
          /assigned to you|today/i.test(dispatched) &&
          !/could not determine the filters/i.test(dispatched),
        `msg=${String(dispatched || "").slice(0, 80)}`,
      );

      const otherPhysDetect = detectPracticeWorklistIntent(
        "Show today's encounters assigned to another physician.",
      );
      pass(
        "17y another physician is otherPhysiciansOnly (not name LIKE)",
        otherPhysDetect?.otherPhysiciansOnly === true &&
          otherPhysDetect?.mineOnly !== true &&
          otherPhysDetect?.physicianName == null &&
          otherPhysDetect?.dos === today() &&
          otherPhysDetect?.assignment === ASSIGNMENT_FILTER.ASSIGNED,
      );

      const otherPhysToday = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters(
          "Show today's encounters assigned to another physician.",
          null,
        ),
      );
      // Fixtures: enc2 + enc3 are Smith; encMine is actor; enc1 unassigned.
      pass(
        "17z today other-physician encounters exclude me and unassigned",
        otherPhysToday.total === 2 &&
          otherPhysToday.rows.every((r) => r.providerId === providerSmith) &&
          !otherPhysToday.rows.some((r) => r.providerId === actorId) &&
          !otherPhysToday.rows.some((r) => r.providerId == null) &&
          !otherPhysToday.rows.some((r) => r.encounterId === encMine),
        `total=${otherPhysToday.total} ids=${otherPhysToday.rows
          .map((r) => r.encounterId)
          .join(",")}`,
      );

      const unassignedToday = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("show unassigned encounters today", null),
      );
      pass(
        "17ab today unassigned encounters",
        unassignedToday.total === 1 &&
          unassignedToday.rows[0].encounterId === enc1 &&
          unassignedToday.rows[0].providerId == null,
        `total=${unassignedToday.total}`,
      );

      const allOtherAssigned = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters(
          "show encounters assigned to other physicians",
          null,
        ),
      );
      pass(
        "17ac all assigned excluding me",
        allOtherAssigned.total === 2 &&
          allOtherAssigned.rows.every((r) => r.providerId === providerSmith),
        `total=${allOtherAssigned.total}`,
      );

      const asSmithOther = await getPracticeEncounterWorklist(
        pool,
        practiceCtx({ actorId: providerSmith }),
        {
          dos: today(),
          otherPhysiciansOnly: true,
        },
      );
      // As Smith: Smith-owned rows excluded; actor-owned encMine remains "another physician"
      pass(
        "17ad as Smith, otherPhysiciansOnly excludes Smith-owned rows",
        asSmithOther.total === 1 &&
          asSmithOther.rows[0].encounterId === encMine &&
          asSmithOther.rows[0].providerId === actorId &&
          !asSmithOther.rows.some((r) => r.providerId === providerSmith),
        `total=${asSmithOther.total}`,
      );

      const trulyEmptyOther = await getPracticeEncounterWorklist(
        pool,
        practiceCtx({ actorId: providerSmith }),
        {
          dos: today(),
          otherPhysiciansOnly: true,
          // Force a provider that doesn't exist among remaining rows
          search: "ZZZ-NO-MATCH",
        },
      );
      pass(
        "17ad2 no other physician encounters available",
        trulyEmptyOther.total === 0,
        `total=${trulyEmptyOther.total}`,
      );

      const otherThenUnseen = resolveWorklistFilters("only unseen", {
        dos: today(),
        otherPhysiciansOnly: true,
        mineOnly: false,
        physicianName: null,
        assignment: ASSIGNMENT_FILTER.ASSIGNED,
        seen: SEEN_FILTER.ANY,
        sidelist: SIDELIST_FILTER.ANY,
        noteFilter: NOTE_FILTER.ANY,
        limit: 10,
        offset: 0,
      });
      pass(
        "17ae follow-up only unseen preserves otherPhysiciansOnly",
        otherThenUnseen?.otherPhysiciansOnly === true &&
          otherThenUnseen?.dos === today() &&
          otherThenUnseen?.seen === SEEN_FILTER.UNSEEN &&
          otherThenUnseen?.mineOnly !== true &&
          otherThenUnseen?.physicianName == null,
      );

      const otherUnseenSql = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        otherThenUnseen,
      );
      // Unseen defaults exclude sidelist; fixtures only have Smith unseen on sidelist (enc3)
      // and Smith completed non-sidelist (enc2) — so intersection is empty.
      pass(
        "17af other-physician + unseen excludes me/completed; empty when only sidelist unseen",
        otherUnseenSql.total === 0 &&
          !otherUnseenSql.rows.some((r) => r.providerId === actorId) &&
          !otherUnseenSql.rows.some((r) => r.encounterId === enc2),
        `total=${otherUnseenSql.total}`,
      );

      const otherUnseenIncludeSide = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        {
          ...otherThenUnseen,
          sidelist: SIDELIST_FILTER.ANY,
        },
      );
      pass(
        "17af2 other-physician unseen including sidelist returns Smith unseen",
        otherUnseenIncludeSide.total === 1 &&
          otherUnseenIncludeSide.rows[0].encounterId === enc3 &&
          otherUnseenIncludeSide.rows[0].providerId === providerSmith,
        `total=${otherUnseenIncludeSide.total}`,
      );

      const otherWrongPractice = await getPracticeEncounterWorklist(
        pool,
        practiceCtx({ practiceId: practiceB }),
        resolveWorklistFilters(
          "Show today's encounters assigned to another physician.",
          null,
        ),
      );
      pass(
        "17ag other-physician practice isolation",
        otherWrongPractice.total === 0 &&
          !otherWrongPractice.rows.some((r) =>
            [enc2, enc3, encMine].includes(r.encounterId),
          ),
        `total=${otherWrongPractice.total}`,
      );

      pass(
        "17ah sanitize blocks physicianName 'another physician'",
        sanitizeWorklistFilters({
          physicianName: "another physician",
          mineOnly: false,
        })?.otherPhysiciansOnly === true &&
          sanitizeWorklistFilters({
            physicianName: "another physician",
          })?.physicianName == null,
      );
    }

    console.log("\n=== UNIT: authz / isolation ===");
    {
      let denied = false;
      try {
        await getPracticeEncounterWorklist(pool, createClinicalContext({
          actorId: null,
          practiceId: practiceA,
        }), { dos: today() });
      } catch (e) {
        denied = e.status === 401 || /Unauthorized/i.test(e.message);
      }
      pass("18 missing JWT / actor denied", denied);

      let noPractice = false;
      try {
        await getPracticeEncounterWorklist(
          pool,
          createClinicalContext({ actorId, practiceId: null }),
          { dos: today() },
        );
      } catch (e) {
        noPractice = e.status === 403 || /Practice/i.test(e.message);
      }
      pass("19 missing practice denied", noPractice);

      const wrongPractice = await getPracticeEncounterWorklist(
        pool,
        practiceCtx({ practiceId: practiceB }),
        { dos: today() },
      );
      pass(
        "20 wrong practice isolation (no practice A rows)",
        wrongPractice.total === 1 &&
          wrongPractice.rows[0].encounterId === encOtherPractice,
      );

      let badLoc = false;
      try {
        await getPracticeEncounterWorklist(pool, practiceCtx(), {
          dos: today(),
          locationId: locB,
        });
      } catch (e) {
        badLoc = e.status === 403 || /Location/i.test(e.message);
      }
      pass("21 unauthorized location denied", badLoc);

      const msg = formatWorklistMessage({
        total: 2,
        rows: [
          {
            encounterId: enc1,
            patientName: "Ann Alpha",
            mrn: "MRN-A",
            dateOfServiceDisplay: today(),
            providerName: null,
            visitStatus: "Not Seen",
            isSidelist: false,
          },
          {
            encounterId: enc2,
            patientName: "Ann Alpha",
            mrn: "MRN-A",
            dateOfServiceDisplay: today(),
            providerName: "Jane Smith",
            visitStatus: "Completed",
            isSidelist: false,
          },
        ],
        filters: { dos: today(), seen: SEEN_FILTER.ANY },
        limit: 10,
        offset: 0,
      });
      pass(
        "22 presentation includes count + stable encounter ids",
        /Found 2 matching/i.test(msg) &&
          msg.includes(enc1) &&
          msg.includes(enc2) &&
          !/SOAP|assessment and plan/i.test(msg),
      );

      const collection = buildCollectionRef({
        filters: { dos: today() },
        encounterIds: [enc1, enc2],
        total: 2,
        practiceId: practiceA,
      });
      pass(
        "23 collection ref for future bulk (read-only)",
        collection.kind === "PRACTICE_WORKLIST" &&
          collection.encounterIds.length === 2 &&
          collection.practiceId === practiceA,
      );
    }

    console.log("\n=== UNIT: handler / regressions ===");
    {
      writeCalls = 0;
      const handled = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx(),
        prompt: "Show all unseen encounters today",
      });
      pass(
        "24 handler returns unseen worklist",
        /Found \d+ matching/i.test(handled.message) &&
          handled.collectionRef?.encounterIds &&
          writeCalls === 0,
      );

      const noPatient = await dispatchToHandler({
        patientData: { patient: null },
        history: [],
        prompt: "Show today's encounters",
        classification: {
          intent: INTENTS.PRACTICE_WORKFLOW,
          confidence: 0.9,
          requiresPatient: false,
        },
        clinicalContext: practiceCtx(),
        pool,
      });
      pass(
        "25 missing patient context still works for PRACTICE_WORKFLOW",
        typeof noPatient === "string" && /Found|matching|0 matching/i.test(noPatient),
      );

      let general = null;
      let generalErr = null;
      try {
        general = await dispatchToHandler({
          patientData: { patient: null },
          history: [],
          prompt: "Explain Big-O notation",
          classification: {
            intent: INTENTS.GENERAL,
            confidence: 0.9,
            requiresPatient: false,
          },
          clinicalContext: practiceCtx(),
          pool: null,
        });
      } catch (err) {
        // Offline/CI without a live Gemini credential — still must not force worklist.
        generalErr = err;
      }
      pass(
        "26 general conversation regression (no worklist forced)",
        (typeof general === "string" && !/Found \d+ matching/i.test(general)) ||
          (generalErr && !/matching encounters/i.test(String(generalErr.message || ""))),
      );

      const patientBound = createClinicalContext({
        actorId,
        practiceId: practiceA,
        patientId: patientA,
        epoch: 2,
      });
      pass(
        "27 patient-bound session still has patient scope",
        hasAuthorizedPatientScope(patientBound) === true,
      );

      pass(
        "28 no accidental clinical write calls",
        writeCalls === 0,
      );

      const tz = clinicTodayYmd(new Date(`${today()}T23:30:00Z`));
      pass(
        "29 timezone helper returns YYYY-MM-DD",
        /^\d{4}-\d{2}-\d{2}$/.test(tz),
      );

      pass(
        "30 detect unsigned notes intent",
        detectPracticeWorklistIntent("Show all unsigned notes")
          ?.noteFilter === NOTE_FILTER.UNSIGNED,
      );
    }

    console.log("\n=== UNIT: pagination pages (16/20/25/30) ===");
    {
      const dos = today();
      const baseFilter = {
        dos,
        kind: "encounters",
        seen: SEEN_FILTER.ANY,
        sidelist: SIDELIST_FILTER.ANY,
        assignment: ASSIGNMENT_FILTER.ANY,
        noteFilter: NOTE_FILTER.ANY,
        mineOnly: false,
        limit: 10,
        offset: 0,
      };

      function fakeRows(total, offset, limit) {
        const start = offset;
        const end = Math.min(total, offset + limit);
        return Array.from({ length: Math.max(0, end - start) }, (_, i) => ({
          encounterId: `id-${start + i + 1}`,
          patientName: `Patient ${start + i + 1}`,
          mrn: `MRN-${start + i + 1}`,
          dateOfService: dos,
          dateOfServiceDisplay: dos,
          providerName: null,
          visitStatus: "Not Seen",
          isSidelist: false,
          notesSigned: false,
        }));
      }

      for (const total of [16, 20, 25, 30]) {
        const expectedRemaining = Math.max(0, total - 10);
        const expectedPage2Count = Math.min(10, expectedRemaining);
        const expectedRemainingLimit = Math.min(10, expectedRemaining);
        const page1Rows = fakeRows(total, 0, 10);
        const page1Msg = formatWorklistMessage({
          total,
          rows: page1Rows,
          filters: baseFilter,
          limit: 10,
          offset: 0,
        });
        const nextFilters = resolveWorklistFilters("next page", baseFilter, {
          priorTotal: total,
        });
        const remainingFilters = resolveWorklistFilters(
          "show remaining encounters",
          baseFilter,
          { priorTotal: total },
        );
        const next10 = resolveWorklistFilters("next 10", baseFilter, {
          priorTotal: total,
        });
        const prevFrom2 = resolveWorklistFilters(
          "previous page",
          { ...baseFilter, offset: 10 },
          { priorTotal: total },
        );
        const page2Rows = fakeRows(total, 10, nextFilters.limit);
        const page2Msg = formatWorklistMessage({
          total,
          rows: page2Rows,
          filters: nextFilters,
          limit: nextFilters.limit,
          offset: nextFilters.offset,
        });
        const remRows = fakeRows(
          total,
          remainingFilters.offset,
          remainingFilters.limit,
        );

        // Simulate walking pages with resolved filters only (no SQL)
        const seen = new Set();
        let filters = { ...baseFilter };
        let okWalk = true;
        let pages = 0;
        while (pages < 10) {
          const rows = fakeRows(total, filters.offset, filters.limit);
          pages += 1;
          for (const r of rows) {
            if (seen.has(r.encounterId)) okWalk = false;
            seen.add(r.encounterId);
          }
          if (!rows.length || filters.offset + rows.length >= total) break;
          filters = resolveWorklistFilters("next page", filters, {
            priorTotal: total,
          });
        }

        // Final partial page after repeated next from offset 0
        let walk = { ...baseFilter };
        while (walk.offset + 10 < total) {
          walk = resolveWorklistFilters("next page", walk, { priorTotal: total });
        }
        const expectedFinalOffset = Math.floor((total - 1) / 10) * 10;
        const expectedFinalCount = total - expectedFinalOffset;
        const finalRows = fakeRows(total, walk.offset, walk.limit);

        pass(
          `31a page1 messaging total=${total}`,
          new RegExp(`Found ${total} matching`).test(page1Msg) &&
            /Showing 1–10 of/.test(page1Msg) &&
            new RegExp(`Remaining: ${expectedRemaining}`).test(page1Msg) &&
            /Next page offset: 10/.test(page1Msg) &&
            /Bulk actions[\s\S]*this page/.test(page1Msg),
          page1Msg.split("\n").slice(0, 4).join(" | "),
        );
        pass(
          `31b next/remaining/prev filters total=${total}`,
          nextFilters?.offset === 10 &&
            nextFilters?.dos === dos &&
            nextFilters?.limit === 10 &&
            remainingFilters?.offset === 10 &&
            remainingFilters?.limit === expectedRemainingLimit &&
            remainingFilters?.dos === dos &&
            next10?.offset === 10 &&
            next10?.limit === 10 &&
            prevFrom2?.offset === 0 &&
            remRows.length === expectedRemainingLimit &&
            page2Rows.length === expectedPage2Count &&
            new RegExp(
              `Showing 11–${10 + expectedPage2Count} of ${total}`,
            ).test(page2Msg) &&
            !page2Rows.some((r) =>
              page1Rows.some((a) => a.encounterId === r.encounterId),
            ),
          `nextOff=${nextFilters?.offset} remLimit=${remainingFilters?.limit}`,
        );
        pass(
          `31c walk + final partial page total=${total}`,
          okWalk &&
            seen.size === total &&
            walk.offset === expectedFinalOffset &&
            finalRows.length === expectedFinalCount,
          `seen=${seen.size} final=${finalRows.length} walkOff=${walk.offset}`,
        );
      }

      // Live SQL pagination against existing memory pool (no duplicates across pages)
      const live = await getPracticeEncounterWorklist(pool, practiceCtx(), {
        dos: today(),
        limit: 2,
        offset: 0,
      });
      const liveNext = await getPracticeEncounterWorklist(
        pool,
        practiceCtx(),
        resolveWorklistFilters("next page", live.collectionRef.filter, {
          priorTotal: live.total,
        }),
      );
      const liveIds = new Set(live.rows.map((r) => r.encounterId));
      pass(
        "31d live SQL next page has no duplicates",
        live.rows.length === 2 &&
          liveNext.rows.every((r) => !liveIds.has(r.encounterId)) &&
          liveNext.collectionRef.filter.offset === 2 &&
          liveNext.collectionRef.filter.dos === today(),
      );

      pass(
        "31e show remaining encounters is pagination not fresh list",
        detectWorklistPaginationFollowUp("show remaining encounters")
          ?.pagination === "remaining" &&
          resolveWorklistFilters(
            "show remaining encounters",
            { ...baseFilter, dos },
            { priorTotal: 16 },
          )?.offset === 10 &&
          detectWorklistPaginationFollowUp("next 10")?.pageSize === 10,
      );
    }

    console.log("\n=== UNIT: patient-scoped encounter list ===");
    {
      const thisPatientPrompt = "encounter list of this patient";
      pass(
        "32a detect patient-scoped encounter list prompt",
        isPatientScopedEncounterListPrompt(thisPatientPrompt) === true &&
          isPatientScopedEncounterListPrompt("show today's encounters") ===
            false &&
          isPatientScopedEncounterListPrompt(
            "show encounters for this patient",
          ) === true,
      );

      const detected = detectPracticeWorklistIntent(thisPatientPrompt);
      pass(
        "32b detect sets patientScopeRequired and clears search",
        detected?.patientScopeRequired === true &&
          detected?.search == null &&
          detected?.patientId == null,
      );

      pass(
        "32c deterministic intent is ENCOUNTER_LIST for this patient",
        classifyIntentDeterministic(thisPatientPrompt).intent ===
          INTENTS.ENCOUNTER_LIST,
      );

      const patientCtxA = practiceCtx({ patientId: patientA });
      const clauses = buildFilterClauses(
        {
          patientId: patientA,
          patientScopeRequired: true,
          seen: SEEN_FILTER.ANY,
          sidelist: SIDELIST_FILTER.ANY,
          assignment: ASSIGNMENT_FILTER.ANY,
          noteFilter: NOTE_FILTER.ANY,
          mineOnly: false,
        },
        patientCtxA,
      );
      pass(
        "32d SQL clauses bind e.patient_id for list+count",
        /e\.patient_id = \?/.test(clauses.whereSql) &&
          clauses.params[0] === practiceA &&
          clauses.params[1] === patientA,
      );

      const scopedList = await getPracticeEncounterWorklist(
        pool,
        patientCtxA,
        {
          patientId: patientA,
          patientScopeRequired: true,
          limit: 50,
          offset: 0,
        },
      );
      const scopedIds = scopedList.rows.map((r) => r.encounterId);
      const allPatientIds = new Set(scopedList.rows.map((r) => r.patientId));
      pass(
        "32e result IDs and count belong only to requested patient",
        scopedList.total >= 1 &&
          scopedList.rows.every((r) => r.patientId === patientA) &&
          allPatientIds.size === 1 &&
          !scopedIds.includes(enc3) &&
          !scopedIds.includes(encMine) &&
          scopedList.collectionRef?.filter?.patientId === patientA &&
          /this patient/i.test(scopedList.message),
      );

      const emptyPatient = "99999999-9999-4999-8999-999999999999";
      const zeroList = await getPracticeEncounterWorklist(
        pool,
        practiceCtx({ patientId: emptyPatient }),
        {
          patientId: emptyPatient,
          patientScopeRequired: true,
          limit: 10,
          offset: 0,
        },
      );
      pass(
        "32f zero encounters for patient with no rows",
        zeroList.total === 0 &&
          /Found 0 matching encounters/i.test(zeroList.message) &&
          zeroList.collectionRef?.filter?.patientId === emptyPatient,
      );

      const noPatientAsk = await handlePracticeWorklist({
        pool,
        clinicalContext: practiceCtx({ patientId: null }),
        prompt: thisPatientPrompt,
        forcePatientScope: true,
      });
      pass(
        "32g no selected patient asks to select/search",
        /select a patient/i.test(noPatientAsk.message) &&
          noPatientAsk.collectionRef == null,
      );

      const page1 = await handlePracticeWorklist({
        pool,
        clinicalContext: patientCtxA,
        prompt: thisPatientPrompt,
        forcePatientScope: true,
      });
      const page2 = await handlePracticeWorklist({
        pool,
        clinicalContext: patientCtxA,
        prompt: "next page",
        priorCollectionRef: page1.collectionRef,
        forcePatientScope: true,
      });
      pass(
        "32h next page preserves patientId filter",
        page1.collectionRef?.filter?.patientId === patientA &&
          page2.collectionRef?.filter?.patientId === patientA &&
          page2.result?.rows?.every((r) => r.patientId === patientA) !== false,
      );

      const patientCtxB = practiceCtx({ patientId: patientB });
      const listB = await handlePracticeWorklist({
        pool,
        clinicalContext: patientCtxB,
        prompt: thisPatientPrompt,
        forcePatientScope: true,
        priorCollectionRef: page1.collectionRef,
      });
      pass(
        "32i switch patient A→B uses patient B only",
        listB.collectionRef?.filter?.patientId === patientB &&
          listB.result?.rows?.every((r) => r.patientId === patientB) &&
          !/Ann Alpha/i.test(listB.message),
      );

      const generalAfterPatient = await handlePracticeWorklist({
        pool,
        clinicalContext: patientCtxA,
        prompt: "show today's encounters",
        priorCollectionRef: page1.collectionRef,
      });
      pass(
        "32j patient list → today's list clears patient scope",
        generalAfterPatient.collectionRef?.filter?.patientId == null &&
          generalAfterPatient.collectionRef?.filter?.patientScopeRequired !==
            true &&
          /Bob Beta/i.test(generalAfterPatient.message),
      );

      const patientAfterGeneral = await handlePracticeWorklist({
        pool,
        clinicalContext: patientCtxA,
        prompt: thisPatientPrompt,
        forcePatientScope: true,
        priorCollectionRef: generalAfterPatient.collectionRef,
      });
      pass(
        "32k general list → patient list rebinds patientId",
        patientAfterGeneral.collectionRef?.filter?.patientId === patientA &&
          patientAfterGeneral.result?.rows?.every(
            (r) => r.patientId === patientA,
          ),
      );

      const dispatchScoped = await dispatchToHandler({
        patientData: { patient: { patient_id: patientA } },
        history: [],
        prompt: thisPatientPrompt,
        classification: {
          intent: INTENTS.ENCOUNTER_LIST,
          confidence: 0.99,
          requiresPatient: true,
        },
        clinicalContext: patientCtxA,
        pool,
      });
      pass(
        "32l ENCOUNTER_LIST dispatch uses patient-scoped worklist SQL",
        typeof dispatchScoped === "string" &&
          /Found \d+ matching encounter/i.test(dispatchScoped) &&
          /this patient/i.test(dispatchScoped) &&
          !/Bob Beta/i.test(dispatchScoped),
      );

      const dispatchPracticeMislabel = await dispatchToHandler({
        patientData: { patient: { patient_id: patientA } },
        history: [],
        prompt: thisPatientPrompt,
        classification: {
          intent: INTENTS.PRACTICE_WORKFLOW,
          confidence: 0.99,
          requiresPatient: false,
        },
        clinicalContext: patientCtxA,
        pool,
      });
      // PRACTICE_WORKFLOW path still binds patient when prompt is patient-scoped
      pass(
        "32m PRACTICE_WORKFLOW + this-patient prompt still SQL-scopes patient",
        typeof dispatchPracticeMislabel === "string" &&
          /this patient|select a patient|Found \d+ matching/i.test(
            dispatchPracticeMislabel,
          ) &&
          !/Bob Beta/i.test(dispatchPracticeMislabel),
      );

      const validation = validateWorklistCollection({
        collectionRef: page1.collectionRef,
        clinicalContext: patientCtxB,
      });
      pass(
        "32n collection validation fails closed on patient switch",
        validation.ok === false && validation.reason === "patient",
      );
    }
  } finally {
    backendApiClient.invokeRegisteredBackendMethod = origInvoke;
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length) {
    console.error("FAILED:", failed.map((f) => f.name).join(", "));
    process.exit(1);
  }
  console.log("Phase 1 practice worklist tests OK");
  process.exit(0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
