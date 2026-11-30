/**
 * Scenario 13 — Add / remove / check encounter Sidelist
 *
 * Usage:
 *   node scripts/test-encounter-sidelist-action.js
 */

require("dotenv").config();
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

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
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
const encounterOther = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  DEFAULT_SIDELIST_REASON,
  UPDATE_METHOD_NAME,
  STATUS_METHOD_NAME,
  detectSidelistWriteIntent,
  detectSidelistStatusIntent,
  extractSidelistReason,
  previewEncounterSidelistChange,
  commitEncounterSidelistChange,
  getEncounterSidelistStatus,
} = require("../services/actions/encounterSidelistAction");
const {
  resolveEncounterTargetForWrite,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  previewEncounterSeenChange,
  commitEncounterSeenChange,
} = require("../services/actions/encounterSeenAction");
const {
  clearMethodsForTests,
  getMethod,
  prepareMethodCall,
  executeMethod,
  previewMethod,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  routeByFastMatch,
} = require("../services/apiMethods/methodRouter");
const backendApiClient = require("../services/backendApiClient");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  handleSupportedWorkflowAction,
} = require("../handlers/actionHandler");
const {
  detectSaveClinicalNoteDraftIntent,
} = require("../services/actions/clinicalNoteDraftAction");

function ctx(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    encounterId,
    ...overrides,
  });
}

function memoryPool(seed = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "IP Visit",
    provider_id: actorId,
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    is_not_seen: true,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    is_sidelist: Boolean(seed.is_sidelist),
    sidelist_reason: seed.sidelist_reason || null,
    practice_id: practiceA,
    location_name: "TEST LOC",
  });
  if (seed.extraEncounter) {
    encounters.set(seed.extraEncounter.id, seed.extraEncounter);
  }

  const actions = new Map();
  let patchCalls = 0;
  const pool = {
    encounters,
    actions,
    get patchCalls() {
      return patchCalls;
    },
    bumpPatch() {
      patchCalls += 1;
    },
    async execute(sql, params = []) {
      const text = String(sql);

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("e.patient_id = ?") &&
        text.includes("ORDER BY")
      ) {
        const patientId = params[0];
        const practiceId = params[1];
        const limit = Number(params[2]) || 25;
        const rows = [...encounters.values()]
          .filter(
            (e) =>
              e.patient_id === patientId &&
              e.practice_id === practiceId &&
              !e.is_delete,
          )
          .slice(0, limit)
          .map((e) => ({
            encounterId: e.id,
            dateOfService: e.date_of_service,
            visitStatus: e.visit_status,
            isSidelist: Boolean(e.is_sidelist),
          }));
        return [rows];
      }

      if (
        text.includes("FROM public.encounters e") &&
        text.includes("WHERE e.id = ?")
      ) {
        const id = params[0];
        const patientId = params[1];
        const practiceId = params[2];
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

      if (
        text.includes("UPDATE public.encounters") &&
        text.includes("visit_status") &&
        text.includes("RETURNING")
      ) {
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
        return [[{ visit_status: "Not Seen" }, { visit_status: "Completed" }]];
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

      if (
        text.includes("FROM chatbot_action_requests") &&
        text.includes("WHERE id = ?")
      ) {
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
          .sort((a, b) =>
            String(b.created_at).localeCompare(String(a.created_at)),
          );
        return [list[0] ? [list[0]] : []];
      }

      if (text.includes("UPDATE chatbot_action_requests")) {
        let targetId = params.find(
          (p) => typeof p === "string" && actions.has(p),
        );
        const row = targetId ? actions.get(targetId) : null;
        if (!row) return [{ affectedRows: 0 }];
        if (text.includes("error_message")) {
          row.state = params[0];
          row.error_message = params[1];
        } else if (text.includes("approved_at")) {
          row.state = params[0];
          row.approved_at = new Date().toISOString();
        } else if (text.includes("result")) {
          row.state = params[0];
          row.result = JSON.parse(params[1]);
          row.committed_at = new Date().toISOString();
        } else if (text.includes("EXPIRED")) {
          row.state = ACTION_STATES.EXPIRED;
        } else if (text.includes("state = ?")) {
          row.state = params[0];
        }
        row.updated_at = new Date().toISOString();
        return [{ affectedRows: 1 }];
      }

      return [[]];
    },
  };
  return pool;
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();

  console.log("\n=== UNIT: intents / registry ===");
  {
    pass(
      "1 update + status methods registered",
      Boolean(getMethod(UPDATE_METHOD_NAME)?.backend?.path?.includes("/sidelist")) &&
        Boolean(getMethod(STATUS_METHOD_NAME)) &&
        getMethod(STATUS_METHOD_NAME).writeCapable === false,
    );

    const add = detectSidelistWriteIntent("Add this encounter to my Sidelist.");
    const rem = detectSidelistWriteIntent(
      "Remove this encounter from the Sidelist.",
    );
    const reasonHit = detectSidelistWriteIntent(
      "Add this encounter to my Sidelist because follow-up is required.",
    );
    pass(
      "2 write intents add/remove + reason",
      add?.is_sidelist === true &&
        rem?.is_sidelist === false &&
        /follow-up is required/i.test(reasonHit?.sidelist_reason || ""),
    );

    pass(
      "3 status intent is read-only detector",
      detectSidelistStatusIntent("Is this encounter in my Sidelist?") != null &&
        detectSidelistWriteIntent("Is this encounter in my Sidelist?") == null &&
        detectSidelistStatusIntent("Show me the Sidelist status.") != null,
    );

    pass(
      "4 extractSidelistReason + default constant",
      extractSidelistReason(
        "Sidelist this because follow-up is required",
      ) === "follow-up is required" &&
        DEFAULT_SIDELIST_REASON === "Sidelisted",
    );

    const fastAdd = routeByFastMatch("Move this patient to the Sidelist.");
    const fastStatus = routeByFastMatch(
      "Check whether this patient is sidelisted.",
    );
    pass(
      "5 fastMatch routes write vs status",
      fastAdd?.methodName === UPDATE_METHOD_NAME &&
        fastAdd?.payload?.is_sidelist === true &&
        fastStatus?.methodName === STATUS_METHOD_NAME,
    );

    const built = backendApiClient.buildBackendRequest(
      "/patients/encounters/:encounterId/sidelist",
      {
        encounterId: "abc",
        is_sidelist: true,
        sidelist_reason: "Sidelisted",
      },
      "PATCH",
    );
    pass(
      "6 backend path normalizes to /api/patients/.../sidelist",
      backendApiClient.normalizeApiPath("/patients/x") === "/api/patients/x" &&
        built.path === "/api/patients/encounters/abc/sidelist" &&
        built.body?.is_sidelist === true &&
        built.body?.sidelist_reason === "Sidelisted",
    );
  }

  console.log("\n=== UNIT: add / remove / status ===");
  const pool = memoryPool({ is_sidelist: false });

  {
    const preview = await previewEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: true,
      sidelist_reason: null,
    });
    pass(
      "7 add preview asks confirm (default reason)",
      preview.ok &&
        !preview.noop &&
        /confirm/i.test(preview.previewText) &&
        preview.sidelist_reason === DEFAULT_SIDELIST_REASON &&
        pool.encounters.get(encounterId).is_sidelist === false,
    );

    const committed = await commitEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: true,
      sidelist_reason: DEFAULT_SIDELIST_REASON,
    });
    pass(
      "8 add encounter commits locally",
      committed.ok &&
        pool.encounters.get(encounterId).is_sidelist === true &&
        pool.encounters.get(encounterId).sidelist_reason ===
          DEFAULT_SIDELIST_REASON,
      committed.message,
    );
  }

  {
    const status = await getEncounterSidelistStatus(pool, ctx(), encounterId);
    pass(
      "9 read current Sidelist status (on list)",
      status.ok &&
        status.is_sidelist === true &&
        /yes/i.test(status.message) &&
        pool.patchCalls === 0,
    );
  }

  {
    const preview = await previewEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: false,
    });
    pass(
      "10 remove preview asks confirm",
      preview.ok && !preview.noop && /REMOVE/i.test(preview.previewText),
    );
    const committed = await commitEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: false,
      sidelist_reason: null,
    });
    pass(
      "11 remove encounter commits",
      committed.ok &&
        pool.encounters.get(encounterId).is_sidelist === false &&
        pool.encounters.get(encounterId).sidelist_reason == null,
    );
  }

  {
    const status = await getEncounterSidelistStatus(pool, ctx(), encounterId);
    pass(
      "12 status after remove is off list",
      status.ok && status.is_sidelist === false && /no —/i.test(status.message),
    );
  }

  console.log("\n=== UNIT: idempotency / authz ===");
  {
    pool.encounters.get(encounterId).is_sidelist = true;
    pool.encounters.get(encounterId).sidelist_reason = "Already there";
    const noopAdd = await previewEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: true,
    });
    pass(
      "13 add when already sidelisted → noop (no PATCH)",
      noopAdd.noop === true && /already on the Sidelist/i.test(noopAdd.previewText),
    );

    pool.encounters.get(encounterId).is_sidelist = false;
    pool.encounters.get(encounterId).sidelist_reason = null;
    const noopRem = await previewEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: false,
    });
    pass(
      "14 remove when not sidelisted → noop",
      noopRem.noop === true && /already not on the Sidelist/i.test(noopRem.previewText),
    );
  }

  {
    const prepared = await prepareMethodCall(UPDATE_METHOD_NAME, {
      clinicalContext: ctx({ encounterId: null }),
      payload: { is_sidelist: true, hintPrompt: "add to sidelist" },
      history: [],
      pool: memoryPool({
        is_sidelist: false,
        extraEncounter: {
          id: encounterOther,
          patient_id: patientA,
          visit_status: "Not Seen",
          date_of_service: "2026-10-01",
          is_delete: false,
          is_sidelist: false,
          practice_id: practiceA,
          location_name: "OTHER",
        },
      }),
    });
    // Two encounters, no context encounterId → unresolved → ask
    pass(
      "15 missing / ambiguous encounter asks for id",
      prepared.ok === false &&
        prepared.needsInput === true &&
        prepared.missing?.some((m) => m.key === "encounterId"),
      prepared.message?.slice(0, 80),
    );
  }

  {
    const ambiguous = resolveEncounterTargetForWrite({
      prompt: "add to sidelist",
      clinicalContext: ctx({ encounterId: null }),
      encounters: [
        { encounterId, dateOfService: "2026-11-19" },
        { encounterId: encounterOther, dateOfService: "2026-10-01" },
      ],
    });
    pass(
      "16 ambiguous encounter never silent latest",
      ambiguous.encounterId == null && ambiguous.reason === "unresolved",
    );
  }

  {
    let deniedPatient = false;
    try {
      await previewEncounterSidelistChange(
        pool,
        ctx({ patientId: patientB }),
        { encounterId, is_sidelist: true },
      );
    } catch (err) {
      deniedPatient = err.status === 403 || err.status === 404;
    }
    pass("17 patient/encounter mismatch denied", deniedPatient);

    let deniedPractice = false;
    try {
      await previewEncounterSidelistChange(
        pool,
        ctx({ practiceId: practiceB }),
        { encounterId, is_sidelist: true },
      );
    } catch (err) {
      deniedPractice = err.status === 403 || err.status === 404;
    }
    pass("18 wrong practice denied", deniedPractice);

    let deniedActor = false;
    try {
      await previewEncounterSidelistChange(
        pool,
        ctx({ actorId: null }),
        { encounterId, is_sidelist: true },
      );
    } catch (err) {
      deniedActor = err.status === 401 || err.status === 403;
    }
    pass("19 unauthorized clinician denied", deniedActor);
  }

  console.log("\n=== UNIT: confirm / cancel / backend ===");
  {
    pool.encounters.get(encounterId).is_sidelist = false;
    pool.encounters.get(encounterId).sidelist_reason = null;

    const prepared = await prepareMethodCall(UPDATE_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: {
        is_sidelist: true,
        sidelist_reason: "follow-up is required",
        hintPrompt: "add to sidelist because follow-up is required",
      },
      history: [],
      pool,
    });
    pass(
      "20 reason preserved when supplied",
      prepared.ok &&
        prepared.payload.sidelist_reason === "follow-up is required",
    );

    const proposed = await proposeAction(pool, ctx(), {
      actionType: ACTION_TYPES.API_METHOD,
      payload: {
        methodName: UPDATE_METHOD_NAME,
        ...prepared.payload,
      },
    });
    pass(
      "21 propose stores preview",
      proposed.ok &&
        proposed.action?.state === ACTION_STATES.PREVIEW &&
        !pool.encounters.get(encounterId).is_sidelist,
    );

    await rejectAction(pool, ctx(), proposed.action.id, "cancelled_by_user");
    pass(
      "22 cancel never calls PATCH / leaves unchanged",
      pool.encounters.get(encounterId).is_sidelist === false,
    );
  }

  {
    pool.encounters.get(encounterId).is_sidelist = false;
    const prepared = await prepareMethodCall(UPDATE_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: { is_sidelist: true, hintPrompt: "sidelist this encounter" },
      history: [],
      pool,
    });
    pass(
      "23 default reason used when omitted",
      prepared.ok &&
        prepared.payload.sidelist_reason === DEFAULT_SIDELIST_REASON,
    );

    const proposed = await proposeAction(pool, ctx(), {
      actionType: ACTION_TYPES.API_METHOD,
      payload: { methodName: UPDATE_METHOD_NAME, ...prepared.payload },
    });
    const committed = await approveAndCommitAction(pool, ctx(), {
      actionId: proposed.action.id,
    });
    pass(
      "24 backend/local success after confirm",
      committed.ok &&
        pool.encounters.get(encounterId).is_sidelist === true &&
        /Sidelist/i.test(committed.message || ""),
      committed.message,
    );
  }

  {
    // Status check never routes to write / never PATCHes
    const statusMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Is this encounter in my Sidelist?",
      history: [],
      forceRoute: true,
    });
    const before = pool.encounters.get(encounterId).is_sidelist;
    pass(
      "25 status check is read-only (no confirm / no write)",
      /Sidelist/i.test(statusMsg || "") &&
        !/confirm/i.test(statusMsg || "") &&
        pool.encounters.get(encounterId).is_sidelist === before,
      String(statusMsg).slice(0, 100),
    );
  }

  {
    // Missing JWT when backend path forced
    const origWrites = process.env.CHATBOT_WRITE_VIA_BACKEND;
    const origInvoke = backendApiClient.invokeRegisteredBackendMethod;
    process.env.CHATBOT_WRITE_VIA_BACKEND = "1";
    process.env.MAIN_BACKEND_URL =
      process.env.MAIN_BACKEND_URL || "http://127.0.0.1:9";

    let missingJwt = false;
    try {
      await commitEncounterSidelistChange(pool, ctx(), {
        encounterId,
        is_sidelist: false,
        sidelist_reason: null,
        authToken: null,
      });
    } catch (err) {
      missingJwt = err.status === 401;
    }
    pass("26 missing JWT denied before backend PATCH", missingJwt);

    let patchFail = false;
    let patchCalled = false;
    backendApiClient.invokeRegisteredBackendMethod = async () => {
      patchCalled = true;
      const { AuthorizationError } = require("../services/authorizationService");
      throw new AuthorizationError(502, "Backend PATCH failed");
    };
    try {
      await commitEncounterSidelistChange(pool, ctx(), {
        encounterId,
        is_sidelist: false,
        sidelist_reason: null,
        authToken: "fake-token",
      });
    } catch (err) {
      patchFail = /failed/i.test(err.message || "");
    }
    pass(
      "27 backend PATCH failure surfaces error",
      patchCalled && patchFail,
    );

    let backendSuccess = false;
    backendApiClient.invokeRegisteredBackendMethod = async (_backend, args) => {
      pool.encounters.get(args.encounterId).is_sidelist = Boolean(
        args.is_sidelist,
      );
      pool.encounters.get(args.encounterId).sidelist_reason =
        args.sidelist_reason;
      return {
        ok: true,
        message: "Sidelist updated successfully",
        data: {
          id: args.encounterId,
          is_sidelist: args.is_sidelist,
          sidelist_reason: args.sidelist_reason,
        },
      };
    };
    // Reset to on-list then remove via mocked backend
    pool.encounters.get(encounterId).is_sidelist = true;
    const viaBackend = await commitEncounterSidelistChange(pool, ctx(), {
      encounterId,
      is_sidelist: false,
      sidelist_reason: null,
      authToken: "fake-token",
    });
    backendSuccess =
      viaBackend.ok &&
      viaBackend.via === "backend_api" &&
      pool.encounters.get(encounterId).is_sidelist === false;
    pass("28 backend PATCH success path", backendSuccess);

    // Re-authorization failure immediately before execution
    let reauthFail = false;
    backendApiClient.invokeRegisteredBackendMethod = async () => {
      throw new Error("should not reach PATCH after reauth fail");
    };
    try {
      await commitEncounterSidelistChange(
        pool,
        ctx({ patientId: patientB }),
        {
          encounterId,
          is_sidelist: true,
          sidelist_reason: DEFAULT_SIDELIST_REASON,
          authToken: "fake-token",
        },
      );
    } catch (err) {
      reauthFail = err.status === 403 || err.status === 404;
    }
    pass(
      "29 re-authorization failure blocks PATCH",
      reauthFail,
    );

    backendApiClient.invokeRegisteredBackendMethod = origInvoke;
    process.env.CHATBOT_WRITE_VIA_BACKEND = origWrites || "0";
  }

  {
    // No-op path must not invoke backend
    process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
    pool.encounters.get(encounterId).is_sidelist = true;
    const previewed = await previewMethod(UPDATE_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: {
        encounterId,
        is_sidelist: true,
        sidelist_reason: DEFAULT_SIDELIST_REASON,
      },
      pool,
    });
    pass(
      "30 duplicate/no-op never proposes write",
      previewed.ok && previewed.preview?.noop === true,
    );

    const statusExec = await executeMethod(STATUS_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: { encounterId },
      pool,
      authToken: null,
    });
    pass(
      "31 status execute never requires backend token",
      statusExec.ok &&
        statusExec.result?.is_sidelist === true &&
        statusExec.result?.via === "local_read",
    );
  }

  console.log("\n=== REGRESSION: mark-seen + save-note intents ===");
  {
    const seenPrev = await previewEncounterSeenChange(pool, ctx(), {
      encounterId,
      seen: true,
    });
    // Currently Not Seen → preview should not be noop for seen=true
    pool.encounters.get(encounterId).visit_status = "Not Seen";
    pool.encounters.get(encounterId).is_not_seen = true;
    const seenPrev2 = await previewEncounterSeenChange(pool, ctx(), {
      encounterId,
      seen: true,
    });
    pass(
      "32 mark-seen preview still works",
      seenPrev2.ok && !seenPrev2.noop,
    );
    const seenCommit = await commitEncounterSeenChange(pool, ctx(), {
      encounterId,
      seen: true,
    });
    const afterSeen = String(
      pool.encounters.get(encounterId).visit_status || "",
    ).toLowerCase();
    pass(
      "33 mark-seen commit still works",
      seenCommit.ok &&
        (afterSeen === "seen" ||
          afterSeen === "completed" ||
          afterSeen.includes("progress")),
      `status=${afterSeen}`,
    );

    pass(
      "34 save-note intent still detected",
      Boolean(
        detectSaveClinicalNoteDraftIntent(
          "generate a clinical note and save without signing",
        ),
      ) &&
        !detectSaveClinicalNoteDraftIntent("add this to my sidelist"),
    );

    pass(
      "35 sidelist write does not steal seen fastMatch",
      routeByFastMatch("seen this one")?.methodName ===
        "mark_encounter_seen_status" &&
        routeByFastMatch("add this encounter to my Sidelist.")?.methodName ===
          UPDATE_METHOD_NAME,
    );

    // silence unused
    void seenPrev;
  }

  {
    // Handler E2E add → confirm
    pool.encounters.get(encounterId).is_sidelist = false;
    pool.encounters.get(encounterId).sidelist_reason = null;
    const previewMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Add this encounter to my Sidelist.",
      history: [],
      forceRoute: true,
    });
    pass(
      "36 handler preview for add",
      /confirm/i.test(previewMsg || "") &&
        pool.encounters.get(encounterId).is_sidelist === false,
      String(previewMsg).slice(0, 90),
    );
    const commitMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "confirm",
      history: [],
    });
    pass(
      "37 handler confirm adds to Sidelist",
      pool.encounters.get(encounterId).is_sidelist === true &&
        /Sidelist/i.test(commitMsg || ""),
      String(commitMsg).slice(0, 90),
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
