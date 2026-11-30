/**
 * Phase 2.1 — Bulk Mark Seen using Practice Worklists
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-bulk-mark-seen.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";
process.env.ENABLE_GEMINI_TOOLS = "0";
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
delete process.env.CHATBOT_TEST_SEEN_PERM;

const {
  INTENTS,
  classifyIntentDeterministic,
  intentRequiresPatient,
  intentAllowsChartTools,
} = require("../router/questionRouter");
const {
  createClinicalContext,
  hasAuthorizedPracticeScope,
} = require("../services/clinicalContextService");
const {
  buildCollectionRef,
  validateWorklistCollection,
  clinicTodayYmd,
  SEEN_FILTER,
  SIDELIST_FILTER,
  detectPracticeWorklistIntent,
} = require("../services/practiceWorklistService");
const {
  detectBulkMarkSeenIntent,
  detectAmbiguousBulkSeenIntent,
  snapshotFingerprint,
  previewBulkMarkSeen,
  commitBulkMarkSeen,
  resolveBulkSeenTargets,
  BULK_SEEN_MAX,
  METHOD_NAME,
} = require("../services/actions/bulkMarkSeenAction");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getLatestPreviewForActor,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  previewEncounterSeenChange,
  commitEncounterSeenChange,
  isCurrentlySeen,
} = require("../services/actions/encounterSeenAction");
const { handleBulkMarkSeen } = require("../handlers/bulkMarkSeenHandler");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  clearMethodsForTests,
  getMethod,
} = require("../services/apiMethods/methodRegistry");
const { isActionConfirmation, isActionCancellation } = require("../services/actions/encounterTargetResolver");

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
const enc3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const encOther = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const encSeen = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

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
    practice_id: practiceA,
    location_name: "Main",
    patient_name: "Ann Alpha",
    mrn: "MRN-A",
    first_name: "Ann",
    last_name: "Alpha",
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    ...partial,
  };
}

function memoryPool(seedEncounters) {
  const encounters = new Map();
  for (const e of seedEncounters) {
    encounters.set(e.id, { ...e });
  }
  const actions = new Map();

  return {
    encounters,
    actions,
    async execute(sql, params = []) {
      const text = String(sql);

      // Practice-scoped encounter load (bulk)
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

      // Patient-scoped encounter load (single mark-seen path)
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

      // Local mark-seen/unseen UPDATE (must leave is_not_seen unchanged)
      if (text.includes("UPDATE public.encounters") && text.includes("RETURNING")) {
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
        row.seen_by_role = targetSeen ? row.seen_by_role || "DOCTOR" : null;
        row.seen_at = targetSeen ? "2026-11-23 12:00:00" : null;
        if (
          !targetSeen &&
          text.includes("WHEN provider_id IS NOT NULL THEN 'RESIDENT'")
        ) {
          if (String(row.provider_id) === String(actorId)) row.provider_id = null;
          if (String(row.resident_id) === String(actorId)) row.resident_id = null;
        }
        return [[row]];
      }

      if (text.includes("DISTINCT visit_status")) {
        return [[{ visit_status: "Completed" }, { visit_status: "Not Seen" }, { visit_status: "Seen" }]];
      }

      // Worklist COUNT
      if (text.includes("COUNT(*)::int AS total") && text.includes("FROM public.encounters e")) {
        const practiceId = params[0];
        const rows = [...encounters.values()].filter(
          (e) => e.practice_id === practiceId && !e.is_delete,
        );
        // crude filter: unseen vs seen worklist SQL
        let filtered = rows;
        if (/NOT IN \('seen', 'completed'\)/i.test(text)) {
          filtered = rows.filter(
            (e) =>
              !["seen", "completed"].includes(
                String(e.visit_status || "").toLowerCase(),
              ),
          );
        } else if (/IN \('seen', 'completed'\)/i.test(text)) {
          filtered = rows.filter((e) =>
            ["seen", "completed"].includes(
              String(e.visit_status || "").toLowerCase(),
            ),
          );
        }
        if (text.includes("is_sidelist") && /false/i.test(text)) {
          filtered = filtered.filter((e) => !e.is_sidelist);
        }
        return [[{ total: filtered.length }]];
      }

      // Worklist list SELECT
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
        if (/NOT IN \('seen', 'completed'\)/i.test(text)) {
          rows = rows.filter(
            (e) =>
              !e.is_sidelist &&
              !["seen", "completed"].includes(
                String(e.visit_status || "").toLowerCase(),
              ),
          );
        } else if (/IN \('seen', 'completed'\)/i.test(text)) {
          rows = rows.filter(
            (e) =>
              !e.is_sidelist &&
              ["seen", "completed"].includes(
                String(e.visit_status || "").toLowerCase(),
              ),
          );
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
          resident_id: e.resident_id || null,
          is_sidelist: e.is_sidelist,
          is_not_seen: e.is_not_seen === true,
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
            if (a.actor_id !== actor || a.practice_id !== practiceId) return false;
            if (a.state !== state) return false;
            if (new Date(a.expires_at).getTime() <= Date.now()) return false;
            const aPatient = a.patient_id == null ? null : String(a.patient_id);
            return aPatient === wantPatient;
          })
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return [list[0] ? [list[0]] : []];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        let targetId = params.find((p) => typeof p === "string" && actions.has(p));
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

      if (text.includes("idempotency_key = ?")) {
        return [[]];
      }

      return [[]];
    },
  };
}

async function main() {
  console.log("\n=== UNIT: intent / collection / method ===");

  {
    pass(
      "1 detect bulk mark today's encounters",
      detectBulkMarkSeenIntent("Mark today's encounters as seen")?.action ===
        "bulk_mark_seen",
    );
    pass(
      "2 detect all my unseen",
      detectBulkMarkSeenIntent("Mark all my unseen encounters as seen")
        ?.allMatching === true,
    );
    pass(
      "3 detect first five",
      detectBulkMarkSeenIntent("Mark the first five unseen encounters as seen")
        ?.limit === 5,
    );
    pass(
      "4 single mark-seen is NOT bulk",
      detectBulkMarkSeenIntent("mark as seen") == null &&
        detectBulkMarkSeenIntent("seen this one") == null,
    );
    pass(
      "5 classify → BULK_ACTION",
      classifyIntentDeterministic("Mark all my unseen encounters as seen")
        .intent === INTENTS.BULK_ACTION,
    );
    pass(
      "6 single seen still WORKFLOW_ACTION",
      classifyIntentDeterministic("seen this one").intent ===
        INTENTS.WORKFLOW_ACTION,
    );
    pass(
      "7 BULK_ACTION does not require patient / chart tools",
      intentRequiresPatient(INTENTS.BULK_ACTION) === false &&
        intentAllowsChartTools(INTENTS.BULK_ACTION) === false,
    );
  }

  {
    clearMethodsForTests();
    ensureApiMethodsRegistered();
    const method = getMethod(METHOD_NAME);
    pass(
      "8 method registered (practice, confirm, no patient)",
      method &&
        method.requiresConfirm === true &&
        method.requiresPatient === false &&
        method.requiresPractice === true &&
        method.writeCapable === true,
    );
  }

  {
    const collection = buildCollectionRef({
      filters: { seen: SEEN_FILTER.UNSEEN },
      encounterIds: [enc1, enc2],
      total: 2,
      practiceId: practiceA,
      contextEpoch: 1,
    });
    const ok = validateWorklistCollection({
      collectionRef: collection,
      clinicalContext: practiceCtx(),
      sessionEpoch: 1,
    });
    pass("9 valid collection accepted", ok.ok === true);

    const wrongPractice = validateWorklistCollection({
      collectionRef: collection,
      clinicalContext: practiceCtx({ practiceId: practiceB }),
      sessionEpoch: 1,
    });
    pass("10 wrong practice rejected", wrongPractice.ok === false);

    const expired = validateWorklistCollection({
      collectionRef: {
        ...collection,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      },
      clinicalContext: practiceCtx(),
      sessionEpoch: 1,
    });
    pass("11 expired collection rejected", expired.ok === false);

    const missing = validateWorklistCollection({
      collectionRef: null,
      clinicalContext: practiceCtx(),
    });
    pass("12 missing collection rejected", missing.ok === false);

    const epochMismatch = validateWorklistCollection({
      collectionRef: collection,
      clinicalContext: practiceCtx(),
      sessionEpoch: 99,
    });
    pass("13 epoch invalidation", epochMismatch.ok === false);
  }

  console.log("\n=== UNIT: preview / commit / gateway ===");

  const pool = memoryPool([
    makeEncounter({ id: enc1, patient_id: patientA, visit_status: "Not Seen", is_not_seen: true, patient_name: "Ann Alpha", mrn: "MRN-A" }),
    makeEncounter({
      id: encSeen,
      patient_id: patientA,
      visit_status: "Completed",
      is_not_seen: false,
      patient_name: "Ann Alpha",
      mrn: "MRN-A",
    }),
    makeEncounter({
      id: enc2,
      patient_id: patientB,
      visit_status: "Not Seen",
      is_not_seen: true,
      patient_name: "Bob Beta",
      mrn: "MRN-B",
      first_name: "Bob",
      last_name: "Beta",
    }),
    makeEncounter({
      id: encOther,
      patient_id: patientB,
      practice_id: practiceB,
      visit_status: "Not Seen",
      is_not_seen: true,
      patient_name: "Other",
    }),
  ]);

  {
    const preview = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1, encSeen, encOther],
    });
    pass(
      "14 mixed eligible / already-seen / blocked preview",
      preview.ok &&
        !preview.noop &&
        preview.eligible.length === 1 &&
        preview.alreadySeen.length === 1 &&
        preview.blocked.length === 1 &&
        /Eligible/i.test(preview.previewText) &&
        /Already seen/i.test(preview.previewText) &&
        /Blocked/i.test(preview.previewText) &&
        /confirm/i.test(preview.previewText),
      `elig=${preview.eligible.length} seen=${preview.alreadySeen.length} blocked=${preview.blocked.length}`,
    );
  }

  {
    const empty = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [],
    });
    pass("15 empty selection is noop", empty.noop === true);
  }

  {
    const already = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [encSeen],
    });
    pass(
      "16 already-seen only is noop",
      already.noop === true && already.alreadySeen.length === 1,
    );
  }

  {
    process.env.CHATBOT_TEST_SEEN_PERM = "deny";
    let denied = false;
    try {
      await previewBulkMarkSeen(pool, practiceCtx(), {
        encounterIds: [enc1],
      });
    } catch (err) {
      denied = /permission/i.test(err.message) || err.status === 403;
    }
    delete process.env.CHATBOT_TEST_SEEN_PERM;
    pass("17 missing permission denied", denied);
  }

  {
    const proposed = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      payload: { encounterIds: [enc1, enc2] },
      authToken: "test-token",
    });
    pass(
      "18 propose bulk stores null patient_id preview",
      proposed.ok &&
        proposed.action?.state === ACTION_STATES.PREVIEW &&
        proposed.action.patientId == null &&
        proposed.action.actionType === ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN &&
        /confirm/i.test(proposed.previewText),
    );

    const pending = await getLatestPreviewForActor(pool, practiceCtx());
    pass(
      "19 pending preview isolated to practice scope",
      pending?.id === proposed.action.id,
    );

    // Wrong practice cannot confirm
    let wrongPracticeDenied = false;
    try {
      await approveAndCommitAction(
        pool,
        practiceCtx({ practiceId: practiceB }),
        { actionId: proposed.action.id },
      );
    } catch (err) {
      wrongPracticeDenied = err.status === 403;
    }
    pass("20 wrong practice confirm denied", wrongPracticeDenied);

    const cancelled = await rejectAction(
      pool,
      practiceCtx(),
      proposed.action.id,
      "cancelled_by_user",
    );
    pass(
      "21 cancel → zero writes",
      cancelled.state === ACTION_STATES.REJECTED &&
        pool.encounters.get(enc1).visit_status === "Not Seen" &&
        pool.encounters.get(enc2).visit_status === "Not Seen",
    );
  }

  {
    // Reset statuses
    pool.encounters.get(enc1).visit_status = "Not Seen";
    pool.encounters.get(enc1).is_not_seen = true;
    pool.encounters.get(enc2).visit_status = "Not Seen";
    pool.encounters.get(enc2).is_not_seen = true;

    const proposed = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      payload: { encounterIds: [enc1, enc2] },
    });

    const committed = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: proposed.action.id,
    });
    pass(
      "22 bulk mark seen commits both",
      committed.ok &&
        pool.encounters.get(enc1).visit_status !== "Not Seen" &&
        pool.encounters.get(enc2).visit_status !== "Not Seen" &&
        /Successfully updated: 2/i.test(committed.message),
      String(committed.message).slice(0, 120),
    );

    const replay = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: proposed.action.id,
    });
    pass(
      "23 repeated confirmation is idempotent replay",
      replay.ok && replay.replayed === true,
    );
  }

  {
    // Collection changed after preview: confirm with mismatched fingerprint
    pool.encounters.get(enc1).visit_status = "Not Seen";
    pool.encounters.get(enc1).is_not_seen = true;
    const fp = snapshotFingerprint([enc1]);
    let changedDenied = false;
    try {
      await commitBulkMarkSeen(pool, practiceCtx(), {
        encounterIds: [enc1, enc2],
        expectedFingerprint: fp,
      });
    } catch (err) {
      changedDenied = err.status === 409 || /snapshot changed/i.test(err.message);
    }
    pass("24 collection/snapshot changed after preview denied", changedDenied);
  }

  {
    // Partial backend failure: remove enc2 mid-flight by marking deleted
    pool.encounters.get(enc1).visit_status = "Not Seen";
    pool.encounters.get(enc1).is_not_seen = true;
    pool.encounters.get(enc2).visit_status = "Not Seen";
    pool.encounters.get(enc2).is_not_seen = true;
    pool.encounters.get(enc2).is_delete = true;

    const outcome = await commitBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1, enc2],
    });
    pass(
      "25 partial failures reported per encounter",
      outcome.updated.length === 1 &&
        outcome.failed.length === 1 &&
        /Failed/i.test(outcome.message) &&
        !outcome.ok,
      `updated=${outcome.updated.length} failed=${outcome.failed.length}`,
    );
    pool.encounters.get(enc2).is_delete = false;
  }

  {
    const ids = Array.from({ length: BULK_SEEN_MAX + 3 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    let limited = false;
    try {
      await previewBulkMarkSeen(pool, practiceCtx(), { encounterIds: ids });
    } catch (err) {
      limited = /limited/i.test(err.message) || err.status === 400;
    }
    pass("26 batch limit enforced", limited);
  }

  console.log("\n=== UNIT: handler + collection resolution ===");

  {
    const collection = buildCollectionRef({
      filters: {
        seen: SEEN_FILTER.UNSEEN,
        sidelist: SIDELIST_FILTER.EXCLUDE,
      },
      encounterIds: [enc1],
      total: 1,
      practiceId: practiceA,
      contextEpoch: 1,
    });

    // Reset enc1
    pool.encounters.get(enc1).visit_status = "Not Seen";
    pool.encounters.get(enc1).is_not_seen = true;

    const handled = await handleBulkMarkSeen({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "Mark selected encounters as seen",
      collectionRef: collection,
      sessionEpoch: 1,
      contextEpoch: 1,
    });
    pass(
      "27 handler preview from trusted collection",
      handled?.proposed &&
        /BULK MARK SEEN/i.test(handled.message) &&
        /confirm/i.test(handled.message),
      String(handled?.message || "").slice(0, 80),
    );

    const cancelMsg = await handleBulkMarkSeen({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "cancel",
      collectionRef: collection,
      sessionEpoch: 1,
    });
    pass(
      "28 handler cancel zero writes",
      /Cancelled/i.test(cancelMsg?.message || "") &&
        pool.encounters.get(enc1).visit_status === "Not Seen",
    );
  }

  {
    // LLM-supplied IDs must not be trusted: resolve without collection refreshes from filters
    const resolved = await resolveBulkSeenTargets({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "Mark all my unseen encounters as seen",
      collectionRef: {
        kind: "PRACTICE_WORKLIST",
        collectionId: "fake",
        practiceId: practiceA,
        filter: { seen: SEEN_FILTER.UNSEEN },
        // Poisoned IDs from "LLM" — validation may accept if not expired; allMatching re-queries
        encounterIds: [encOther],
        total: 1,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        contextEpoch: 1,
      },
      sessionEpoch: 1,
    });
    pass(
      "29 all-matching ignores poisoned LLM IDs (re-query)",
      resolved.ok &&
        resolved.source === "worklist_refresh" &&
        !resolved.encounterIds.includes(encOther),
      `source=${resolved.source} ids=${(resolved.encounterIds || []).join(",")}`,
    );
  }

  {
    const resolvedMissing = await resolveBulkSeenTargets({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "Mark selected encounters as seen",
      collectionRef: null,
      sessionEpoch: 1,
    });
    pass(
      "30 missing collection refreshes worklist",
      resolvedMissing.needsRefresh === true &&
        resolvedMissing.collection != null,
    );
  }

  {
    // Empty worklist
    const emptyPool = memoryPool([]);
    const emptyResolved = await resolveBulkSeenTargets({
      pool: emptyPool,
      clinicalContext: practiceCtx(),
      prompt: "Mark all unseen encounters as seen",
      collectionRef: null,
    });
    pass(
      "31 empty worklist",
      emptyResolved.ok && emptyResolved.empty === true,
    );
  }

  {
    // Pagination / all-matching semantics: first N
    const many = [];
    for (let i = 0; i < 8; i++) {
      const id = `eeeeeeee-eeee-4eee-8eee-${String(i).padStart(12, "0")}`;
      many.push(
        makeEncounter({
          id,
          patient_id: patientA,
          visit_status: "Not Seen",
          is_not_seen: true,
        }),
      );
    }
    const manyPool = memoryPool(many);
    const firstFive = await resolveBulkSeenTargets({
      pool: manyPool,
      clinicalContext: practiceCtx(),
      prompt: "Mark the first five unseen encounters as seen",
      collectionRef: null,
    });
    pass(
      "32 first-five limit / pagination semantics",
      firstFive.ok && firstFive.encounterIds.length === 5,
      `count=${firstFive.encounterIds?.length}`,
    );
  }

  {
    // Patient mismatch: practice load ok but patient-scoped load fails if wrong patient_id forged
    // Cross-practice already covered; patient/encounter mismatch via blocked in preview
    const mismatchPreview = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [encOther],
    });
    pass(
      "33 patient/encounter mismatch (wrong practice) blocked",
      mismatchPreview.noop && mismatchPreview.blocked.length === 1,
    );
  }

  {
    // Unauthorized clinician (no practice scope)
    let unauth = false;
    try {
      await previewBulkMarkSeen(
        pool,
        createClinicalContext({
          actorId,
          practiceId: null,
          patientId: null,
          epoch: 1,
        }),
        { encounterIds: [enc1] },
      );
    } catch (err) {
      unauth = err.status === 403;
    }
    pass("34 unauthorized clinician denied", unauth);
  }

  console.log("\n=== UNIT: individual mark-seen regression ===");

  {
    pool.encounters.get(enc1).visit_status = "Not Seen";
    pool.encounters.get(enc1).is_not_seen = true;
    const ctx = patientCtx(patientA);
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId: enc1,
      seen: true,
    });
    pass(
      "35 individual mark-seen preview still works",
      preview.ok && !preview.noop && /confirm/i.test(preview.previewText),
    );
    const committed = await commitEncounterSeenChange(pool, ctx, {
      encounterId: enc1,
      seen: true,
    });
    pass(
      "36 individual mark-seen commit still works",
      committed.ok && isCurrentlySeen(pool.encounters.get(enc1)),
    );
  }

  {
    pass(
      "37 confirm/cancel helpers unchanged",
      isActionConfirmation("confirm") && isActionCancellation("cancel"),
    );
    pass(
      "38 practice scope helper",
      hasAuthorizedPracticeScope(practiceCtx()) === true,
    );
  }

  console.log("\n=== UNIT: Phase 3.3 bulk mark unseen ===");

  {
    pass(
      "39 detect mark seen as unseen",
      detectBulkMarkSeenIntent(
        "Mark all today's seen encounters as unseen",
      )?.action === "bulk_mark_unseen" &&
        detectBulkMarkSeenIntent(
          "Mark all today's seen encounters as unseen",
        )?.seen === false,
    );
    pass(
      "40 detect first five completed as unseen",
      detectBulkMarkSeenIntent(
        "Mark the first five completed encounters as unseen",
      )?.seen === false &&
        detectBulkMarkSeenIntent(
          "Mark the first five completed encounters as unseen",
        )?.limit === 5,
    );
    pass(
      "41 mark unseen-as-seen vs seen-as-unseen",
      detectBulkMarkSeenIntent("Mark all unseen encounters as seen")
        ?.seen === true &&
        detectBulkMarkSeenIntent("Mark all seen encounters as unseen")
          ?.seen === false,
    );
    pass(
      "42 show all unseen is NOT a write",
      detectBulkMarkSeenIntent("Show all unseen encounters") == null &&
        detectPracticeWorklistIntent("Show all unseen encounters") != null,
    );
    pass(
      "43 ambiguous mark-all asks clarification",
      detectAmbiguousBulkSeenIntent("Mark all today's encounters")
        ?.ambiguous === true &&
        classifyIntentDeterministic("Mark all today's encounters").intent ===
          INTENTS.CLARIFICATION,
    );
    pass(
      "44 individual mark unseen not bulk",
      detectBulkMarkSeenIntent("Mark this encounter as unseen") == null &&
        classifyIntentDeterministic("Mark this encounter as unseen")
          .intent === INTENTS.WORKFLOW_ACTION,
    );
  }

  {
    // Reset: enc1/encSeen completed, enc2 already unseen
    pool.encounters.get(enc1).visit_status = "Completed";
    pool.encounters.get(enc1).is_not_seen = false;
    pool.encounters.get(enc1).provider_id = actorId;
    pool.encounters.get(encSeen).visit_status = "Seen";
    pool.encounters.get(encSeen).is_not_seen = false;
    pool.encounters.get(enc2).visit_status = "Not Seen";
    pool.encounters.get(enc2).is_not_seen = false;

    const mixed = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1, encSeen, enc2],
      seen: false,
    });
    pass(
      "45 mixed seen/unseen → eligible + already-unseen",
      mixed.eligible.length === 2 &&
        mixed.alreadyInState.length === 1 &&
        /BULK MARK UNSEEN/i.test(mixed.previewText) &&
        /is_not_seen/i.test(mixed.previewText),
    );

    const already = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc2],
      seen: false,
    });
    pass(
      "46 already-unseen noop",
      already.noop === true && already.alreadyInState.length === 1,
    );
  }

  {
    pool.encounters.get(enc1).visit_status = "Completed";
    pool.encounters.get(enc1).is_not_seen = false;
    pool.encounters.get(enc2).visit_status = "Completed";
    pool.encounters.get(enc2).is_not_seen = false;
    const preview = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1, enc2],
      seen: false,
    });
    const proposed = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      payload: {
        ...(preview.payload || {}),
        seen: false,
      },
      previewOverride: preview,
    });
    await rejectAction(
      pool,
      practiceCtx(),
      proposed.action.id,
      "cancelled_by_user",
    );
    pass(
      "47 cancel bulk unseen → zero writes",
      pool.encounters.get(enc1).visit_status === "Completed" &&
        pool.encounters.get(enc2).visit_status === "Completed",
    );

    const preview2 = await previewBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1, enc2],
      seen: false,
    });
    const prop2 = await proposeAction(pool, practiceCtx(), {
      actionType: ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN,
      payload: { ...preview2.payload, seen: false },
      previewOverride: preview2,
    });
    const pending = await getLatestPreviewForActor(pool, practiceCtx());
    const c1 = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: pending.id,
    });
    const c2 = await approveAndCommitAction(pool, practiceCtx(), {
      actionId: pending.id,
    });
    pass(
      "48 bulk unseen confirm + replay",
      c1.ok &&
        c2.ok &&
        c2.replayed === true &&
        pool.encounters.get(enc1).visit_status === "Not Seen" &&
        pool.encounters.get(enc2).visit_status === "Not Seen" &&
        pool.encounters.get(enc1).is_not_seen === false &&
        prop2.ok,
    );
  }

  {
    pool.encounters.get(enc1).visit_status = "Completed";
    pool.encounters.get(enc1).is_not_seen = true; // separate flag must survive
    const before = pool.encounters.get(enc1).is_not_seen;
    await commitBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1],
      seen: false,
    });
    // already unseen after reset? set Completed first
    pool.encounters.get(enc1).visit_status = "Completed";
    pool.encounters.get(enc1).is_not_seen = true;
    const out = await commitBulkMarkSeen(pool, practiceCtx(), {
      encounterIds: [enc1],
      seen: false,
    });
    pass(
      "49 is_not_seen unchanged after bulk unseen",
      out.updated.length === 1 &&
        pool.encounters.get(enc1).visit_status === "Not Seen" &&
        pool.encounters.get(enc1).is_not_seen === true &&
        before === true,
    );
  }

  {
    const resolved = await resolveBulkSeenTargets({
      pool,
      clinicalContext: practiceCtx(),
      prompt: "Mark the first five completed encounters as unseen",
      intent: detectBulkMarkSeenIntent(
        "Mark the first five completed encounters as unseen",
      ),
    });
    pass(
      "50 first-N unseen resolves seen/completed rows only",
      resolved.ok &&
        (resolved.encounterIds || []).every((id) => {
          const st = String(pool.encounters.get(id)?.visit_status || "").toLowerCase();
          return st === "seen" || st === "completed";
        }),
    );

    const todayIntent = detectBulkMarkSeenIntent(
      "Mark all today's seen encounters as unseen",
    );
    pass(
      "51 today's seen → unseen intent filters SEEN",
      todayIntent?.seen === false &&
        todayIntent?.worklistHint?.seen === SEEN_FILTER.SEEN,
    );
  }

  {
    let stale = false;
    try {
      await commitBulkMarkSeen(pool, practiceCtx(), {
        encounterIds: [enc1],
        expectedFingerprint: "deadbeefdeadbeefdeadbeef",
        seen: false,
      });
    } catch (e) {
      stale = e.status === 409;
    }
    pass("52 stale fingerprint blocks bulk unseen", stale);

    process.env.CHATBOT_TEST_SEEN_PERM = "deny";
    let missingPerm = false;
    try {
      await previewBulkMarkSeen(pool, practiceCtx(), {
        encounterIds: [enc1],
        seen: false,
        authToken: "x",
      });
    } catch (e) {
      missingPerm = e.status === 403;
    }
    delete process.env.CHATBOT_TEST_SEEN_PERM;
    pass("53 missing permission blocks bulk unseen", missingPerm);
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
