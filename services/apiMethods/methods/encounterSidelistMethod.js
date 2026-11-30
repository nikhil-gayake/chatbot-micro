// =====================================================
// Backend API methods: Sidelist add/remove + status read
// =====================================================
// Write: PATCH /patients/encounters/:encounterId/sidelist
// Read:  authorized local SELECT (is_sidelist / sidelist_reason)

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  resolveEncounterTargetForWrite,
} = require("../../actions/clinicalNoteDraftAction");
const {
  DEFAULT_SIDELIST_REASON,
  UPDATE_METHOD_NAME,
  STATUS_METHOD_NAME,
  detectSidelistWriteIntent,
  detectSidelistStatusIntent,
  extractSidelistReason,
  normalizeSidelistReason,
  previewEncounterSidelistChange,
  commitEncounterSidelistChange,
  getEncounterSidelistStatus,
} = require("../../actions/encounterSidelistAction");

async function resolveEncounterId({
  payload,
  clinicalContext,
  history,
  pool,
  hint,
}) {
  const next = { ...payload };
  if (!next.encounterId && pool) {
    let encounters = [];
    try {
      encounters = await listPatientEncounters(pool, clinicalContext, {
        limit: 25,
      });
    } catch {
      encounters = [];
    }
    const resolved = resolveEncounterTargetForWrite({
      prompt: hint,
      history,
      clinicalContext,
      encounters,
    });
    if (resolved.encounterId) {
      next.encounterId = resolved.encounterId;
    }
  }
  return next;
}

function ensureUpdateEncounterSidelistMethod() {
  if (require("../methodRegistry").getMethod(UPDATE_METHOD_NAME)) {
    return UPDATE_METHOD_NAME;
  }

  registerMethod({
    name: UPDATE_METHOD_NAME,
    title: "Add / remove encounter Sidelist",
    description:
      "Add an encounter to the Rounding List Sidelist or remove it. " +
      "Examples: add this encounter to my Sidelist; move this patient to the Sidelist; " +
      "sidelist this encounter; remove this encounter from the Sidelist; " +
      "take this patient off my Sidelist; add because follow-up is required. " +
      "NOT for asking status (is this sidelisted?) — use get_encounter_sidelist_status. " +
      "Backend: PATCH /patients/encounters/:encounterId/sidelist " +
      "{ is_sidelist: boolean, sidelist_reason: string|null }.",
    backend: {
      method: "PATCH",
      path: "/patients/encounters/:encounterId/sidelist",
      body: {
        is_sidelist: "boolean",
        sidelist_reason: "string?",
      },
    },
    riskLevel: "R1",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectSidelistWriteIntent(prompt);
      if (!hit) return null;
      const payload = { is_sidelist: Boolean(hit.is_sidelist) };
      if (hit.is_sidelist && hit.sidelist_reason) {
        payload.sidelist_reason = hit.sidelist_reason;
      }
      return { matched: true, payload, confidence: 0.95 };
    },

    payloadSchema: {
      required: ["encounterId", "is_sidelist"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should I update on the Sidelist? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
        is_sidelist: {
          type: "boolean",
          ask: 'Should I add it to the Sidelist (true) or remove it (false)? Reply e.g. "add to sidelist" or "remove from sidelist".',
        },
        sidelist_reason: {
          type: "string",
          ask: 'Optional reason for adding to the Sidelist (default "Sidelisted").',
        },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      let next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (next.is_sidelist === undefined || next.is_sidelist === null || next.is_sidelist === "") {
        if (hint) {
          const hit = detectSidelistWriteIntent(hint);
          if (hit && typeof hit.is_sidelist === "boolean") {
            next.is_sidelist = hit.is_sidelist;
            if (hit.sidelist_reason && !next.sidelist_reason) {
              next.sidelist_reason = hit.sidelist_reason;
            }
          }
        }
      }

      if (next.is_sidelist === true || next.is_sidelist === "true") {
        next.is_sidelist = true;
        if (!next.sidelist_reason && hint) {
          const fromPrompt = extractSidelistReason(hint);
          if (fromPrompt) next.sidelist_reason = fromPrompt;
        }
        next.sidelist_reason = normalizeSidelistReason(
          true,
          next.sidelist_reason,
        );
      } else if (next.is_sidelist === false || next.is_sidelist === "false") {
        next.is_sidelist = false;
        next.sidelist_reason = null;
      }

      next = await resolveEncounterId({
        payload: next,
        clinicalContext,
        history,
        pool,
        hint,
      });

      delete next.hintPrompt;
      return next;
    },

    async preview({ args, clinicalContext, pool }) {
      return previewEncounterSidelistChange(pool, clinicalContext, {
        encounterId: args.encounterId,
        is_sidelist: args.is_sidelist,
        sidelist_reason: args.sidelist_reason,
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool }) {
      const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
      await loadAuthorizedEncounter(pool, clinicalContext, args.encounterId);
      args.is_sidelist = Boolean(args.is_sidelist);
      if (args.is_sidelist) {
        args.sidelist_reason = normalizeSidelistReason(
          true,
          args.sidelist_reason,
        );
      } else {
        args.sidelist_reason = null;
      }
    },

    async afterBackendExecute({ args, clinicalContext, pool, api }) {
      const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
      const after = await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId,
      );
      const target = Boolean(args.is_sidelist);
      const detailed = target
        ? `Encounter ${after.date_of_service || after.id} added to the Sidelist` +
          (after.sidelist_reason ? ` (reason: ${after.sidelist_reason})` : "") +
          "."
        : `Encounter ${after.date_of_service || after.id} removed from the Sidelist.`;
      const backendMsg = String(api?.message || "").trim();
      const message =
        !backendMsg || /sidelist updated successfully/i.test(backendMsg)
          ? detailed
          : backendMsg;
      return {
        ok: true,
        via: "backend_api",
        encounterId: String(after.id),
        dateOfService: after.date_of_service,
        is_sidelist: Boolean(after.is_sidelist),
        sidelist_reason: after.sidelist_reason || null,
        backend: api?.data || null,
        message,
      };
    },

    async execute({ args, clinicalContext, pool, authToken = null }) {
      return commitEncounterSidelistChange(pool, clinicalContext, {
        encounterId: args.encounterId,
        is_sidelist: args.is_sidelist,
        sidelist_reason: args.sidelist_reason,
        authToken,
      });
    },
  });

  return UPDATE_METHOD_NAME;
}

function ensureGetEncounterSidelistStatusMethod() {
  if (require("../methodRegistry").getMethod(STATUS_METHOD_NAME)) {
    return STATUS_METHOD_NAME;
  }

  registerMethod({
    name: STATUS_METHOD_NAME,
    title: "Check encounter Sidelist status",
    description:
      "Read whether THIS encounter is currently on the Rounding List Sidelist. " +
      "Examples: is this encounter in my Sidelist?; check whether this patient is sidelisted; " +
      "show me the Sidelist status. Read-only — does NOT add or remove.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectSidelistStatusIntent(prompt);
      if (!hit) return null;
      return { matched: true, payload: {}, confidence: 0.94 };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter's Sidelist status should I check? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
        },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const hint = String(payload.hintPrompt || "").trim();
      const next = await resolveEncounterId({
        payload,
        clinicalContext,
        history,
        pool,
        hint,
      });
      delete next.hintPrompt;
      return next;
    },

    async execute({ args, clinicalContext, pool }) {
      return getEncounterSidelistStatus(pool, clinicalContext, args.encounterId);
    },
  });

  return STATUS_METHOD_NAME;
}

function ensureEncounterSidelistMethods() {
  ensureUpdateEncounterSidelistMethod();
  ensureGetEncounterSidelistStatusMethod();
  return [UPDATE_METHOD_NAME, STATUS_METHOD_NAME];
}

module.exports = {
  UPDATE_METHOD_NAME,
  STATUS_METHOD_NAME,
  DEFAULT_SIDELIST_REASON,
  ensureUpdateEncounterSidelistMethod,
  ensureGetEncounterSidelistStatusMethod,
  ensureEncounterSidelistMethods,
};
