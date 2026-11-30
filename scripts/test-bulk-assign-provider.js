/**
 * Phase 2.3 — Bulk Physician Assignment
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-bulk-assign-provider.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
delete process.env.CHATBOT_TEST_ASSIGN_PERM;

const {
  INTENTS,
  classifyIntentDeterministic,
} = require("../router/questionRouter");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  buildCollectionRef,
  validateWorklistCollection,
  clinicTodayYmd,
  ASSIGNMENT_FILTER,
  SIDELIST_FILTER,
} = require("../services/practiceWorklistService");
const {
  detectBulkAssignProviderIntent,
  detectBulkAssignReviewIntent,
  extractBulkPhysicianName,
  isSourceMinePhrase,
  snapshotFingerprint,
  previewBulkAssignProvider,
  commitBulkAssignProvider,
  resolveBulkAssignTargets,
  BULK_ASSIGN_MAX,
  METHOD_NAME,
} = require("../services/actions/bulkAssignProviderAction");
const {
  detectBulkMarkSeenIntent,
} = require("../services/actions/bulkMarkSeenAction");
const {
  detectBulkSidelistWriteIntent,
} = require("../services/actions/bulkSidelistAction");
const {
  detectAssignProviderIntent,
  previewEncounterProviderAssignment,
} = require("../services/actions/encounterProviderAssignmentAction");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  handleBulkAssignProvider,
} = require("../handlers/bulkAssignProviderHandler");
const {
  handlePendingActionReply,
} = require("../handlers/actionHandler");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  clearMethodsForTests,
  getMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  isActionConfirmation,
} = require("../services/actions/encounterTargetResolver");
const { shiftYmd, SEEN_FILTER } = require("../services/practiceWorklistService");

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
const locA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const locB = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const enc1 = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const enc2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encOther = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const encSidelist = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const providerSmith = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const providerJones = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const providerSmithLocBOnly = "cccccccc-3333-4333-8333-cccccccccccc";

function practiceCtx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: null,
    epoch: 1,
    ...overrides,
  });
}

function patientCtx(patientId = patientA, overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId,
    epoch: 1,
    ...overrides,
  });
}

function makeEncounter(overrides = {}) {
  return {
    id: enc1,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "Inpatient",
    provider_id: null,
    resident_id: null,
    location_id: locA,
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    is_not_seen: true,
    date_of_service: clinicTodayYmd(),
    is_delete: false,
    is_signed_notes: false,
    is_sidelist: false,
    sidelist_reason: null,
    practice_id: practiceA,
    location_name: "Loc A",
    provider_name: null,
    provider_credential: null,
    patient_name: "Ann Alpha",
    mrn: "MRN-A",
    ...overrides,
  };
}

function makePool(encountersById) {
  return {
    async execute(sql, params = []) {
      const q = String(sql).replace(/\s+/g, " ").toLowerCase();

      if (q.includes("alter table") && q.includes("chatbot_action_requests")) {
        return [{ affectedRows: 0 }];
      }

      if (q.includes("chatbot_action_requests")) {
        const rows = global.__CHATBOT_TEST_ACTIONS__ || [];
        if (q.includes("insert into")) {
          // proposeAction param order:
          // id, actor, practice, patient, encounter, actionType, state, payload, preview, idem, epoch, expires
          let payload = params[7];
          if (typeof payload === "string") {
            try {
              payload = JSON.parse(payload);
            } catch {
              payload = {};
            }
          }
          const row = {
            id: params[0],
            actor_id: params[1],
            practice_id: params[2],
            patient_id: params[3],
            encounter_id: params[4],
            action_type: params[5],
            state: params[6],
            payload,
            preview_text: params[8],
            idempotency_key: params[9],
            expected_version: 1,
            context_epoch: params[10],
            expires_at: params[11],
          };
          global.__CHATBOT_TEST_ACTIONS__ = [...rows, row];
          return [{ affectedRows: 1 }];
        }
        if (q.includes("update chatbot_action_requests")) {
          // Common shapes:
          // reject/fail: state, error, id, actor
          // approve: state, idempotency, id, actor, ...
          // commit: state, resultJson, id, actor, expectedState
          const actionId = params[2];
          const actorBind = params[3];
          global.__CHATBOT_TEST_ACTIONS__ = rows.map((r) => {
            if (String(r.id) !== String(actionId)) return r;
            if (actorBind && String(r.actor_id) !== String(actorBind)) return r;
            const next = { ...r, state: params[0] };
            if (q.includes("result")) {
              try {
                next.result =
                  typeof params[1] === "string"
                    ? JSON.parse(params[1])
                    : params[1];
              } catch {
                next.result = params[1];
              }
            } else {
              next.error_message = params[1];
            }
            return next;
          });
          return [{ affectedRows: 1 }];
        }
        if (q.includes("where id = ?") && q.includes("actor_id = ?")) {
          const hit = rows.find(
            (r) =>
              String(r.id) === String(params[0]) &&
              String(r.actor_id) === String(params[1]),
          );
          return [hit ? [hit] : []];
        }
        // getLatestPreviewForActor — practice bulk (patient_id IS NULL)
        if (
          q.includes("patient_id is null") &&
          q.includes("state = ?") &&
          q.includes("expires_at")
        ) {
          const filtered = rows.filter(
            (r) =>
              String(r.actor_id) === String(params[0]) &&
              String(r.practice_id) === String(params[1]) &&
              (r.patient_id == null || r.patient_id === "") &&
              String(r.state) === String(params[2]),
          );
          filtered.sort((a, b) =>
            String(b.expires_at || "").localeCompare(String(a.expires_at || "")),
          );
          return [filtered];
        }
        return [rows];
      }

      // Patient-scoped loadAuthorizedEncounter (3 bind params)
      if (
        q.includes("from public.encounters e") &&
        q.includes("e.patient_id = ?") &&
        params.length >= 3
      ) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
        const row = encountersById[id];
        if (
          !row ||
          String(row.patient_id) !== String(patientId) ||
          String(row.practice_id) !== String(practiceId)
        ) {
          return [[]];
        }
        return [[row]];
      }

      // Practice-scoped loadAuthorizedEncounterInPractice (2 bind params)
      if (
        q.includes("from public.encounters e") &&
        q.includes("l.practice_id = ?") &&
        params.length === 2
      ) {
        const id = params[0];
        const practiceId = params[1];
        const row = encountersById[id];
        if (!row || String(row.practice_id) !== String(practiceId)) return [[]];
        if (row.is_delete) return [[]];
        return [[row]];
      }

      if (q.includes("update public.encounters") && q.includes("provider_id")) {
        const providerId = params[0];
        const id = params[1];
        const patientId = params[2];
        const row = encountersById[id];
        if (!row || String(row.patient_id) !== String(patientId)) {
          return [{ affectedRows: 0, rows: [] }];
        }
        row.provider_id = providerId;
        row.provider_name =
          providerId === providerSmith
            ? "Adam Smith"
            : providerId === providerJones
              ? "Bob Jones"
              : "Doc";
        return [{ affectedRows: 1, rows: [row] }];
      }

      if (q.includes("encounter_sessions") && q.includes("sent_for_billing")) {
        return [[]];
      }

      // Duplicate-provider DOS guard (narrow) — do not match worklist SELECTs
      // that also mention provider_id / date_of_service in the projection.
      if (
        q.includes("provider_id = ?") &&
        q.includes("date_of_service") &&
        q.includes("from public.encounters") &&
        !q.includes("as encounter_id") &&
        !q.includes("count(*)")
      ) {
        return [[]];
      }

      // Practice worklist COUNT / list used by resolveBulkAssignTargets
      if (
        q.includes("from public.encounters e") &&
        q.includes("l.practice_id = ?") &&
        (q.includes("count(*)") || q.includes("as encounter_id"))
      ) {
        const practiceId = params[0];
        let rows = Object.values(encountersById).filter(
          (e) =>
            String(e.practice_id) === String(practiceId) && !e.is_delete,
        );

        const patientBind = params.find(
          (p, i) =>
            i > 0 &&
            typeof p === "string" &&
            /^[0-9a-f-]{36}$/i.test(p) &&
            Object.values(encountersById).some(
              (e) => String(e.patient_id) === String(p),
            ),
        );
        if (/\be\.patient_id = \?/.test(q) && patientBind) {
          rows = rows.filter((e) => String(e.patient_id) === String(patientBind));
        }

        const dos = params.find((p) => /^\d{4}-\d{2}-\d{2}$/.test(String(p)));
        if (/date_of_service::date = \?::date/.test(q) && dos) {
          rows = rows.filter((e) => String(e.date_of_service) === String(dos));
        }

        if (/e\.provider_id is null/.test(q) && !/filter/.test(q)) {
          rows = rows.filter((e) => e.provider_id == null);
        }
        if (/provider_id = \? or e\.resident_id = \?/.test(q)) {
          const actor = params.find(
            (p) => p === actorId || p === providerSmith || p === providerJones,
          );
          rows = rows.filter(
            (e) => e.provider_id === actor || e.resident_id === actor,
          );
        }
        if (/not in \('seen', 'completed'\)/.test(q) && !/filter/.test(q)) {
          rows = rows.filter((e) => {
            const st = String(e.visit_status || "").toLowerCase();
            return st !== "seen" && st !== "completed";
          });
        }
        if (
          /in \('seen', 'completed'\)/.test(q) &&
          !/not in/.test(q) &&
          !/filter/.test(q)
        ) {
          rows = rows.filter((e) => {
            const st = String(e.visit_status || "").toLowerCase();
            return st === "seen" || st === "completed";
          });
        }
        if (/coalesce\(e\.is_sidelist, false\) = false/.test(q)) {
          rows = rows.filter((e) => !e.is_sidelist);
        }

        if (q.includes("count(*)") && !q.includes("filter")) {
          return [[{ total: rows.length }]];
        }

        const limit = Number(params[params.length - 2]) || 25;
        const offset = Number(params[params.length - 1]) || 0;
        const page = rows.slice(offset, offset + limit).map((e) => ({
          encounter_id: e.id,
          patient_id: e.patient_id,
          first_name: String(e.patient_name || "Patient").split(" ")[0],
          last_name: String(e.patient_name || "Patient")
            .split(" ")
            .slice(1)
            .join(" "),
          mrn: e.mrn,
          date_of_service: e.date_of_service,
          visit_status: e.visit_status,
          visit_type: e.visit_type,
          provider_id: e.provider_id,
          is_sidelist: e.is_sidelist,
          is_signed_notes: e.is_signed_notes,
          location_id: e.location_id,
          location_name: e.location_name,
          note_status: null,
          provider_name: e.provider_name,
        }));
        return [page];
      }

      // Worklist-style selects — return empty unless stubbed
      if (q.includes("count(*)") || q.includes("select")) {
        return [[]];
      }

      return [[]];
    },
  };
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();
  global.__CHATBOT_TEST_ACTIONS__ = [];

  // ── Intent detection ──────────────────────────────────────────
  pass(
    "1 extract physician name",
    extractBulkPhysicianName(
      "Assign Dr. Smith to all today's unassigned encounters",
    )?.toLowerCase().includes("smith"),
  );

  pass(
    "2 detect bulk assign",
    detectBulkAssignProviderIntent(
      "Assign Dr. Smith to all today's unassigned encounters",
    )?.action === "bulk_assign_provider",
  );

  pass(
    "3 detect first N",
    detectBulkAssignProviderIntent(
      "Assign Dr. Smith to the first five eligible encounters",
    )?.limit === 5,
  );

  pass(
    "4 detect review unassigned",
    detectBulkAssignReviewIntent("Show all unassigned encounters")
      ?.action === "bulk_assign_review",
  );

  pass(
    "5 detect can-be-assigned review",
    detectBulkAssignReviewIntent(
      "Show encounters that can be assigned to Dr. Smith",
    )?.action === "bulk_assign_review",
  );

  pass(
    "6 classify → BULK_ACTION assign",
    classifyIntentDeterministic(
      "Assign Dr. Smith to all today's unassigned encounters",
    ).intent === INTENTS.BULK_ACTION &&
      classifyIntentDeterministic(
        "Assign Dr. Smith to all today's unassigned encounters",
      ).methodName === METHOD_NAME,
  );

  pass(
    "7 single assign still distinct",
    detectAssignProviderIntent("Assign Dr. Smith to this encounter") !=
      null &&
      detectBulkAssignProviderIntent("Assign Dr. Smith to this encounter") ==
        null,
  );

  pass(
    "8 no resident bulk",
    detectBulkAssignProviderIntent(
      "Assign resident Jane to all today's encounters",
    ) == null,
  );

  pass(
    "9 no unassign bulk",
    detectBulkAssignProviderIntent(
      "Unassign physician from all today's encounters",
    ) == null,
  );

  pass(
    "10 mark-seen / sidelist still distinct",
    detectBulkMarkSeenIntent("Mark all today's unseen as seen") != null &&
      detectBulkSidelistWriteIntent(
        "Add all unseen encounters to Sidelist",
      ) != null &&
      detectBulkAssignProviderIntent("Mark all today's unseen as seen") ==
        null,
  );

  const selfPhrases = [
    "assign to me",
    "assign all to me",
    "assign these to me",
    "assign them to me",
    "assign all today's encounters to me",
    "assign all unassigned encounters to me",
  ];
  let selfOk = true;
  for (const phrase of selfPhrases) {
    const hit = detectBulkAssignProviderIntent(phrase);
    if (
      !hit ||
      hit.action !== "bulk_assign_provider" ||
      !hit.assignToSelf ||
      hit.physicianName != null ||
      extractBulkPhysicianName(phrase) != null
    ) {
      selfOk = false;
      pass(`10b self-assign detect: ${phrase}`, false, JSON.stringify(hit));
    }
  }
  pass(
    "10b self-assign follow-ups (to me / these / them / all)",
    selfOk,
  );

  pass(
    "10c assign to me classifies BULK_ACTION",
    classifyIntentDeterministic("assign to me").intent === INTENTS.BULK_ACTION &&
      classifyIntentDeterministic("assign to me").methodName === METHOD_NAME,
  );

  pass(
    "10d single this-encounter still not bulk",
    detectBulkAssignProviderIntent("assign this encounter to me") == null,
  );

  pass(
    "11 method registered",
    Boolean(getMethod(METHOD_NAME)),
  );

  // ── Provider resolution + preview ─────────────────────────────
  const encounters = {
    [enc1]: makeEncounter({ id: enc1, patient_id: patientA, patient_name: "Ann Alpha" }),
    [enc2]: makeEncounter({
      id: enc2,
      patient_id: patientB,
      patient_name: "Ben Beta",
      mrn: "MRN-B",
    }),
    [encSidelist]: makeEncounter({
      id: encSidelist,
      is_sidelist: true,
      patient_name: "Sid List",
    }),
    [encOther]: makeEncounter({
      id: encOther,
      practice_id: practiceB,
      location_id: locB,
      location_name: "Loc B",
    }),
  };

  global.__CHATBOT_TEST_PROVIDERS__ = ({ locationId }) => {
    if (String(locationId) === locA) {
      return [
        {
          id: providerSmith,
          first_name: "Adam",
          last_name: "Smith",
          name: "Adam Smith MD",
          is_provider: true,
          specialty: "IM",
        },
        {
          id: providerJones,
          first_name: "Bob",
          last_name: "Jones",
          name: "Bob Jones MD",
          is_provider: true,
        },
        {
          id: "dddddddd-4444-4444-8444-dddddddddddd",
          first_name: "Adam",
          last_name: "Smithson",
          name: "Adam Smithson MD",
          is_provider: true,
        },
      ];
    }
    if (String(locationId) === locB) {
      return [
        {
          id: providerSmithLocBOnly,
          first_name: "Adam",
          last_name: "Smith",
          name: "Adam Smith MD",
          is_provider: true,
        },
      ];
    }
    return [];
  };

  const pool = makePool(encounters);
  const ctx = practiceCtx();

  // Ambiguous Smith / Smithson
  const ambig = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    physicianName: "Adam Smith",
    authToken: "test",
  });
  // "Adam Smith" may uniquely match score 100 vs Smithson — check Smith alone last-name
  const ambig2 = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    physicianName: "Smith",
    authToken: "test",
  });
  pass(
    "12 similar names → clarification or unique",
    Boolean(ambig2.needsClarification || ambig2.noop || ambig.provider || ambig2.provider),
  );

  const none = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    physicianName: "Nobody McFake",
    authToken: "test",
  });
  pass(
    "13 provider not found",
    none.noop && /no eligible physician matched/i.test(none.previewText),
  );

  const preview = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1, enc2, encSidelist],
    physicianName: "Bob Jones",
    authToken: "test",
  });
  pass(
    "14 bulk assign preview eligible + sidelist blocked",
    preview.ok &&
      !preview.noop &&
      preview.eligible?.length === 2 &&
      preview.blocked?.some((b) => b.reason === "sidelisted") &&
      /BULK ASSIGN PHYSICIAN/i.test(preview.previewText),
  );

  // Already assigned to same physician
  encounters[enc1].provider_id = providerJones;
  encounters[enc1].provider_name = "Bob Jones";
  const already = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    physicianName: "Bob Jones",
    authToken: "test",
  });
  pass(
    "15 already assigned → noop",
    already.noop && already.alreadyAssigned?.length === 1,
  );
  encounters[enc1].provider_id = null;
  encounters[enc1].provider_name = null;

  // Billed
  global.__CHATBOT_TEST_BILLED__ = (id) => String(id) === enc2;
  const billed = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1, enc2],
    physicianName: "Bob Jones",
    authToken: "test",
  });
  pass(
    "16 billed blocked",
    billed.eligible?.length === 1 &&
      billed.blocked?.some((b) => b.reason === "sent_for_billing"),
  );
  delete global.__CHATBOT_TEST_BILLED__;

  // Duplicate assignment
  global.__CHATBOT_TEST_DUP_ASSIGN__ = () => true;
  const dup = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    physicianName: "Bob Jones",
    authToken: "test",
  });
  pass(
    "17 duplicate assignment blocked",
    dup.noop || dup.blocked?.some((b) => b.reason === "duplicate_assignment"),
  );
  delete global.__CHATBOT_TEST_DUP_ASSIGN__;

  // Location eligibility — Loc B provider not on Loc A
  const locMismatch = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    userId: providerSmithLocBOnly,
    authToken: "test",
  });
  pass(
    "18 provider not eligible at location",
    locMismatch.noop ||
      locMismatch.needsClarification ||
      locMismatch.blocked?.some(
        (b) => b.reason === "provider_not_eligible_at_location",
      ) ||
      /not in the eligible/i.test(locMismatch.previewText || ""),
  );

  // Wrong practice
  let wrongPracticeOk = false;
  try {
    await previewBulkAssignProvider(pool, practiceCtx({ practiceId: practiceB }), {
      encounterIds: [enc1],
      physicianName: "Bob Jones",
      authToken: "test",
    });
  } catch (e) {
    wrongPracticeOk = true;
  }
  const wrongPreview = await previewBulkAssignProvider(
    pool,
    practiceCtx({ practiceId: practiceB }),
    {
      encounterIds: [enc1],
      physicianName: "Bob Jones",
      authToken: "test",
    },
  );
  pass(
    "19 wrong practice → blocked/empty",
    wrongPracticeOk ||
      wrongPreview.noop ||
      (wrongPreview.blocked?.length && !wrongPreview.eligible?.length),
  );

  // Missing permission
  process.env.CHATBOT_TEST_ASSIGN_PERM = "deny";
  let permDenied = false;
  try {
    await previewBulkAssignProvider(pool, ctx, {
      encounterIds: [enc1],
      physicianName: "Bob Jones",
      authToken: "test",
    });
  } catch (e) {
    permDenied = /permission/i.test(e.message || "");
  }
  delete process.env.CHATBOT_TEST_ASSIGN_PERM;
  pass("20 missing permission", permDenied);

  // Batch limit constant
  pass("21 batch max ≤ 25", BULK_ASSIGN_MAX <= 25);

  // Fingerprint
  const fp1 = snapshotFingerprint([enc2, enc1], providerJones);
  const fp2 = snapshotFingerprint([enc1, enc2], providerJones);
  const fp3 = snapshotFingerprint([enc1, enc2], providerSmith);
  pass("22 fingerprint stable + provider-sensitive", fp1 === fp2 && fp1 !== fp3);

  // Commit happy path
  const ready = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1, enc2],
    physicianName: "Bob Jones",
    authToken: "test",
  });
  pass("23 preview ready for commit", ready.ok && !ready.noop && ready.payload?.userId);

  if (!ready.payload?.encounterIds) {
    pass("24 commit assigns", false, "no preview payload");
  } else {
    const committed = await commitBulkAssignProvider(pool, ctx, {
      encounterIds: ready.payload.encounterIds,
      userId: ready.payload.userId,
      expectedFingerprint: ready.payload.snapshotFingerprint,
      authToken: "test",
    });
    pass(
      "24 commit assigns",
      committed.ok &&
        committed.updated?.length >= 1 &&
        /BULK ASSIGN PHYSICIAN — RESULT/i.test(committed.message),
    );
  }

  // Fingerprint mismatch
  let fpMismatch = false;
  try {
    await commitBulkAssignProvider(pool, ctx, {
      encounterIds: [enc1],
      userId: providerJones,
      expectedFingerprint: "deadbeef",
      authToken: "test",
    });
  } catch (e) {
    fpMismatch = /snapshot changed/i.test(e.message || "");
  }
  pass("25 fingerprint mismatch", fpMismatch);

  // Cancel / confirm via gateway
  encounters[enc1].provider_id = null;
  encounters[enc2].provider_id = null;
  global.__CHATBOT_TEST_ACTIONS__ = [];
  const preview2 = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [enc1],
    physicianName: "Bob Jones",
    authToken: "test",
  });
  const proposed = await proposeAction(pool, ctx, {
    actionType: ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER,
    payload: preview2.payload,
    contextEpoch: 1,
    authToken: "test",
    previewOverride: preview2,
  });
  pass("26 propose action", Boolean(proposed?.action?.id), proposed?.action?.id);

  if (!proposed?.action?.id) {
    pass("27 cancel → zero writes", false, "no action to cancel");
  } else {
    const rejected = await rejectAction(
      pool,
      ctx,
      proposed.action.id,
      "cancelled",
    );
    pass(
      "27 cancel → zero writes",
      rejected?.state === ACTION_STATES.REJECTED,
    );
  }

  // Individual assignment regression
  const singlePreview = await previewEncounterProviderAssignment(
    pool,
    patientCtx(patientA),
    {
      encounterId: enc1,
      physicianName: "Bob Jones",
      authToken: "test",
    },
  );
  pass(
    "28 individual assign still works",
    singlePreview.ok &&
      (singlePreview.noop || singlePreview.payload?.userId === providerJones || singlePreview.targetProviderId === providerJones),
  );

  // Handler smoke (no worklist DB — expect graceful message)
  const handled = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "Assign Dr. Jones to all today's unassigned encounters",
    authToken: "test",
    collectionRef: null,
    sessionEpoch: 1,
  });
  pass(
    "29 handler returns message",
    Boolean(handled?.message),
  );

  // Collection expiry validation
  const expired = {
    ...buildCollectionRef({
      practiceId: practiceA,
      filters: {
        assignment: ASSIGNMENT_FILTER.UNASSIGNED,
        sidelist: SIDELIST_FILTER.EXCLUDE,
      },
      encounterIds: [enc1],
      total: 1,
      contextEpoch: 1,
    }),
    createdAt: new Date(Date.now() - 1000 * 60 * 60).toISOString(),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  };
  const validated = validateWorklistCollection({
    collectionRef: expired,
    clinicalContext: ctx,
    sessionEpoch: 1,
  });
  pass("30 expired collection rejected", !validated.ok, validated.reason);

  // Prior worklist collection + "assign to me" / "assign these to me"
  const pageIds = [enc1, enc2];
  const priorCollection = buildCollectionRef({
    practiceId: practiceA,
    filters: {
      dos: clinicTodayYmd(),
      assignment: ASSIGNMENT_FILTER.UNASSIGNED,
      sidelist: SIDELIST_FILTER.EXCLUDE,
      limit: 10,
      offset: 0,
    },
    encounterIds: pageIds,
    total: 15,
    contextEpoch: 1,
  });

  const fromList = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: "assign to me",
    collectionRef: priorCollection,
    sessionEpoch: 1,
  });
  pass(
    "31 assign to me uses prior collection IDs (not expanded to 15)",
    fromList.ok &&
      fromList.fromPriorList === true &&
      fromList.source === "collection" &&
      fromList.encounterIds.length === 2 &&
      fromList.totalMatching === 15 &&
      fromList.capped === true &&
      fromList.assignToSelf === true,
    JSON.stringify({
      n: fromList.encounterIds?.length,
      total: fromList.totalMatching,
      capped: fromList.capped,
    }),
  );

  const these = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: "assign these to me",
    collectionRef: priorCollection,
    sessionEpoch: 1,
  });
  pass(
    "32 assign these to me reuses stored page",
    these.ok &&
      these.encounterIds.length === 2 &&
      these.fromPriorList === true,
  );

  const noPrior = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: "assign to me",
    collectionRef: null,
    sessionEpoch: 1,
  });
  pass(
    "33 assign to me without prior list asks to retrieve",
    !noPrior.ok &&
      noPrior.reason === "missing_collection" &&
      /trusted encounter list/i.test(noPrior.message || ""),
  );

  // Self-assign preview via authenticated actorId (eligible at loc A)
  global.__CHATBOT_TEST_PROVIDERS__ = ({ locationId }) => {
    if (String(locationId) !== locA) return [];
    return [
      {
        id: actorId,
        first_name: "Logged",
        last_name: "InDoc",
        name: "Logged InDoc MD",
        is_provider: true,
      },
      {
        id: providerJones,
        first_name: "Bob",
        last_name: "Jones",
        name: "Bob Jones MD",
        is_provider: true,
      },
    ];
  };
  encounters[enc1].provider_id = null;
  encounters[enc2].provider_id = null;

  const selfPreview = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: pageIds,
    userId: actorId,
    physicianName: null,
    authToken: "test",
    scopeNote:
      "Using the last retrieved worklist in this conversation (2 encounter ID(s) in scope). That list reported 15 total encounter(s), but only 2 ID(s) are stored from the current page/result set.",
  });
  pass(
    "34 self-assign preview uses actor userId + scope note",
    selfPreview.ok &&
      !selfPreview.noop &&
      selfPreview.payload?.userId === actorId &&
      selfPreview.eligible?.length === 2 &&
      /Do you want me to assign/i.test(selfPreview.previewText) &&
      /only 2 ID/i.test(selfPreview.previewText),
    selfPreview.previewText?.slice(0, 180),
  );

  const handledSelf = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "assign all to me",
    authToken: "test",
    collectionRef: priorCollection,
    sessionEpoch: 1,
    contextEpoch: 1,
  });
  pass(
    "35 handler assign all to me proposes confirm with prior list",
    Boolean(handledSelf?.message) &&
      handledSelf.proposed === true &&
      /BULK ASSIGN PHYSICIAN — PREVIEW/i.test(handledSelf.message) &&
      /confirm/i.test(handledSelf.message) &&
      !/which physician/i.test(handledSelf.message) &&
      !/select a patient/i.test(handledSelf.message),
    handledSelf?.message?.slice(0, 200),
  );

  const handledNoList = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "assign to me",
    authToken: "test",
    collectionRef: null,
    sessionEpoch: 1,
  });
  pass(
    "36 handler assign to me without list does not write",
    handledNoList?.proposed === false &&
      /retrieve the encounters first/i.test(handledNoList?.message || ""),
  );

  const explicitNoList = detectBulkAssignProviderIntent(
    "assign all today's encounters to me",
  );
  pass(
    "37 explicit all-today self-assign does not require prior list flag",
    explicitNoList?.assignToSelf === true &&
      explicitNoList?.requiresPriorCollection !== true &&
      explicitNoList?.usePriorCollection === true,
  );

  // ── Confirmation lifecycle (STG bug: confirm returned generic bulk text) ──
  encounters[enc1].provider_id = null;
  encounters[enc1].provider_name = null;
  encounters[enc2].provider_id = null;
  encounters[enc2].provider_name = null;
  global.__CHATBOT_TEST_ACTIONS__ = [];

  const previewThenConfirm = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "assign to me",
    authToken: "test",
    collectionRef: priorCollection,
    sessionEpoch: 1,
    contextEpoch: 1,
  });
  pass(
    "38 preview before confirm stores pending action",
    previewThenConfirm?.proposed === true &&
      Boolean(previewThenConfirm?.actionId),
    previewThenConfirm?.actionId,
  );

  const pendingBefore = await getLatestPreviewForActor(pool, ctx);
  pass(
    "39 pending action is BULK_ASSIGN with exact page IDs",
    pendingBefore?.actionType === ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER &&
      pendingBefore?.state === ACTION_STATES.PREVIEW &&
      Array.isArray(pendingBefore?.payload?.encounterIds) &&
      pendingBefore.payload.encounterIds.length === 2 &&
      pendingBefore.payload.userId === actorId,
    JSON.stringify(pendingBefore?.payload?.encounterIds),
  );

  // Regression: practice-only handlePendingActionReply must allow bulk assign
  const pendingReplyDirect = await handlePendingActionReply({
    pool,
    clinicalContext: ctx,
    prompt: "confirm",
    authToken: "test",
  });
  pass(
    "40 handlePendingActionReply confirms practice bulk assign",
    Boolean(pendingReplyDirect) &&
      /BULK ASSIGN PHYSICIAN — RESULT/i.test(pendingReplyDirect) &&
      /Successfully assigned:\s*2/i.test(pendingReplyDirect) &&
      !/exact write wasn't clear/i.test(pendingReplyDirect),
    pendingReplyDirect?.slice(0, 220),
  );
  pass(
    "41 confirm assigned only previewed IDs",
    encounters[enc1].provider_id === actorId &&
      encounters[enc2].provider_id === actorId,
  );

  // Repeated confirm → no duplicate write (pending cleared)
  encounters[enc1].provider_id = null;
  encounters[enc2].provider_id = null;
  const repeatConfirm = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "confirm",
    authToken: "test",
    collectionRef: priorCollection,
    sessionEpoch: 1,
  });
  pass(
    "42 repeated confirm with no pending does not write",
    (repeatConfirm == null || repeatConfirm.proposed === false) &&
      encounters[enc1].provider_id == null &&
      encounters[enc2].provider_id == null,
  );

  // Cancel path
  global.__CHATBOT_TEST_ACTIONS__ = [];
  encounters[enc1].provider_id = null;
  encounters[enc2].provider_id = null;
  await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "assign these to me",
    authToken: "test",
    collectionRef: priorCollection,
    sessionEpoch: 1,
    contextEpoch: 1,
  });
  const cancelled = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "cancel",
    authToken: "test",
    sessionEpoch: 1,
  });
  pass(
    "43 cancel clears pending and writes nothing",
    /cancelled/i.test(cancelled?.message || "") &&
      encounters[enc1].provider_id == null &&
      encounters[enc2].provider_id == null &&
      (await getLatestPreviewForActor(pool, ctx)) == null,
  );

  // "yes" confirmation synonym
  global.__CHATBOT_TEST_ACTIONS__ = [];
  await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "assign to me",
    authToken: "test",
    collectionRef: priorCollection,
    sessionEpoch: 1,
    contextEpoch: 1,
  });
  pass("44 yes is a confirmation keyword", isActionConfirmation("yes") === true);
  const yesConfirm = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "yes",
    authToken: "test",
    sessionEpoch: 1,
  });
  pass(
    "45 yes confirms pending bulk assign",
    /BULK ASSIGN PHYSICIAN — RESULT/i.test(yesConfirm?.message || "") &&
      encounters[enc1].provider_id === actorId,
    yesConfirm?.message?.slice(0, 180),
  );

  // Missing pending
  global.__CHATBOT_TEST_ACTIONS__ = [];
  const missingPending = await handlePendingActionReply({
    pool,
    clinicalContext: ctx,
    prompt: "confirm",
    authToken: "test",
  });
  pass(
    "46 confirm with no pending → null (no write)",
    missingPending == null,
  );

  // Expired pending
  global.__CHATBOT_TEST_ACTIONS__ = [];
  encounters[enc1].provider_id = null;
  encounters[enc2].provider_id = null;
  const expiredPreview = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "assign to me",
    authToken: "test",
    collectionRef: priorCollection,
    sessionEpoch: 1,
    contextEpoch: 1,
  });
  const expiredId = expiredPreview?.actionId;
  if (expiredId) {
    global.__CHATBOT_TEST_ACTIONS__ = (global.__CHATBOT_TEST_ACTIONS__ || []).map(
      (r) =>
        String(r.id) === String(expiredId)
          ? {
              ...r,
              expires_at: new Date(Date.now() - 60_000).toISOString(),
            }
          : r,
    );
  }
  // getLatestPreview filters expires_at > NOW() in SQL; mock does not — expire via state
  if (expiredId) {
    global.__CHATBOT_TEST_ACTIONS__ = (global.__CHATBOT_TEST_ACTIONS__ || []).map(
      (r) =>
        String(r.id) === String(expiredId)
          ? { ...r, state: ACTION_STATES.EXPIRED }
          : r,
    );
  }
  const expiredConfirm = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: "confirm",
    authToken: "test",
    sessionEpoch: 1,
  });
  pass(
    "47 expired/missing pending confirm does not assign",
    (expiredConfirm == null ||
      expiredConfirm.proposed === false ||
      /no pending|expired|retrieve/i.test(expiredConfirm?.message || "")) &&
      encounters[enc1].provider_id == null,
  );

  // Unauthorized / cross-practice encounter blocked at preview
  const crossPracticePreview = await previewBulkAssignProvider(
    pool,
    practiceCtx({ practiceId: practiceB }),
    {
      encounterIds: [enc1],
      userId: actorId,
      authToken: "test",
    },
  );
  pass(
    "48 cross-practice targets blocked in preview",
    crossPracticePreview.noop ||
      (crossPracticePreview.blocked?.length &&
        !crossPracticePreview.eligible?.length),
  );

  // ── Source "of mine" reassignment regressions ─────────────────
  const alexPrompt = "assign all encounters of mine to Alex Perry";
  const alexPatientPrompt = "assign all patient of mine to Alex perry";
  const mineDetect = detectBulkAssignProviderIntent(alexPrompt);
  const minePatientDetect = detectBulkAssignProviderIntent(alexPatientPrompt);
  pass(
    "49 of mine / patient of mine → mineOnly, not unassigned, no today/unseen",
    mineDetect?.worklistHint?.mineOnly === true &&
      mineDetect?.worklistHint?.assignment === ASSIGNMENT_FILTER.ANY &&
      mineDetect?.worklistHint?.seen === SEEN_FILTER.ANY &&
      mineDetect?.worklistHint?.dos == null &&
      mineDetect?.physicianName?.toLowerCase().includes("alex") &&
      mineDetect?.assignToSelf !== true &&
      minePatientDetect?.worklistHint?.mineOnly === true &&
      minePatientDetect?.worklistHint?.assignment === ASSIGNMENT_FILTER.ANY &&
      isSourceMinePhrase(alexPrompt) === true,
  );

  pass(
    "50 today's unassigned assign keeps explicit filters only",
    (() => {
      const hit = detectBulkAssignProviderIntent(
        "assign all today's unassigned encounters to Alex Perry",
      );
      return (
        hit?.worklistHint?.mineOnly !== true &&
        hit?.worklistHint?.assignment === ASSIGNMENT_FILTER.UNASSIGNED &&
        hit?.worklistHint?.dos === clinicTodayYmd() &&
        hit?.worklistHint?.seen === SEEN_FILTER.ANY &&
        hit?.physicianName?.toLowerCase().includes("alex")
      );
    })(),
  );

  pass(
    "51 unseen of mine keeps unseen + mineOnly, not unassigned",
    (() => {
      const hit = detectBulkAssignProviderIntent(
        "assign all unseen encounters of mine to Alex Perry",
      );
      return (
        hit?.worklistHint?.mineOnly === true &&
        hit?.worklistHint?.seen === SEEN_FILTER.UNSEEN &&
        hit?.worklistHint?.assignment === ASSIGNMENT_FILTER.ANY &&
        hit?.worklistHint?.dos == null
      );
    })(),
  );

  pass(
    "52 assigned to me yesterday → mineOnly + yesterday DOS + named dest",
    (() => {
      const hit = detectBulkAssignProviderIntent(
        "assign all encounters assigned to me yesterday to Alex Perry",
      );
      return (
        hit?.assignToSelf !== true &&
        hit?.physicianName?.toLowerCase().includes("alex") &&
        hit?.worklistHint?.mineOnly === true &&
        hit?.worklistHint?.dos === shiftYmd(clinicTodayYmd(), -1) &&
        hit?.worklistHint?.assignment === ASSIGNMENT_FILTER.ANY
      );
    })(),
  );

  // Seed actor-owned encounters for SQL target resolution
  const encMineA = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
  const encMineB = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2";
  const encMineYesterday = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
  encounters[encMineA] = makeEncounter({
    id: encMineA,
    provider_id: actorId,
    provider_name: "Logged InDoc",
    visit_status: "Not Seen",
    date_of_service: clinicTodayYmd(),
    patient_name: "Mine Alpha",
  });
  encounters[encMineB] = makeEncounter({
    id: encMineB,
    provider_id: actorId,
    provider_name: "Logged InDoc",
    visit_status: "Completed",
    date_of_service: clinicTodayYmd(),
    patient_name: "Mine Beta",
  });
  encounters[encMineYesterday] = makeEncounter({
    id: encMineYesterday,
    provider_id: actorId,
    provider_name: "Logged InDoc",
    visit_status: "Not Seen",
    date_of_service: shiftYmd(clinicTodayYmd(), -1),
    patient_name: "Mine Yesterday",
  });
  // Unassigned today row must not appear in mine-only results
  encounters[enc1].provider_id = null;
  encounters[enc2].provider_id = null;

  const staleUnseenCollection = buildCollectionRef({
    practiceId: practiceA,
    filters: {
      dos: clinicTodayYmd(),
      seen: SEEN_FILTER.UNSEEN,
      assignment: ASSIGNMENT_FILTER.UNASSIGNED,
      sidelist: SIDELIST_FILTER.EXCLUDE,
      limit: 10,
      offset: 0,
    },
    encounterIds: [enc1, enc2],
    total: 2,
    contextEpoch: 1,
  });

  const mineResolved = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: alexPrompt,
    collectionRef: staleUnseenCollection,
    sessionEpoch: 1,
  });
  pass(
    "53 prior today/unseen/unassigned list does not narrow all-my reassignment",
    mineResolved.ok &&
      mineResolved.empty !== true &&
      mineResolved.encounterIds.includes(encMineA) &&
      mineResolved.encounterIds.includes(encMineB) &&
      mineResolved.encounterIds.includes(encMineYesterday) &&
      !mineResolved.encounterIds.includes(enc1) &&
      mineResolved.collection?.filter?.mineOnly === true &&
      mineResolved.collection?.filter?.assignment === ASSIGNMENT_FILTER.ANY &&
      mineResolved.collection?.filter?.dos == null &&
      mineResolved.collection?.filter?.seen === SEEN_FILTER.ANY &&
      !/unseen|unassigned/i.test(
        String(mineResolved.message || mineResolved.collection?.filter?.dos || ""),
      ),
    JSON.stringify({
      ids: mineResolved.encounterIds,
      total: mineResolved.totalMatching,
      filter: mineResolved.collection?.filter,
    }),
  );

  const afterMarkSeenStyle = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: alexPatientPrompt,
    collectionRef: staleUnseenCollection,
    sessionEpoch: 1,
  });
  pass(
    "54 after mark-seen-style prior collection, patient-of-mine still mineOnly SQL",
    afterMarkSeenStyle.ok &&
      afterMarkSeenStyle.encounterIds.length >= 1 &&
      afterMarkSeenStyle.encounterIds.every((id) =>
        [encMineA, encMineB, encMineYesterday].includes(id),
      ) &&
      afterMarkSeenStyle.collection?.filter?.mineOnly === true &&
      afterMarkSeenStyle.collection?.filter?.assignment !==
        ASSIGNMENT_FILTER.UNASSIGNED,
  );

  const unseenMine = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: "assign all unseen encounters of mine to Alex Perry",
    collectionRef: staleUnseenCollection,
    sessionEpoch: 1,
  });
  pass(
    "55 unseen of mine SQL returns only unseen owned rows",
    unseenMine.ok &&
      unseenMine.encounterIds.includes(encMineA) &&
      unseenMine.encounterIds.includes(encMineYesterday) &&
      !unseenMine.encounterIds.includes(encMineB) &&
      unseenMine.collection?.filter?.seen === SEEN_FILTER.UNSEEN &&
      unseenMine.collection?.filter?.mineOnly === true,
  );

  const yesterdayMine = await resolveBulkAssignTargets({
    pool,
    clinicalContext: ctx,
    prompt: "assign all encounters assigned to me yesterday to Alex Perry",
    collectionRef: staleUnseenCollection,
    sessionEpoch: 1,
  });
  pass(
    "56 yesterday assigned-to-me SQL params/IDs",
    yesterdayMine.ok &&
      yesterdayMine.encounterIds.length === 1 &&
      yesterdayMine.encounterIds[0] === encMineYesterday &&
      yesterdayMine.collection?.filter?.dos === shiftYmd(clinicTodayYmd(), -1) &&
      yesterdayMine.collection?.filter?.mineOnly === true,
  );

  const zeroMinePool = makePool({
    [enc1]: makeEncounter({ id: enc1, provider_id: null }),
  });
  const zeroMine = await resolveBulkAssignTargets({
    pool: zeroMinePool,
    clinicalContext: ctx,
    prompt: alexPrompt,
    collectionRef: null,
    sessionEpoch: 1,
  });
  pass(
    "57 zero encounters assigned to current actor",
    zeroMine.ok === true &&
      zeroMine.empty === true &&
      zeroMine.totalMatching === 0 &&
      /Found 0 matching encounters/i.test(zeroMine.message || "") &&
      /assigned to you/i.test(zeroMine.message || ""),
    (zeroMine.message || "").slice(0, 160),
  );

  global.__CHATBOT_TEST_PROVIDERS__ = ({ locationId }) => {
    if (String(locationId) !== locA) return [];
    return [
      {
        id: actorId,
        first_name: "Logged",
        last_name: "InDoc",
        name: "Logged InDoc MD",
        is_provider: true,
      },
      {
        id: providerJones,
        first_name: "Alex",
        last_name: "Perry",
        name: "Alex Perry MD",
        is_provider: true,
      },
    ];
  };

  const minePreview = await handleBulkAssignProvider({
    pool,
    clinicalContext: ctx,
    prompt: alexPrompt,
    authToken: "test",
    collectionRef: staleUnseenCollection,
    sessionEpoch: 1,
    contextEpoch: 1,
  });
  pass(
    "58 of-mine reassignment proposes preview (no silent write)",
    minePreview?.proposed === true &&
      /BULK ASSIGN PHYSICIAN — PREVIEW/i.test(minePreview.message || "") &&
      /Alex Perry/i.test(minePreview.message || "") &&
      encounters[encMineA].provider_id === actorId,
    minePreview?.message?.slice(0, 220),
  );

  const ambiguousProviders = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [encMineA],
    physicianName: "Alex",
    authToken: "test",
  });
  // With only one Alex in list, may resolve; force ambiguity via two Alex rows
  global.__CHATBOT_TEST_PROVIDERS__ = () => [
    {
      id: providerJones,
      first_name: "Alex",
      last_name: "Perry",
      name: "Alex Perry MD",
      is_provider: true,
    },
    {
      id: providerSmith,
      first_name: "Alex",
      last_name: "Perez",
      name: "Alex Perez MD",
      is_provider: true,
    },
  ];
  const ambiguous = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [encMineA],
    physicianName: "Alex",
    authToken: "test",
  });
  pass(
    "59 ambiguous / not-unique physician name asks clarification",
    Boolean(ambiguous.needsClarification) ||
      /ambiguous|multiple|which physician|not found|match/i.test(
        ambiguous.previewText || "",
      ),
    (ambiguous.previewText || "").slice(0, 180),
  );

  global.__CHATBOT_TEST_PROVIDERS__ = () => [
    {
      id: providerSmith,
      first_name: "Adam",
      last_name: "Smith",
      name: "Adam Smith MD",
      is_provider: true,
    },
  ];
  const notFound = await previewBulkAssignProvider(pool, ctx, {
    encounterIds: [encMineA],
    physicianName: "Alex Perry",
    authToken: "test",
  });
  pass(
    "60 physician not found does not write",
    Boolean(notFound.needsClarification || notFound.noop) &&
      /no eligible physician matched|not found|no matching|could not|which physician/i.test(
        notFound.previewText || "",
      ) &&
      encounters[encMineA].provider_id === actorId,
    (notFound.previewText || "").slice(0, 180),
  );

  const failed = results.filter((r) => !r.ok);
  console.log("\n── Summary ──");
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
