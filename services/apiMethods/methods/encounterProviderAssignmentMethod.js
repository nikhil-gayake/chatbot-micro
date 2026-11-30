// =====================================================
// Physician assignment methods (read + write)
// =====================================================
// Write: PATCH /patients/encounters/:encounterId/assign-provider
// List:  POST /provider/get-providersbyspeciality
// Read:  authorized encounter provider join

const { registerMethod } = require("../methodRegistry");
const { listPatientEncounters } = require("../../encounterService");
const {
  resolveEncounterTargetForWrite,
} = require("../../actions/clinicalNoteDraftAction");
const {
  ASSIGN_METHOD_NAME,
  GET_ASSIGNED_METHOD_NAME,
  LIST_PROVIDERS_METHOD_NAME,
  detectAssignProviderIntent,
  detectAssignedProviderStatusIntent,
  detectListProvidersIntent,
  extractPhysicianNameHint,
  isAssignToSelfPhrase,
  isSelfAssigneeToken,
  getEncounterAssignedProvider,
  listProvidersForAssignment,
  previewEncounterProviderAssignment,
  commitEncounterProviderAssignment,
} = require("../../actions/encounterProviderAssignmentAction");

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

function ensureGetEncounterAssignedProviderMethod() {
  if (require("../methodRegistry").getMethod(GET_ASSIGNED_METHOD_NAME)) {
    return GET_ASSIGNED_METHOD_NAME;
  }

  registerMethod({
    name: GET_ASSIGNED_METHOD_NAME,
    title: "Who is assigned to this encounter",
    description:
      "Show which physician/provider is currently assigned to THIS encounter. " +
      "Examples: who is currently assigned to this encounter?; which physician is assigned? " +
      "Read-only — does NOT assign or reassign.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectAssignedProviderStatusIntent(prompt);
      if (!hit) return null;
      return { matched: true, payload: {}, confidence: 0.94 };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should I check? Send the Encounter ID (UUID) or a unique visit date (YYYY-MM-DD).",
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
      return getEncounterAssignedProvider(
        pool,
        clinicalContext,
        args.encounterId,
      );
    },
  });

  return GET_ASSIGNED_METHOD_NAME;
}

function ensureListPracticeProvidersMethod() {
  if (require("../methodRegistry").getMethod(LIST_PROVIDERS_METHOD_NAME)) {
    return LIST_PROVIDERS_METHOD_NAME;
  }

  registerMethod({
    name: LIST_PROVIDERS_METHOD_NAME,
    title: "List available physicians for assignment",
    description:
      "List eligible physicians/providers that can be assigned to THIS encounter's location. " +
      "Examples: show available physicians; which doctors can I assign; list physicians at this location. " +
      "Read-only — does NOT assign. Backend: POST /provider/get-providersbyspeciality.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectListProvidersIntent(prompt);
      if (!hit) return null;
      return { matched: true, payload: {}, confidence: 0.93 };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter's location should I use for the physician list? Send the Encounter ID (UUID) or a unique visit date.",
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

    async execute({ args, clinicalContext, pool, authToken = null }) {
      return listProvidersForAssignment(pool, clinicalContext, {
        encounterId: args.encounterId,
        authToken,
      });
    },
  });

  return LIST_PROVIDERS_METHOD_NAME;
}

function ensureAssignEncounterProviderMethod() {
  if (require("../methodRegistry").getMethod(ASSIGN_METHOD_NAME)) {
    return ASSIGN_METHOD_NAME;
  }

  registerMethod({
    name: ASSIGN_METHOD_NAME,
    title: "Assign / reassign encounter physician",
    description:
      "Assign or reassign the physician/provider on THIS encounter. " +
      "Examples: assign Dr. Smith to this encounter; assign this patient to me; " +
      "change the assigned physician to Dr. John; reassign this encounter to Dr. Smith. " +
      '"to me" / "to myself" always means the authenticated clinician — never a name search. ' +
      "NOT for listing physicians or asking who is assigned. NOT for resident assignment. " +
      "Backend: PATCH /patients/encounters/:encounterId/assign-provider " +
      '{ userId, assignType: "doctor" }.',
    backend: {
      method: "PATCH",
      path: "/patients/encounters/:encounterId/assign-provider",
      body: {
        userId: "uuid",
        assignType: "string",
        discard: "boolean?",
        duplicate_assign: "boolean?",
      },
    },
    riskLevel: "R2",
    writeCapable: true,
    requiresConfirm: true,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectAssignProviderIntent(prompt);
      if (!hit) return null;
      const payload = { assignType: "doctor" };
      if (hit.assignToSelf) {
        payload.assignToSelf = true;
      } else if (hit.physicianName) {
        payload.physicianName = hit.physicianName;
      }
      return { matched: true, payload, confidence: 0.94 };
    },

    payloadSchema: {
      // userId resolved during preview from authorized provider list + name
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter should receive this physician assignment? Send the Encounter ID (UUID) or a unique visit date.",
        },
        userId: {
          type: "uuid",
          ask: "Which physician? Send the provider ID from the available physicians list, or the full physician name.",
        },
        physicianName: {
          type: "string",
          ask: 'Which physician should I assign? Reply e.g. "Dr. Smith".',
        },
        assignType: {
          type: "string",
          ask: 'Assignment type (use "doctor").',
        },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      let next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      next.assignType = "doctor";

      const fromIntent = hint ? detectAssignProviderIntent(hint) : null;
      const wantsSelf =
        Boolean(next.assignToSelf) ||
        Boolean(fromIntent?.assignToSelf) ||
        isAssignToSelfPhrase(hint) ||
        isSelfAssigneeToken(next.physicianName);

      if (wantsSelf) {
        // Authenticated actor only — drop LLM name/"me" and any forged userId.
        next.assignToSelf = true;
        delete next.physicianName;
        if (clinicalContext?.actorId) {
          next.userId = String(clinicalContext.actorId);
        } else {
          delete next.userId;
        }
      } else if (!next.physicianName && hint) {
        if (fromIntent?.physicianName) {
          next.physicianName = fromIntent.physicianName;
        } else {
          const extracted = extractPhysicianNameHint(hint);
          if (extracted) next.physicianName = extracted;
        }
      }

      // Never keep an LLM-only userId unless we will re-validate against list in preview.
      // Strip clearly non-uuid junk; valid UUIDs still must match eligible list.
      // Self-assign already bound actorId above — do not let a foreign UUID win.
      if (!wantsSelf && next.userId && typeof next.userId === "string") {
        const v = next.userId.trim();
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            v,
          )
        ) {
          delete next.userId;
        }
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

    async preview({ args, clinicalContext, pool, authToken = null }) {
      // authToken may be absent here; prepare/preview path gets it via execute hooks.
      // Preview still needs token for provider list + permission in production.
      return previewEncounterProviderAssignment(pool, clinicalContext, {
        encounterId: args.encounterId,
        physicianName: args.physicianName,
        userId: args.userId,
        assignToSelf: Boolean(args.assignToSelf),
        authToken,
      });
    },

    async beforeBackendExecute({ args, clinicalContext, pool, authToken }) {
      const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
      const {
        assertCanAssignProvider,
        fetchEligiblePhysicians,
        matchPhysicianAgainstList,
        isSelfAssigneeToken: isSelfTok,
      } = require("../../actions/encounterProviderAssignmentAction");

      await assertCanAssignProvider({ authToken });
      const row = await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId,
      );
      if (row.is_sidelist === true) {
        const { AuthorizationError } = require("../../authorizationService");
        throw new AuthorizationError(
          403,
          "Cannot assign provider to a sidelisted encounter",
        );
      }

      const wantsSelf =
        Boolean(args.assignToSelf) || isSelfTok(args.physicianName);
      let matchUserId = args.userId || null;
      let matchName = args.physicianName || null;
      if (wantsSelf) {
        if (!clinicalContext?.actorId) {
          const { AuthorizationError } = require("../../authorizationService");
          throw new AuthorizationError(
            401,
            "Authenticated provider identity is required for self-assignment",
          );
        }
        matchUserId = String(clinicalContext.actorId);
        matchName = null;
      }

      const candidates = await fetchEligiblePhysicians({
        authToken,
        locationId: row.location_id,
        dateOfService: row.date_of_service,
      });
      const matched = matchPhysicianAgainstList(candidates, {
        userId: matchUserId,
        physicianName: matchName,
      });
      if (matched.status !== "unique") {
        const { AuthorizationError } = require("../../authorizationService");
        throw new AuthorizationError(
          403,
          wantsSelf
            ? "You are not eligible to be assigned on this encounter's location"
            : "Selected physician is not eligible for this encounter location",
        );
      }

      // Force trusted body (never LLM discard / duplicate_assign)
      args.userId = matched.provider.id;
      args.assignType = "doctor";
      delete args.discard;
      delete args.duplicate_assign;
      delete args.physicianName;
      delete args.assignToSelf;
    },

    async afterBackendExecute({ args, clinicalContext, pool, api }) {
      const { loadAuthorizedEncounter } = require("../../actions/encounterSeenAction");
      const {
        formatProviderDisplayName,
      } = require("../../actions/encounterProviderAssignmentAction");
      const after = await loadAuthorizedEncounter(
        pool,
        clinicalContext,
        args.encounterId,
      );
      const name = formatProviderDisplayName({
        name: after.provider_name,
        credential: after.provider_credential,
      });
      const detailed = `Encounter ${after.date_of_service || after.id} assigned to ${name || "provider"}.`;
      const backendMsg = String(api?.message || "").trim();
      return {
        ok: true,
        via: "backend_api",
        encounterId: String(after.id),
        providerId: after.provider_id ? String(after.provider_id) : args.userId,
        providerName: name,
        backend: api?.data || null,
        message:
          !backendMsg || /assigned successfully/i.test(backendMsg)
            ? detailed
            : backendMsg,
      };
    },

    async execute({ args, clinicalContext, pool, authToken = null }) {
      return commitEncounterProviderAssignment(pool, clinicalContext, {
        encounterId: args.encounterId,
        userId: args.userId,
        authToken,
      });
    },
  });

  return ASSIGN_METHOD_NAME;
}

function ensureEncounterProviderAssignmentMethods() {
  ensureGetEncounterAssignedProviderMethod();
  ensureListPracticeProvidersMethod();
  ensureAssignEncounterProviderMethod();
  return [
    GET_ASSIGNED_METHOD_NAME,
    LIST_PROVIDERS_METHOD_NAME,
    ASSIGN_METHOD_NAME,
  ];
}

module.exports = {
  ASSIGN_METHOD_NAME,
  GET_ASSIGNED_METHOD_NAME,
  LIST_PROVIDERS_METHOD_NAME,
  ensureGetEncounterAssignedProviderMethod,
  ensureListPracticeProvidersMethod,
  ensureAssignEncounterProviderMethod,
  ensureEncounterProviderAssignmentMethods,
};
