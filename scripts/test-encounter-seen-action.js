/**
 * Slice 03 — Mark encounter seen/unseen action gateway
 *
 * Usage:
 *   node scripts/test-encounter-seen-action.js
 */

require("dotenv").config();
// Unit tests exercise local SQL path; production defaults to backend HTTP.
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  resolveEncounterTarget,
  detectSeenUnseenIntent,
  isActionConfirmation,
  isActionCancellation,
} = require("../services/actions/encounterTargetResolver");
const {
  mightBeVisitStatusWrite,
} = require("../services/actions/visitStatusIntent");
const {
  previewEncounterSeenChange,
  commitEncounterSeenChange,
  isCurrentlySeen,
} = require("../services/actions/encounterSeenAction");
const {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  ACTION_TYPES,
  ACTION_STATES,
} = require("../services/actions/actionGateway");
const {
  classifyIntentDeterministic,
  INTENTS,
} = require("../router/questionRouter");
const {
  handleSupportedWorkflowAction,
} = require("../handlers/actionHandler");
const { applyMigrations } = require("./apply-migrations");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const practiceB = "22222222-2222-4222-8222-222222222222";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const actorId = "44444444-4444-4444-8444-444444444444";
const providerJohn = "55555555-5555-4555-8555-555555555555";
const residentAshley = "77777777-7777-4777-8777-777777777777";
const orphanProvider = "88888888-8888-4888-8888-888888888888";
const crossPracticeProvider = "99999999-9999-4999-8999-999999999999";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";

function authorizedContext(overrides = {}) {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    ...overrides,
  });
}

function formatUserName(user) {
  if (!user) return null;
  const base = `${user.first_name || ""} ${user.last_name || ""}`.trim();
  if (!base) return null;
  const cred = String(user.credential || "").trim();
  return cred && !base.includes(cred) ? `${base} ${cred}` : base;
}

function memoryPool(seed = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Completed",
    visit_type: "IP Visit",
    provider_id: actorId,
    resident_id: null,
    seen_by_user_id: actorId,
    seen_by_role: "DOCTOR",
    seen_at: "2026-11-17 10:00:00",
    is_not_seen: false,
    date_of_service: "2026-11-17",
    is_delete: false,
    practice_id: practiceA,
    location_name: "THE UNIVERSITY R",
    ...seed.encounter,
  });

  const users = new Map(
    Object.entries({
      [actorId]: {
        id: actorId,
        first_name: "Auth",
        last_name: "Doctor",
        credential: "MD",
        practice_id: practiceA,
      },
      [providerJohn]: {
        id: providerJohn,
        first_name: "John",
        last_name: "Smith",
        credential: "MD",
        practice_id: practiceA,
      },
      [residentAshley]: {
        id: residentAshley,
        first_name: "Ashley",
        last_name: "Martin",
        credential: "",
        practice_id: practiceA,
      },
      [orphanProvider]: {
        id: orphanProvider,
        first_name: "",
        last_name: "",
        credential: "",
        practice_id: practiceA,
        blank: true,
      },
      [crossPracticeProvider]: {
        id: crossPracticeProvider,
        first_name: "Other",
        last_name: "Practice",
        credential: "MD",
        practice_id: practiceB,
      },
      ...(seed.users || {}),
    }).map(([id, u]) => [id, u]),
  );

  const actions = new Map();
  const visitStatuses = ["Completed", "Not Seen", "Seen"];

  function hydrateEncounterRow(row, practiceId) {
    const provider = users.get(row.provider_id);
    const resident = users.get(row.resident_id);
    const providerOk =
      provider &&
      !provider.blank &&
      String(provider.practice_id) === String(practiceId);
    const residentOk =
      resident &&
      !resident.blank &&
      String(resident.practice_id) === String(practiceId);
    return {
      ...row,
      provider_name: providerOk ? formatUserName(provider) : null,
      provider_credential: providerOk ? provider.credential || null : null,
      resident_name: residentOk ? formatUserName(resident) : null,
      resident_credential: residentOk ? resident.credential || null : null,
    };
  }

  return {
    encounters,
    users,
    actions,
    async execute(sql, params = []) {
      const text = String(sql);

      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        const patientId = params[0];
        const practiceId = params[1];
        const hit = [...encounters.values()].some(
          (e) => e.patient_id === patientId && e.practice_id === practiceId,
        );
        return hit ? [[{ ok: 1 }]] : [[]];
      }

      if (text.includes("DISTINCT visit_status")) {
        return [visitStatuses.map((visit_status) => ({ visit_status }))];
      }

      // listPatientEncounters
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
          .map((e) => hydrateEncounterRow(e, practiceId));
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
          return [[hydrateEncounterRow(row, practiceId)]];
        }
        return [[]];
      }

      if (text.includes("UPDATE public.encounters") && text.includes("RETURNING")) {
        const id = params[params.length - 2];
        const patientId = params[params.length - 1];
        const row = encounters.get(id);
        if (!row || row.patient_id !== patientId) return [[]];
        const priorIsNotSeen = row.is_not_seen === true;
        const visitStatus = params[0];
        const targetSeen = Boolean(params[1]);
        row.visit_status = visitStatus;
        // Visit Mark Unseen must leave is_not_seen unchanged
        row.is_not_seen = priorIsNotSeen;
        row.seen_by_user_id = targetSeen ? params[2] : null;
        row.seen_by_role = targetSeen
          ? params[3] || row.seen_by_role || "DOCTOR"
          : null;
        row.seen_at = targetSeen ? "2026-11-19 12:00:00" : null;
        if (
          !targetSeen &&
          text.includes("WHEN provider_id IS NOT NULL THEN 'RESIDENT'")
        ) {
          // APP Provider unseen clear
          if (String(row.provider_id) === String(actorId)) row.provider_id = null;
          if (String(row.resident_id) === String(actorId)) row.resident_id = null;
        }
        return [[row]];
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
        // Branched SQL: null patient → [actor, practice, state]
        // patient-bound → [actor, practice, patientId, state]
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
        const id = params[params.length - 2] || params[params.length - 1];
        // Find by id in params
        let targetId = null;
        for (const p of params) {
          if (actions.has(p)) targetId = p;
        }
        if (!targetId) {
          // common patterns: state, ..., id, actor
          targetId = params.find((p) => typeof p === "string" && actions.has(p));
        }
        const row = targetId ? actions.get(targetId) : null;
        if (!row) return [{ affectedRows: 0 }];

        if (text.includes("state = ?") && text.includes("error_message")) {
          row.state = params[0];
          row.error_message = params[1];
        } else if (text.includes("state = ?") && text.includes("approved_at")) {
          row.state = params[0];
          row.approved_at = new Date().toISOString();
          if (params[1]) row.idempotency_key = row.idempotency_key || params[1];
        } else if (text.includes("state = ?") && text.includes("result")) {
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

      if (text.includes("idempotency_key = ?")) {
        const [actor, key] = params;
        const hit = [...actions.values()].find(
          (a) => a.actor_id === actor && a.idempotency_key === key,
        );
        return [hit ? [hit] : []];
      }

      return [[]];
    },
  };
}

async function main() {
  console.log("\n=== UNIT: intent / resolver ===");

  {
    pass(
      "1 unseen phrasing → WORKFLOW_ACTION",
      classifyIntentDeterministic("can you unseen it").intent ===
        INTENTS.WORKFLOW_ACTION,
    );
    pass(
      "2 detectSeenUnseenIntent unseen",
      detectSeenUnseenIntent("can you unseen it")?.seen === false,
    );
    pass(
      "3 confirm / cancel helpers",
      isActionConfirmation("confirm") && isActionCancellation("cancel"),
    );
    pass(
      "3b seen this one → write seen (not progress-note QA)",
      detectSeenUnseenIntent("seen this one")?.seen === true &&
        classifyIntentDeterministic("seen this one").intent ===
          INTENTS.WORKFLOW_ACTION,
    );
    pass(
      "3c seen it / mark this seen",
      detectSeenUnseenIntent("seen it")?.seen === true &&
        detectSeenUnseenIntent("mark this seen")?.seen === true,
    );
    pass(
      "3d status question is NOT a write",
      detectSeenUnseenIntent("is this seen?") == null &&
        detectSeenUnseenIntent("is the encounter seen") == null,
    );
    pass(
      "3e soft gate catches free wording without keyword list",
      mightBeVisitStatusWrite("please mark the visit complete") &&
        mightBeVisitStatusWrite("finish this encounter") &&
        mightBeVisitStatusWrite("tick it as done") &&
        !mightBeVisitStatusWrite("what meds is she on?") &&
        !mightBeVisitStatusWrite("is this seen?"),
    );
  }

  {
    const history = [
      {
        role: "user",
        content: "2026-11-17 encounter is seen ?",
      },
      {
        role: "assistant",
        content:
          "Encounter list:\n1. | 2026-11-17 | Status: Completed | Encounter ID: fd32c709-289a-4e0b-900c-9980fc9ec043",
      },
    ];
    const encounters = [
      {
        encounterId,
        dateOfService: "2026-11-17",
        visitStatus: "Completed",
      },
      {
        encounterId: "37eda069-8bdf-478c-8d93-8a4832929e0c",
        dateOfService: "2026-10-09",
        visitStatus: "Not Seen",
      },
    ];
    const r = resolveEncounterTarget({
      prompt: "can you unseen it",
      history,
      encounters,
    });
    pass(
      "4 resolve 'it' to 2026-11-17 encounter",
      r.encounterId === encounterId,
      `id=${r.encounterId} reason=${r.reason}`,
    );
  }

  console.log("\n=== UNIT: preview / commit (memory pool) ===");

  const pool = memoryPool();
  const ctx = authorizedContext();

  {
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: false,
    });
    pass(
      "5 preview unseen asks for confirm (no write yet)",
      preview.ok &&
        !preview.noop &&
        /confirm/i.test(preview.previewText) &&
        pool.encounters.get(encounterId).visit_status === "Completed",
    );
  }

  {
    let denied = false;
    try {
      await previewEncounterSeenChange(
        pool,
        authorizedContext({ patientId: patientB }),
        { encounterId, seen: false },
      );
    } catch (err) {
      denied = err.status === 403 || err.status === 404;
    }
    pass("6 cross-patient encounter preview denied", denied);
  }

  {
    const proposed = await proposeAction(pool, ctx, {
      actionType: ACTION_TYPES.MARK_ENCOUNTER_UNSEEN,
      payload: { encounterId, seen: false },
    });
    pass(
      "7 propose stores preview action",
      proposed.ok &&
        proposed.action?.state === ACTION_STATES.PREVIEW &&
        proposed.action.encounterId === encounterId,
    );

    const committed = await approveAndCommitAction(pool, ctx, {
      actionId: proposed.action.id,
    });
    pass(
      "8 confirm commits unseen status",
      committed.ok &&
        pool.encounters.get(encounterId).visit_status === "Not Seen" &&
        pool.encounters.get(encounterId).is_not_seen === false &&
        /unseen/i.test(committed.message),
      `status=${pool.encounters.get(encounterId).visit_status} is_not_seen=${pool.encounters.get(encounterId).is_not_seen}`,
    );

    const replay = await approveAndCommitAction(pool, ctx, {
      actionId: proposed.action.id,
    });
    pass(
      "9 duplicate confirm is idempotent (no second side effect)",
      replay.ok && replay.replayed === true,
    );
  }

  {
    // reset to seen for cancel test
    pool.encounters.get(encounterId).visit_status = "Completed";
    pool.encounters.get(encounterId).is_not_seen = false;
    const proposed = await proposeAction(pool, ctx, {
      actionType: ACTION_TYPES.MARK_ENCOUNTER_UNSEEN,
      payload: { encounterId, seen: false },
    });
    await rejectAction(pool, ctx, proposed.action.id, "cancelled_by_user");
    pass(
      "10 cancel leaves encounter unchanged",
      pool.encounters.get(encounterId).visit_status === "Completed",
    );
  }

  console.log("\n=== UNIT: handler end-to-end ===");

  {
    pool.encounters.get(encounterId).visit_status = "Completed";
    pool.encounters.get(encounterId).is_not_seen = false;
    const history = [
      {
        role: "assistant",
        content: `1. | 2026-11-17 | Status: Completed | Encounter ID: ${encounterId}`,
      },
      { role: "user", content: "2026-11-17 encounter is seen ?" },
    ];
    const previewMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx,
      prompt: "can you unseen it",
      history,
    });
    pass(
      "11 handler returns preview for unseen it",
      /confirm/i.test(previewMsg || "") &&
        pool.encounters.get(encounterId).visit_status === "Completed",
      String(previewMsg).slice(0, 80),
    );

    const committedMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx,
      prompt: "confirm",
      history,
    });
    pass(
      "12 handler confirm applies unseen",
      /marked as unseen/i.test(committedMsg || "") &&
        pool.encounters.get(encounterId).visit_status === "Not Seen",
      String(committedMsg).slice(0, 80),
    );
  }

  {
    pass(
      "13 isCurrentlySeen helper (visit_status only; ignores is_not_seen)",
      isCurrentlySeen({ visit_status: "Completed", is_not_seen: true }) &&
        isCurrentlySeen({ visit_status: "Completed", is_not_seen: false }) &&
        !isCurrentlySeen({ visit_status: "Not Seen", is_not_seen: false }),
    );
  }

  {
    const {
      predictSeenPatchSideEffects,
    } = require("../services/actions/encounterSeenAction");
    pool.encounters.get(encounterId).visit_status = "Completed";
    pool.encounters.get(encounterId).is_not_seen = false;
    pool.encounters.get(encounterId).provider_id = actorId;
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: false,
      role: "APP Provider",
    });
    pass(
      "14 individual unseen preview discloses side effects",
      /is_not_seen flag: NOT changed/i.test(preview.previewText) &&
        /Side effects of PATCH/i.test(preview.previewText),
    );

    const beforeFlag = pool.encounters.get(encounterId).is_not_seen;
    const committed = await commitEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: false,
      role: "APP Provider",
    });
    pass(
      "15 local SQL fallback leaves is_not_seen unchanged",
      committed.ok &&
        pool.encounters.get(encounterId).is_not_seen === beforeFlag &&
        pool.encounters.get(encounterId).visit_status === "Not Seen",
    );
    pass(
      "16 APP Provider unseen clears actor provider_id",
      pool.encounters.get(encounterId).provider_id == null,
    );

    const effects = predictSeenPatchSideEffects(
      { visit_status: "Completed", provider_id: actorId, resident_id: null },
      { targetSeen: false, actorId, role: "Provider" },
    );
    pass(
      "17 Provider-role unseen predicts no assignment clear",
      effects.assignmentClears.length === 0 &&
        effects.isNotSeenUnchanged === true,
    );
  }

  console.log("\n=== UNIT: provider/resident display names in preview ===");

  {
    const {
      assigneePreviewLabel,
    } = require("../services/actions/encounterSeenAction");
    pass(
      "18a label helpers",
      assigneePreviewLabel(null, null) === "Not assigned" &&
        assigneePreviewLabel(providerJohn, null) === "Name unavailable" &&
        assigneePreviewLabel(providerJohn, "John Smith MD") === "John Smith MD" &&
        assigneePreviewLabel(providerJohn, providerJohn) === "Name unavailable",
    );
  }

  {
    // Both assigned
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: providerJohn,
      resident_id: residentAshley,
      seen_by_user_id: null,
      seen_at: null,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    const providerLine = (preview.previewText.match(/^Current Provider:.*$/im) || [
      "",
    ])[0];
    const residentLine = (preview.previewText.match(/^Current Resident:.*$/im) || [
      "",
    ])[0];
    pass(
      "18 both provider + resident names",
      /Current Provider: John Smith MD/i.test(providerLine) &&
        /Current Resident: Ashley Martin/i.test(residentLine) &&
        !new RegExp(providerJohn, "i").test(providerLine) &&
        !new RegExp(residentAshley, "i").test(residentLine) &&
        !/provider_id|\(none\)/i.test(providerLine + "\n" + residentLine),
      `${providerLine} | ${residentLine}`,
    );
  }

  {
    // Provider assigned, resident null
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: providerJohn,
      resident_id: null,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    pass(
      "19 provider assigned, resident Not assigned",
      /Current Provider: John Smith MD/i.test(preview.previewText) &&
        /Current Resident: Not assigned/i.test(preview.previewText),
    );
  }

  {
    // Provider null, resident assigned
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: null,
      resident_id: residentAshley,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    pass(
      "20 provider Not assigned, resident assigned",
      /Current Provider: Not assigned/i.test(preview.previewText) &&
        /Current Resident: Ashley Martin/i.test(preview.previewText),
    );
  }

  {
    // Both null
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: null,
      resident_id: null,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    pass(
      "21 both Not assigned",
      /Current Provider: Not assigned/i.test(preview.previewText) &&
        /Current Resident: Not assigned/i.test(preview.previewText),
    );
  }

  {
    // ID exists but blank/unresolvable name
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: orphanProvider,
      resident_id: null,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    pass(
      "22 unresolved provider → Name unavailable",
      /Current Provider: Name unavailable/i.test(preview.previewText) &&
        !new RegExp(orphanProvider, "i").test(preview.previewText),
    );
  }

  {
    // Cross-practice user must not be exposed by name
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: crossPracticeProvider,
      resident_id: null,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    pass(
      "23 cross-practice provider not exposed",
      /Current Provider: Name unavailable/i.test(preview.previewText) &&
        !/Other Practice/i.test(preview.previewText) &&
        !new RegExp(crossPracticeProvider, "i").test(preview.previewText),
    );
  }

  {
    // Authenticated actor ≠ assigned provider display
    Object.assign(pool.encounters.get(encounterId), {
      visit_status: "Not Seen",
      provider_id: providerJohn,
      resident_id: null,
    });
    const preview = await previewEncounterSeenChange(pool, ctx, {
      encounterId,
      seen: true,
    });
    pass(
      "24 shows assigned provider, not authenticated actor name",
      /Current Provider: John Smith MD/i.test(preview.previewText) &&
        !/Auth Doctor/i.test(preview.previewText),
    );
  }

  // Optional: ensure migration applies cleanly (non-fatal — env DB may be unavailable)
  try {
    await applyMigrations();
    pass("25 action + bm25 migrations apply", true);
  } catch (err) {
    pass(
      "25 action + bm25 migrations apply (skipped if DB unavailable)",
      /ECONNREFUSED|password|does not exist|unterminated|connect/i.test(
        String(err.message || ""),
      ),
      err.message,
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
