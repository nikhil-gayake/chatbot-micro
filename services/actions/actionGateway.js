// =====================================================
// CONTROLLED ACTION GATEWAY
// =====================================================
// propose → (chat confirm) → approve → commit (once).
// Gemini never writes clinical tables directly.

const { randomUUID } = require("crypto");
const {
  ACTION_TYPES,
  ACTION_STATES,
  ACTION_PREVIEW_TTL_MS,
} = require("./actionTypes");
const {
  previewEncounterSeenChange,
  commitEncounterSeenChange,
} = require("./encounterSeenAction");
const {
  previewBulkMarkSeen,
  commitBulkMarkSeen,
} = require("./bulkMarkSeenAction");
const {
  previewBulkSidelist,
  commitBulkSidelist,
} = require("./bulkSidelistAction");
const {
  previewBulkAssignProvider,
  commitBulkAssignProvider,
} = require("./bulkAssignProviderAction");
const {
  previewMethod,
  executeMethod,
  getMethod,
} = require("../apiMethods/methodRegistry");
const { AuthorizationError } = require("../authorizationService");
const {
  hasAuthorizedPracticeScope,
} = require("../clinicalContextService");
const { logInfo, logError } = require("../../utils/safeLog");

let nullableActionPatientReady = null;

/**
 * Phase 2.1+: practice bulk actions store null patient_id.
 * Safe to call repeatedly (mirrors ensureUniversalSessionColumns).
 */
async function ensureNullableActionPatientId(pool) {
  if (nullableActionPatientReady) return nullableActionPatientReady;

  nullableActionPatientReady = (async () => {
    await pool.execute(`
      ALTER TABLE public.chatbot_action_requests
      ALTER COLUMN patient_id DROP NOT NULL
    `);
  })().catch((err) => {
    nullableActionPatientReady = null;
    throw err;
  });

  return nullableActionPatientReady;
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    actorId: String(row.actor_id),
    practiceId: String(row.practice_id),
    patientId: row.patient_id == null || row.patient_id === "" ? null : String(row.patient_id),
    encounterId: row.encounter_id == null ? null : String(row.encounter_id),
    actionType: row.action_type,
    state: row.state,
    payload: row.payload || {},
    previewText: row.preview_text,
    result: row.result || null,
    errorMessage: row.error_message || null,
    idempotencyKey: row.idempotency_key || null,
    expectedVersion: Number(row.expected_version) || 1,
    contextEpoch: row.context_epoch == null ? null : Number(row.context_epoch),
    expiresAt: row.expires_at,
    approvedAt: row.approved_at,
    committedAt: row.committed_at,
    createdAt: row.created_at,
  };
}

async function getActionById(pool, actionId, actorId) {
  const [rows] = await pool.execute(
    `
      SELECT *
      FROM chatbot_action_requests
      WHERE id = ?
        AND actor_id = ?
      LIMIT 1
    `,
    [actionId, actorId],
  );
  return mapRow(rows?.[0]);
}

async function getLatestPreviewForActor(pool, clinicalContext) {
  const patientId = clinicalContext.patientId || null;
  // Branch on null patient — avoid `? IS NULL` which PG cannot type as uuid.
  const [rows] = patientId
    ? await pool.execute(
        `
          SELECT *
          FROM chatbot_action_requests
          WHERE actor_id = ?
            AND practice_id = ?
            AND patient_id = ?
            AND state = ?
            AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 1
        `,
        [
          clinicalContext.actorId,
          clinicalContext.practiceId,
          patientId,
          ACTION_STATES.PREVIEW,
        ],
      )
    : await pool.execute(
        `
          SELECT *
          FROM chatbot_action_requests
          WHERE actor_id = ?
            AND practice_id = ?
            AND patient_id IS NULL
            AND state = ?
            AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 1
        `,
        [
          clinicalContext.actorId,
          clinicalContext.practiceId,
          ACTION_STATES.PREVIEW,
        ],
      );
  return mapRow(rows?.[0]);
}

/**
 * Create a preview action request (no clinical write).
 */
async function proposeAction(pool, clinicalContext, {
  actionType,
  payload = {},
  contextEpoch = null,
  idempotencyKey = null,
  previewOverride = null,
  authToken = null,
} = {}) {
  if (!clinicalContext?.actorId || !clinicalContext.practiceId) {
    throw new AuthorizationError(403, "Access denied");
  }

  const isPracticeBulk =
    actionType === ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN ||
    actionType === ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST ||
    actionType === ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER;

  if (!isPracticeBulk && !clinicalContext.patientId) {
    throw new AuthorizationError(403, "Access denied");
  }
  if (isPracticeBulk && !hasAuthorizedPracticeScope(clinicalContext)) {
    throw new AuthorizationError(403, "Practice authorization is required");
  }

  let preview;
  if (previewOverride && typeof previewOverride === "object") {
    preview = previewOverride;
  } else if (actionType === ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN) {
    preview = await previewBulkMarkSeen(pool, clinicalContext, {
      encounterIds: payload.encounterIds || [],
      collectionId: payload.collectionId || null,
      collectionFingerprint: payload.collectionFingerprint || null,
      authToken,
      seen: payload.seen !== false,
    });
  } else if (actionType === ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST) {
    preview = await previewBulkSidelist(pool, clinicalContext, {
      encounterIds: payload.encounterIds || [],
      is_sidelist: payload.is_sidelist,
      sidelist_reason: payload.sidelist_reason,
      collectionId: payload.collectionId || null,
      collectionFingerprint: payload.collectionFingerprint || null,
      authToken,
    });
  } else if (actionType === ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER) {
    preview = await previewBulkAssignProvider(pool, clinicalContext, {
      encounterIds: payload.encounterIds || [],
      physicianName: payload.physicianName || null,
      userId: payload.userId || null,
      collectionId: payload.collectionId || null,
      collectionFingerprint: payload.collectionFingerprint || null,
      authToken,
    });
  } else if (
    actionType === ACTION_TYPES.MARK_ENCOUNTER_SEEN ||
    actionType === ACTION_TYPES.MARK_ENCOUNTER_UNSEEN
  ) {
    preview = await previewEncounterSeenChange(pool, clinicalContext, {
      encounterId: payload.encounterId,
      seen: actionType === ACTION_TYPES.MARK_ENCOUNTER_SEEN,
    });
  } else if (actionType === ACTION_TYPES.API_METHOD) {
    const methodName = payload.methodName;
    if (!methodName || !getMethod(methodName)) {
      throw new AuthorizationError(400, "Unknown API method for action");
    }
    const { methodName: _n, hintPrompt: _h, ...args } = payload;
    const previewed = await previewMethod(methodName, {
      clinicalContext,
      payload: args,
      pool,
    });
    if (!previewed.ok) {
      throw new AuthorizationError(
        400,
        previewed.message || previewed.error || "Unable to preview API method",
      );
    }
    preview = previewed.preview || {
      previewText: previewed.previewText,
      encounterId: args.encounterId || null,
      payload: { methodName, ...args },
      noop: false,
    };
    // Ensure commit payload keeps methodName
    preview.payload = {
      methodName,
      ...(preview.payload || args),
    };
    if (!preview.encounterId && args.encounterId) {
      preview.encounterId = args.encounterId;
    }
  } else {
    throw new AuthorizationError(400, "Unsupported action type");
  }

  if (preview.noop) {
    return {
      ok: true,
      noop: true,
      previewText: preview.previewText,
      action: null,
    };
  }

  if (idempotencyKey) {
    const [existing] = await pool.execute(
      `
        SELECT *
        FROM chatbot_action_requests
        WHERE actor_id = ?
          AND idempotency_key = ?
        LIMIT 1
      `,
      [clinicalContext.actorId, idempotencyKey],
    );
    if (existing?.[0]) {
      const action = mapRow(existing[0]);
      return {
        ok: true,
        noop: false,
        previewText: action.previewText,
        action,
        replayed: true,
      };
    }
  }

  const id = randomUUID();
  const expiresAt = new Date(Date.now() + ACTION_PREVIEW_TTL_MS).toISOString();

  // Practice bulk previews insert null patient_id — ensure column allows it
  if (isPracticeBulk || !clinicalContext.patientId) {
    await ensureNullableActionPatientId(pool);
  }

  await pool.execute(
    `
      INSERT INTO chatbot_action_requests (
        id, actor_id, practice_id, patient_id, encounter_id,
        action_type, state, payload, preview_text, idempotency_key,
        expected_version, context_epoch, expires_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?::jsonb, ?, ?,
        1, ?, ?
      )
    `,
    [
      id,
      clinicalContext.actorId,
      clinicalContext.practiceId,
      clinicalContext.patientId || null,
      preview.encounterId || null,
      actionType,
      ACTION_STATES.PREVIEW,
      JSON.stringify(preview.payload || payload),
      preview.previewText,
      idempotencyKey,
      contextEpoch,
      expiresAt,
    ],
  );

  const action = await getActionById(pool, id, clinicalContext.actorId);
  logInfo("action.propose", {
    actionType,
    actionId: id,
    encounterId: preview.encounterId,
  });

  return {
    ok: true,
    noop: false,
    previewText: preview.previewText,
    action,
  };
}

async function rejectAction(pool, clinicalContext, actionId, reason = "cancelled") {
  const action = await getActionById(pool, actionId, clinicalContext.actorId);
  if (!action) throw new AuthorizationError(404, "Action not found");
  if (action.state !== ACTION_STATES.PREVIEW && action.state !== ACTION_STATES.APPROVED) {
    return action;
  }

  await pool.execute(
    `
      UPDATE chatbot_action_requests
      SET state = ?, error_message = ?, updated_at = NOW()
      WHERE id = ?
        AND actor_id = ?
    `,
    [ACTION_STATES.REJECTED, reason, actionId, clinicalContext.actorId],
  );
  return getActionById(pool, actionId, clinicalContext.actorId);
}

/**
 * Approve + commit in one step when clinician confirms in chat.
 * Still re-authorizes and enforces single commit via state transition.
 */
async function approveAndCommitAction(pool, clinicalContext, {
  actionId,
  idempotencyKey = null,
  authToken = null,
} = {}) {
  const action = await getActionById(pool, actionId, clinicalContext.actorId);
  if (!action) throw new AuthorizationError(404, "Action not found");

  if (action.state === ACTION_STATES.COMMITTED) {
    return {
      ok: true,
      replayed: true,
      action,
      outcome: action.result,
      message: action.result?.message || "Action was already committed.",
    };
  }

  if (action.state !== ACTION_STATES.PREVIEW && action.state !== ACTION_STATES.APPROVED) {
    throw new AuthorizationError(409, "Action is not awaiting confirmation");
  }

  if (action.expiresAt && new Date(action.expiresAt).getTime() < Date.now()) {
    await pool.execute(
      `
        UPDATE chatbot_action_requests
        SET state = ?, updated_at = NOW()
        WHERE id = ? AND actor_id = ?
      `,
      [ACTION_STATES.EXPIRED, actionId, clinicalContext.actorId],
    );
    throw new AuthorizationError(409, "Action preview expired. Please request the change again.");
  }

  // Scope must still match (practice bulk uses null patient_id)
  const actionPatient =
    action.patientId == null || action.patientId === ""
      ? null
      : String(action.patientId);
  const ctxPatient =
    clinicalContext.patientId == null || clinicalContext.patientId === ""
      ? null
      : String(clinicalContext.patientId);
  if (
    action.practiceId !== String(clinicalContext.practiceId) ||
    actionPatient !== ctxPatient
  ) {
    throw new AuthorizationError(403, "Access denied");
  }

  await pool.execute(
    `
      UPDATE chatbot_action_requests
      SET state = ?, approved_at = NOW(), updated_at = NOW(),
          idempotency_key = COALESCE(idempotency_key, ?)
      WHERE id = ?
        AND actor_id = ?
        AND state IN (?, ?)
    `,
    [
      ACTION_STATES.APPROVED,
      idempotencyKey,
      actionId,
      clinicalContext.actorId,
      ACTION_STATES.PREVIEW,
      ACTION_STATES.APPROVED,
    ],
  );

  let outcome;
  try {
    if (action.actionType === ACTION_TYPES.BULK_MARK_ENCOUNTER_SEEN) {
      // Confirm must reuse the exact approved snapshot — never re-resolve from chat text
      outcome = await commitBulkMarkSeen(pool, clinicalContext, {
        encounterIds: action.payload.encounterIds || [],
        expectedFingerprint:
          action.payload.snapshotFingerprint ||
          action.payload.collectionFingerprint ||
          null,
        authToken,
        seen: action.payload.seen !== false,
      });
    } else if (action.actionType === ACTION_TYPES.BULK_UPDATE_ENCOUNTER_SIDELIST) {
      outcome = await commitBulkSidelist(pool, clinicalContext, {
        encounterIds: action.payload.encounterIds || [],
        is_sidelist: action.payload.is_sidelist,
        sidelist_reason: action.payload.sidelist_reason,
        expectedFingerprint:
          action.payload.snapshotFingerprint ||
          action.payload.collectionFingerprint ||
          null,
        authToken,
      });
    } else if (action.actionType === ACTION_TYPES.BULK_ASSIGN_ENCOUNTER_PROVIDER) {
      outcome = await commitBulkAssignProvider(pool, clinicalContext, {
        encounterIds: action.payload.encounterIds || [],
        userId: action.payload.userId || null,
        expectedFingerprint:
          action.payload.snapshotFingerprint ||
          action.payload.collectionFingerprint ||
          null,
        authToken,
      });
    } else if (
      action.actionType === ACTION_TYPES.MARK_ENCOUNTER_SEEN ||
      action.actionType === ACTION_TYPES.MARK_ENCOUNTER_UNSEEN
    ) {
      outcome = await commitEncounterSeenChange(pool, clinicalContext, {
        encounterId: action.payload.encounterId || action.encounterId,
        seen: action.actionType === ACTION_TYPES.MARK_ENCOUNTER_SEEN,
        authToken,
        role: action.payload.role,
      });
    } else if (action.actionType === ACTION_TYPES.API_METHOD) {
      const methodName = action.payload.methodName;
      const { methodName: _n, hintPrompt: _h, ...args } = action.payload || {};
      if (!args.encounterId && action.encounterId) {
        args.encounterId = action.encounterId;
      }
      const executed = await executeMethod(methodName, {
        clinicalContext,
        payload: args,
        pool,
        authToken,
      });
      outcome = executed.result || executed;
    } else {
      throw new AuthorizationError(400, "Unsupported action type");
    }

    await pool.execute(
      `
        UPDATE chatbot_action_requests
        SET state = ?, result = ?::jsonb, committed_at = NOW(), updated_at = NOW()
        WHERE id = ?
          AND actor_id = ?
          AND state = ?
      `,
      [
        ACTION_STATES.COMMITTED,
        JSON.stringify(outcome),
        actionId,
        clinicalContext.actorId,
        ACTION_STATES.APPROVED,
      ],
    );

    logInfo("action.commit", {
      actionType: action.actionType,
      actionId,
      ok: true,
    });

    const committed = await getActionById(pool, actionId, clinicalContext.actorId);
    return {
      ok: true,
      replayed: false,
      action: committed,
      outcome,
      message: outcome.message,
    };
  } catch (err) {
    logError("action.commit", err, { actionId });
    await pool.execute(
      `
        UPDATE chatbot_action_requests
        SET state = ?, error_message = ?, updated_at = NOW()
        WHERE id = ?
          AND actor_id = ?
      `,
      [
        ACTION_STATES.FAILED,
        err.message || "Commit failed",
        actionId,
        clinicalContext.actorId,
      ],
    );
    throw err;
  }
}

module.exports = {
  proposeAction,
  approveAndCommitAction,
  rejectAction,
  getActionById,
  getLatestPreviewForActor,
  ensureNullableActionPatientId,
  ACTION_TYPES,
  ACTION_STATES,
};
