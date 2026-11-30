/**
 * Phase 2.2 — Bulk Add/Remove Encounter from Sidelist
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-bulk-sidelist.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
delete process.env.CHATBOT_TEST_SIDELIST_PERM;
delete process.env.CHATBOT_TEST_SEEN_PERM;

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
  SEEN_FILTER,
  SIDELIST_FILTER,
} = require("../services/practiceWorklistService");
const {
  detectBulkSidelistWriteIntent,
  detectBulkSidelistReviewIntent,
  snapshotFingerprint,
  previewBulkSidelist,
  commitBulkSidelist,
  resolveBulkSidelistTargets,
  reviewBulkSidelist,
  BULK_SIDELIST_MAX,
  METHOD_NAME,
  DEFAULT_SIDELIST_REASON,
} = require("../services/actions/bulkSidelistAction");
const {
  detectBulkMarkSeenIntent,
  previewBulkMarkSeen,
  commitBulkMarkSeen,
} = require("../services/actions/bulkMarkSeenAction");
const {
  previewEncounterSidelistChange,
  commitEncounterSidelistChange,
  detectSidelistWriteIntent,
} = require("../services/actions/encounterSidelistAction");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const { handleBulkSidelist } = require("../handlers/bulkSidelistHandler");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  clearMethodsForTests,
  getMethod,
} = require("../services/apiMethods/methodRegistry");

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
const enc1 = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const enc2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encOther = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encOnList = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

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

function today() {
  return clinicTodayYmd();
}

function makeEncounter(partial) {
  return {
    id: enc1,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "IP Visit",
    provider_id: actorId,
    location_id: locA,
    date_of_service: today(),
    is_delete: false,
    is_not_seen: true,
    is_sidelist: false,
    sidelist_reason: null,
    practice_id: practiceA,
    location_name: "Main",
    patient_name: "Ann Alpha",
    mrn: "MRN-A",
    first_name: "Ann",
    last_name: "Alpha",
    ...partial,
  };
}

function memoryPool(seedEncounters) {
  const encounters = new Map();
  for (const e of seedEncounters) encounters.set(e.id, { ...e });
  const actions = new Map();

  return {
    encounters,
    actions,
    async execute(sql, params = []) {
      const text = String(sql);

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("WHERE e.id = ?") &&
        text.includes("l.practice_id = ?") &&
        !text.includes("e.patient_id = ?")
      ) {
        const [id, practiceId] = params;
        const row = encounters.get(id);
        if (row && row.practice_id === practiceId && !row.is_delete) {
          return [[row]];
        }
        return [[]];
      }

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("WHERE e.id = ?") &&
        text.includes("e.patient_id = ?") &&
        text.includes("l.practice_id = ?")
      ) {
        const [id, patientId, practiceId] = params;
        const row = encounters.get(id);
        if (
          row &&
          row.patient_id === patientId &&
          row.practice_id === practiceId &&
          !row.is_delete
        ) {
          return [[row]];
        }
        return [[]];
      }

      if (
        text.includes("UPDATE public.encounters") &&
        text.includes("is_sidelist") &&
        text.includes("RETURNING")
      ) {
        const [isSidelist, reason, id, patientId] = params;
        const row = encounters.get(id);
        if (!row || row.patient_id !== patientId) return [[]];
        row.is_sidelist = Boolean(isSidelist);
        row.sidelist_reason = reason;
        return [[row]];
      }

      if (text.includes("UPDATE public.encounters") && text.includes("visit_status")) {
        // Match commitEncounterSeenChangeLocal: id/patientId are last two params.
        // Visit Mark Seen/Unseen must leave is_not_seen unchanged.
        const id = params[params.length - 2];
        const patientId = params[params.length - 1];
        const row = encounters.get(id);
        if (!row || row.patient_id !== patientId) return [[]];
        const priorIsNotSeen = row.is_not_seen === true;
        const visitStatus = params[0];
        const targetSeen = Boolean(params[1]);
        row.visit_status = visitStatus;
        row.is_not_seen = priorIsNotSeen;
        row.seen_by_user_id = targetSeen ? params[2] : null;
        row.seen_by_role = targetSeen
          ? params[3] || row.seen_by_role || "DOCTOR"
          : null;
        row.seen_at = targetSeen ? "2026-11-20 12:00:00" : null;
        return [[row]];
      }

      if (text.includes("DISTINCT visit_status")) {
        return [[
          { visit_status: "Completed" },
          { visit_status: "Not Seen" },
          { visit_status: "Seen" },
        ]];
      }

      if (text.includes("COUNT(*)::int AS total") && text.includes("FROM public.encounters e")) {
        const practiceId = params[0];
        let rows = [...encounters.values()].filter(
          (e) => e.practice_id === practiceId && !e.is_delete,
        );
        if (/e\.is_sidelist = true/i.test(text) && !/FILTER/i.test(text)) {
          rows = rows.filter((e) => e.is_sidelist);
        }
        if (/COALESCE\(e\.is_sidelist, false\) = false/i.test(text)) {
          rows = rows.filter((e) => !e.is_sidelist);
        }
        if (/NOT IN \('seen', 'completed'\)/i.test(text) && !/FILTER/i.test(text)) {
          rows = rows.filter((e) => {
            const st = String(e.visit_status || "").toLowerCase();
            return st !== "seen" && st !== "completed";
          });
        }
        return [[{ total: rows.length }]];
      }

      if (
        text.includes("e.id AS encounter_id") &&
        text.includes("FROM public.encounters e")
      ) {
        const practiceId = params[0];
        const limit = Number(params[params.length - 2]) || 10;
        const offset = Number(params[params.length - 1]) || 0;
        let rows = [...encounters.values()].filter(
          (e) => e.practice_id === practiceId && !e.is_delete,
        );
        if (/e\.is_sidelist = true/i.test(text) && !/FILTER/i.test(text)) {
          rows = rows.filter((e) => e.is_sidelist);
        }
        if (/COALESCE\(e\.is_sidelist, false\) = false/i.test(text)) {
          rows = rows.filter((e) => !e.is_sidelist);
        }
        if (/NOT IN \('seen', 'completed'\)/i.test(text) && !/FILTER/i.test(text)) {
          rows = rows.filter((e) => {
            const st = String(e.visit_status || "").toLowerCase();
            return st !== "seen" && st !== "completed";
          });
        }
        rows = rows.slice(offset, offset + limit).map((e) => ({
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
          is_signed_notes: false,
          location_id: e.location_id,
          location_name: e.location_name,
          note_status: null,
          provider_name: null,
        }));
        return [rows];
      }

      if (text.includes("INSERT INTO chatbot_action_requests")) {
        const [
          id,
          actor,
          practiceId,
          patientId,
          encId,
          actionType,
          state,
          payloadJson,
          previewText,
          idempotencyKey,
          contextEpoch,
          expiresAt,
        ] = params;
        const row = {
          id,
          actor_id: actor,
          practice_id: practiceId,
          patient_id: patientId,
          encounter_id: encId,
          action_type: actionType,
          state,
          payload: JSON.parse(payloadJson),
          preview_text: previewText,
          result: null,
          error_message: null,
          idempotency_key: idempotencyKey,
          expected_version: 1,
          context_epoch: contextEpoch,
          expires_at: expiresAt,
          approved_at: null,
          committed_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        actions.set(id, row);
        return [{ insertId: id, affectedRows: 1, rows: [row] }];
      }

      if (text.includes("FROM chatbot_action_requests") && text.includes("WHERE id = ?")) {
        const row = actions.get(params[0]);
        if (row && row.actor_id === params[1]) return [[row]];
        return [[]];
      }

      if (
        text.includes("FROM chatbot_action_requests") &&
        text.includes("state = ?") &&
        text.includes("expires_at > NOW()")
      ) {
        const actor = params[0];
        const practiceId = params[1];
        const nullPatientSql = /patient_id IS NULL/i.test(text);
        const wantPatient = nullPatientSql
          ? null
          : params[2] == null
            ? null
            : String(params[2]);
        const state = params[params.length - 1];
        const list = [...actions.values()]
          .filter((a) => {
            if (
              a.actor_id !== actor ||
              a.practice_id !== practiceId ||
              a.state !== state ||
              new Date(a.expires_at).getTime() <= Date.now()
            ) {
              return false;
            }
            const aPatient =
              a.patient_id == null || a.patient_id === ""
                ? null
                : String(a.patient_id);
            return aPatient === wantPatient;
          })
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return [list[0] ? [list[0]] : []];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        const targetId = params.find(
          (p) => typeof p === "string" && actions.has(p),
        );
        const row = targetId ? actions.get(targetId) : null;
        if (!row) return [{ affectedRows: 0 }];
        if (text.includes("approved_at")) {
          row.state = params[0];
          row.approved_at = new Date().toISOString();
        } else if (text.includes("result")) {
          row.state = params[0];
          row.result = JSON.parse(params[1]);
          row.committed_at = new Date().toISOString();
        } else if (text.includes("error_message")) {
          row.state = params[0];
          row.error_message = params[1];
        } else {
          row.state = params[0];
        }
        row.updated_at = new Date().toISOString();
        return [{ affectedRows: 1 }];
      }

      if (text.includes("idempotency_key = ?")) return [[]];
      return [[]];
    },
  };
}

async function main() {
  console.log("\n=== UNIT: intent / methods / collection ===");

  {
    pass(
      "1 detect bulk add today's pending",
      detectBulkSidelistWriteIntent(
        "Add all today's pending encounters to Sidelist",
      )?.is_sidelist === true,
    );
    pass(
      "2 detect bulk add unseen",
      detectBulkSidelistWriteIntent("Add all unseen encounters to Sidelist")
        ?.allMatching === true,
    );
    pass(
      "3 detect bulk remove completed",
      detectBulkSidelistWriteIntent(
        "Remove all completed encounters from Sidelist",
      )?.is_sidelist === false,
    );
    pass(
      "4 detect first five selected",
      detectBulkSidelistWriteIntent(
        "Add the first five selected encounters to Sidelist",
      )?.limit === 5,
    );
    pass(
      "5 review show sidelist",
      detectBulkSidelistReviewIntent(
        "Show all encounters currently in Sidelist",
      ) != null,
    );
    pass(
      "6 review how many sidelisted today",
      detectBulkSidelistReviewIntent(
        "How many encounters are sidelisted today?",
      )?.countOnly === true,
    );
    pass(
      "7 individual sidelist is NOT bulk",
      detectBulkSidelistWriteIntent("Add this encounter to my Sidelist") ==
        null &&
        detectSidelistWriteIntent("Add this encounter to my Sidelist")
          ?.is_sidelist === true,
    );
    pass(
      "8 classify → BULK_ACTION",
      classifyIntentDeterministic("Add all unseen encounters to Sidelist")
        .intent === INTENTS.BULK_ACTION,
    );
    pass(
      "9 mark-seen bulk still distinct",
      detectBulkMarkSeenIntent("Mark all my unseen encounters as seen") !=
        null &&
        detectBulkSidelistWriteIntent(
          "Mark all my unseen encounters as seen",
        ) == null,
    );
  }

  {
    clearMethodsForTests();
    ensureApiMethodsRegistered();
    const method = getMethod(METHOD_NAME);
    pass(
      "10 method registered",
      method &&
        method.requiresConfirm === true &&
        method.requiresPatient === false &&
        method.requiresPractice === true,
    );
  }

  {
    const collection = buildCollectionRef({
      filters: { sidelist: SIDELIST_FILTER.EXCLUDE },
      encounterIds: [enc1, enc2],
      total: 2,
      practiceId: practiceA,
      contextEpoch: 1,
    });
    pass(
      "11 valid collection",
      validateWorklistCollection({
        collectionRef: collection,
        clinicalContext: practiceCtx(),
        sessionEpoch: 1,
      }).ok,
    );
    pass(
      "12 expired collection",
      validateWorklistCollection({
        collectionRef: {
          ...collection,
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
        clinicalContext: practiceCtx(),
        sessionEpoch: 1,
      }).ok === false,
    );
    pass(
      "13 wrong practice",
      validateWorklistCollection({
        collectionRef: collection,
        clinicalContext: practiceCtx({ practiceId: practiceB }),
        sessionEpoch: 1,
      }).ok === false,
    );
    pass(
      "14 epoch invalidation",
      validateWorklistCollection({
        collectionRef: collection,
        clinicalContext: practiceCtx(),
        sessionEpoch: 99,
      }).ok === false,
    );
  }

  console.log("\n=== UNIT: preview / commit / gateway ===");

  const pool = memoryPool([
    makeEncounter({ id: enc1, is_sidelist: false }),
    makeEncounter({
      id: enc2,
      patient_id: patientB,
      patient_name: "Bob Beta",
      first_name: "Bob",
      last_name: "Beta",
      mrn: "MRN-B",
      is_sidelist: false,
    }),
    makeEncounter({
      id: encOnList,
      is_sidelist: true,
      sidelist_reason: "Already there",
      patient_name: "Ann Alpha",
    }),
    makeEncounter({
      id: encOther,
      practice_id: practiceB,
      patient_id: patientB,
      is_sidelist: false,
    }),
  ]);

  {
    const preview = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [enc1, encOnList, encOther],
      is_sidelist: true,
    });
    pass(
      "15 mixed eligible / already / blocked",
      preview.ok &&
        !preview.noop &&
        preview.eligible.length === 1 &&
        preview.alreadyInState.length === 1 &&
        preview.blocked.length === 1 &&
        /confirm/i.test(preview.previewText),
      `elig=${preview.eligible.length}`,
    );
  }

  {
    const empty = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [],
      is_sidelist: true,
    });
    pass("16 empty selection noop", empty.noop === true);
  }

  {
    const already = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [encOnList],
      is_sidelist: true,
    });
    pass(
      "17 already sidelisted noop",
      already.noop && already.alreadyInState.length === 1,
    );
  }

  {
    pool.encounters.get(enc1).is_sidelist = false;
    const remPreview = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [enc1],
      is_sidelist: false,
    });
    pass(
      "18 already removed noop",
      remPreview.noop && remPreview.alreadyInState.length === 1,
    );
  }

  {
    process.env.CHATBOT_TEST_SIDELIST_PERM = "deny";
    let denied = false;
    try {
      await previewBulkSidelist(pool, practiceCtx(), {
        encounterIds: [enc1],
        is_sidelist: true,
      });
    } catch (err) {
      denied = /permission/i.test(err.message) || err.status === 403;
    }
    delete process.env.CHATBOT_TEST_SIDELIST_PERM;
    pass("19 missing permission denied", denied);
  }

  {
    const custom = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [enc1],
      is_sidelist: true,
      sidelist_reason: "follow-up needed",
    });
    pass(
      "20 custom reason preserved in preview",
      !custom.noop &&
        custom.payload.sidelist_reason === "follow-up needed",
    );

    const def = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [enc2],
      is_sidelist: true,
      sidelist_reason: null,
    });
    pass(
      "21 default reason handling",
      def.payload.sidelist_reason === DEFAULT_SIDELIST_REASON,
    );
  }

  {
    pool.encounters.get(enc1).is_sidelist = false;
    pool.encounters.get(enc2).is_sidelist = false;
    const proposed = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
      payload: {
        encounterIds: [enc1, enc2],
        is_sidelist: true,
        sidelist_reason: "bulk reason",
      },
    });
    pass(
      "22 propose stores null patient preview",
      proposed.ok &&
        proposed.action?.patientId == null &&
        proposed.action.actionType ===
          ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
    );

    await rejectAction(pool, practiceCtx(), proposed.action.id, "cancelled_by_user");
    pass(
      "23 cancel → zero writes",
      pool.encounters.get(enc1).is_sidelist === false &&
        pool.encounters.get(enc2).is_sidelist === false,
    );
  }

  {
    pool.encounters.get(enc1).is_sidelist = false;
    pool.encounters.get(enc2).is_sidelist = false;
    const proposed = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
      payload: {
        encounterIds: [enc1, enc2],
        is_sidelist: true,
        sidelist_reason: "bulk reason",
      },
    });
    const committed = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: proposed.action.id,
    });
    pass(
      "24 bulk add commits both",
      committed.ok &&
        pool.encounters.get(enc1).is_sidelist === true &&
        pool.encounters.get(enc2).is_sidelist === true &&
        pool.encounters.get(enc1).sidelist_reason === "bulk reason" &&
        /Successfully added: 2/i.test(committed.message),
      String(committed.message).slice(0, 100),
    );

    const replay = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: proposed.action.id,
    });
    pass(
      "25 duplicate / replayed confirmation",
      replay.ok && replay.replayed === true,
    );
  }

  {
    pool.encounters.get(enc1).is_sidelist = true;
    pool.encounters.get(enc2).is_sidelist = true;
    const proposed = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST,
      payload: {
        encounterIds: [enc1, enc2],
        is_sidelist: false,
        sidelist_reason: null,
      },
    });
    const committed = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: proposed.action.id,
    });
    pass(
      "26 bulk remove commits",
      committed.ok &&
        pool.encounters.get(enc1).is_sidelist === false &&
        pool.encounters.get(enc2).is_sidelist === false,
    );
  }

  {
    const fp = snapshotFingerprint([enc1], "add:Sidelisted");
    let changed = false;
    try {
      await commitBulkSidelist(pool, practiceCtx(), {
        encounterIds: [enc1, enc2],
        is_sidelist: true,
        sidelist_reason: "Sidelisted",
        expectedFingerprint: fp,
      });
    } catch (err) {
      changed = err.status === 409 || /snapshot changed/i.test(err.message);
    }
    pass("27 snapshot changed after preview denied", changed);
  }

  {
    pool.encounters.get(enc1).is_sidelist = false;
    pool.encounters.get(enc2).is_sidelist = false;
    pool.encounters.get(enc2).is_delete = true;
    const outcome = await commitBulkSidelist(pool, practiceCtx(), {
      encounterIds: [enc1, enc2],
      is_sidelist: true,
    });
    pass(
      "28 partial API failures reported",
      outcome.updated.length === 1 &&
        outcome.failed.length === 1 &&
        /Failed/i.test(outcome.message),
    );
    pool.encounters.get(enc2).is_delete = false;
  }

  {
    const ids = Array.from({ length: BULK_SIDELIST_MAX + 3 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    let limited = false;
    try {
      await previewBulkSidelist(pool, practiceCtx(), {
        encounterIds: ids,
        is_sidelist: true,
      });
    } catch (err) {
      limited = /limited/i.test(err.message) || err.status === 400;
    }
    pass("29 batch limit >25 enforced", limited);
  }

  {
    const mismatch = await previewBulkSidelist(pool, practiceCtx(), {
      encounterIds: [encOther],
      is_sidelist: true,
    });
    pass(
      "30 patient/encounter mismatch (wrong practice) blocked",
      mismatch.noop && mismatch.blocked.length === 1,
    );
  }

  {
    let unauth = false;
    try {
      await previewBulkSidelist(
        pool,
        createClinicalContext({
          actorId,
          practiceId: null,
          patientId: null,
          epoch: 1,
        }),
        { encounterIds: [enc1], is_sidelist: true },
      );
    } catch (err) {
      unauth = err.status === 403;
    }
    pass("31 unauthorized clinician denied", unauth);
  }

  console.log("\n=== UNIT: handler / resolution / review ===");

  {
    pool.encounters.get(enc1).is_sidelist = false;
    const collection = buildCollectionRef({
      filters: { sidelist: SIDELIST_FILTER.EXCLUDE },
      encounterIds: [enc1],
      total: 1,
      practiceId: practiceA,
      contextEpoch: 1,
    });
    const handled = await handleBulkSidelist({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "Add selected encounters to Sidelist",
      collectionRef: collection,
      sessionEpoch: 1,
      contextEpoch: 1,
    });
    pass(
      "32 handler preview from trusted collection",
      handled?.proposed && /BULK ADD TO SIDELIST/i.test(handled.message),
      String(handled?.message || "").slice(0, 80),
    );

    const cancelMsg = await handleBulkSidelist({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "cancel",
      collectionRef: collection,
      sessionEpoch: 1,
    });
    pass(
      "33 handler cancel",
      /Cancelled/i.test(cancelMsg?.message || "") &&
        pool.encounters.get(enc1).is_sidelist === false,
    );
  }

  {
    const resolved = await resolveBulkSidelistTargets({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "Add all unseen encounters to Sidelist",
      collectionRef: {
        kind: "PRACTICE_WORKLIST",
        collectionId: "poison",
        practiceId: practiceA,
        filter: { seen: SEEN_FILTER.UNSEEN },
        encounterIds: [encOther],
        total: 1,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        contextEpoch: 1,
      },
      sessionEpoch: 1,
    });
    pass(
      "34 full-result vs poisoned page IDs (re-query)",
      resolved.ok &&
        resolved.source === "worklist_refresh" &&
        !resolved.encounterIds.includes(encOther),
    );
  }

  {
    const many = [];
    for (let i = 0; i < 8; i++) {
      many.push(
        makeEncounter({
          id: `eeeeeeee-eeee-4eee-8eee-${String(i).padStart(12, "0")}`,
          is_sidelist: false,
        }),
      );
    }
    const manyPool = memoryPool(many);
    const firstFive = await resolveBulkSidelistTargets({
      pool: manyPool,
      clinicalContext: practiceCtx(),
      prompt: "Add the first five selected encounters to Sidelist",
      collectionRef: null,
    });
    pass(
      "35 first-five pagination semantics",
      firstFive.ok && firstFive.encounterIds.length === 5,
    );
  }

  {
    pool.encounters.get(encOnList).is_sidelist = true;
    const reviewed = await reviewBulkSidelist(pool, practiceCtx(), {
      prompt: "Show all encounters currently in Sidelist",
    });
    pass(
      "36 bulk status review returns message",
      reviewed.ok && typeof reviewed.message === "string",
    );
  }

  console.log("\n=== UNIT: regressions ===");

  {
    pool.encounters.get(enc1).is_sidelist = false;
    pool.encounters.get(enc1).sidelist_reason = null;
    const ctx = patientCtx(patientA);
    const preview = await previewEncounterSidelistChange(pool, ctx, {
      encounterId: enc1,
      is_sidelist: true,
      sidelist_reason: null,
    });
    pass(
      "37 individual sidelist preview regression",
      preview.ok && !preview.noop && /confirm/i.test(preview.previewText),
    );
    const committed = await commitEncounterSidelistChange(pool, ctx, {
      encounterId: enc1,
      is_sidelist: true,
      sidelist_reason: DEFAULT_SIDELIST_REASON,
    });
    pass(
      "38 individual sidelist commit regression",
      committed.ok && pool.encounters.get(enc1).is_sidelist === true,
    );
  }

  {
    pool.encounters.get(enc2).is_sidelist = false;
    pool.encounters.get(enc2).visit_status = "Not Seen";
    pool.encounters.get(enc2).is_not_seen = true;
    const seenPreview = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc2],
    });
    pass(
      "39 bulk mark-seen regression still works",
      seenPreview.ok && !seenPreview.noop,
    );
    const seenCommit = await commitBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc2],
    });
    pass(
      "40 bulk mark-seen commit regression",
      seenCommit.ok && seenCommit.updated.length === 1,
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed` +
      (failed.length
        ? ` — FAILED: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
