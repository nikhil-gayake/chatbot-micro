/**
 * Scenario 12 — Physician / provider assignment
 *
 * Usage:
 *   node scripts/test-encounter-provider-assignment.js
 */

require("dotenv").config();
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
delete process.env.CHATBOT_TEST_ASSIGN_PERM;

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
const locationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const providerJohn = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const providerMike = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const providerJane = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const fakeLlmUuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";

const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  ASSIGN_METHOD_NAME,
  GET_ASSIGNED_METHOD_NAME,
  LIST_PROVIDERS_METHOD_NAME,
  detectAssignProviderIntent,
  detectAssignedProviderStatusIntent,
  detectListProvidersIntent,
  extractPhysicianNameHint,
  isAssignToSelfPhrase,
  matchPhysicianAgainstList,
  previewEncounterProviderAssignment,
  commitEncounterProviderAssignment,
  getEncounterAssignedProvider,
  listProvidersForAssignment,
  assertCanAssignProvider,
} = require("../services/actions/encounterProviderAssignmentAction");
const {
  resolveEncounterTargetForWrite,
} = require("../services/actions/clinicalNoteDraftAction");
const {
  detectSidelistWriteIntent,
} = require("../services/actions/encounterSidelistAction");
const {
  detectSeenUnseenIntent,
} = require("../services/actions/encounterTargetResolver");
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
const { routeByFastMatch } = require("../services/apiMethods/methodRouter");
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

function doctorRows() {
  return [
    {
      id: providerJohn,
      first_name: "John",
      last_name: "Smith",
      name: "John Smith, MD",
      specialty: "Internal Medicine",
      credential: "MD",
      is_provider: true,
      is_pcp_physician: false,
      is_admitting_physician: false,
      is_app_provider: false,
      is_resident: false,
    },
    {
      id: providerMike,
      first_name: "Michael",
      last_name: "Smith",
      name: "Michael Smith, MD",
      specialty: "Cardiology",
      credential: "MD",
      is_provider: true,
    },
    {
      id: providerJane,
      first_name: "Jane",
      last_name: "Doe",
      name: "Jane Doe, MD",
      specialty: "Hospitalist",
      is_provider: true,
    },
    // Substring trap: "me" ⊂ "Methew" — must never win for "assign to me".
    {
      id: "0004b893-db23-4775-bdf1-751858dae3cc",
      first_name: "Gennie",
      last_name: "Methew",
      name: "Gennie Methew",
      specialty: "Neurology",
      is_provider: true,
    },
    // Authenticated actor (Tushar) — eligible for self-assign tests.
    {
      id: actorId,
      first_name: "Tushar",
      last_name: "Sawant",
      name: "Tushar Sawant, MBBS",
      specialty: "Neurology",
      credential: "MBBS",
      is_provider: true,
    },
    {
      id: "99999999-9999-4999-8999-999999999999",
      first_name: "Only",
      last_name: "Resident",
      name: "Only Resident (Res)",
      is_provider: false,
      is_resident: true,
    },
  ];
}

function memoryPool(seed = {}) {
  const encounters = new Map();
  encounters.set(encounterId, {
    id: encounterId,
    patient_id: patientA,
    visit_status: "Not Seen",
    visit_type: "IP Visit",
    provider_id: seed.provider_id || null,
    provider_name: seed.provider_name || null,
    provider_credential: seed.provider_credential || null,
    resident_id: null,
    location_id: locationId,
    seen_by_user_id: null,
    seen_by_role: null,
    seen_at: null,
    is_not_seen: true,
    date_of_service: "2026-11-19",
    is_delete: false,
    is_signed_notes: false,
    is_sidelist: Boolean(seed.is_sidelist),
    sidelist_reason: null,
    practice_id: practiceA,
    location_name: "TEST LOC",
  });
  if (seed.extraEncounter) {
    encounters.set(seed.extraEncounter.id, seed.extraEncounter);
  }

  const actions = new Map();
  const pool = {
    encounters,
    actions,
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
            id: e.id,
            date_of_service: e.date_of_service,
            visit_status: e.visit_status,
            visit_type: e.visit_type,
            provider_id: e.provider_id,
            provider_name: e.provider_name,
            fin: null,
            mrn: null,
            bed_assignment: null,
            is_signed_notes: e.is_signed_notes,
            created_at: "2026-11-19",
            location_name: e.location_name,
            practice_id: e.practice_id,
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
        text.includes("provider_id") &&
        text.includes("RETURNING")
      ) {
        const [provId, id, patientId] = params;
        const row = encounters.get(id);
        if (!row || row.patient_id !== patientId) return [[]];
        row.provider_id = provId;
        const doc = doctorRows().find((d) => d.id === provId);
        row.provider_name = doc
          ? `${doc.first_name} ${doc.last_name}`
          : "Unknown";
        row.provider_credential = doc?.credential || null;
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
        const targetId = params.find(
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

  global.__CHATBOT_TEST_PROVIDERS__ = () => doctorRows();

  console.log("\n=== UNIT: intents / registry / matching ===");
  {
    pass(
      "1 methods registered",
      Boolean(getMethod(ASSIGN_METHOD_NAME)?.backend?.path?.includes("assign-provider")) &&
        Boolean(getMethod(GET_ASSIGNED_METHOD_NAME)) &&
        Boolean(getMethod(LIST_PROVIDERS_METHOD_NAME)),
    );

    pass(
      "2 detect assign / status / list intents",
      detectAssignProviderIntent("Assign Dr. Jane Doe to this encounter.")
        ?.action === "assign" &&
        detectAssignedProviderStatusIntent(
          "Who is currently assigned to this encounter?",
        ) != null &&
        detectListProvidersIntent("Show available physicians.") != null &&
        detectAssignProviderIntent(
          "Who is currently assigned to this encounter?",
        ) == null,
    );

    const unique = matchPhysicianAgainstList(doctorRows(), {
      physicianName: "Jane Doe",
    });
    const amb = matchPhysicianAgainstList(doctorRows(), {
      physicianName: "Smith",
    });
    const none = matchPhysicianAgainstList(doctorRows(), {
      physicianName: "Nobody",
    });
    const badId = matchPhysicianAgainstList(doctorRows(), {
      userId: fakeLlmUuid,
    });
    pass(
      "3 name match unique / ambiguous / none / reject foreign UUID",
      unique.status === "unique" &&
        unique.provider.id === providerJane &&
        amb.status === "ambiguous" &&
        amb.matches.length >= 2 &&
        none.status === "none" &&
        badId.status === "invalid_id",
    );

    pass(
      "4 fastMatch routes correctly",
      routeByFastMatch("Assign Dr. Jane Doe to this encounter.")
        ?.methodName === ASSIGN_METHOD_NAME &&
        routeByFastMatch("Who is currently assigned to this encounter?")
          ?.methodName === GET_ASSIGNED_METHOD_NAME &&
        routeByFastMatch("Which doctors can I assign to this encounter?")
          ?.methodName === LIST_PROVIDERS_METHOD_NAME,
    );

    pass(
      "5 regressions: sidelist/seen intents not stolen",
      detectSidelistWriteIntent("Add this encounter to my Sidelist.")
        ?.is_sidelist === true &&
        detectSeenUnseenIntent("seen this one")?.seen === true &&
        routeByFastMatch("Add this encounter to my Sidelist.")?.methodName ===
          "update_encounter_sidelist_status",
    );

    const selfPrompt = "Assign this patient to me";
    const selfHit = detectAssignProviderIntent(selfPrompt);
    pass(
      "5b assign this patient to me → assignToSelf, no physicianName",
      selfHit?.action === "assign" &&
        selfHit?.assignToSelf === true &&
        selfHit?.physicianName == null &&
        isAssignToSelfPhrase(selfPrompt) &&
        extractPhysicianNameHint(selfPrompt) == null &&
        routeByFastMatch(selfPrompt)?.methodName === ASSIGN_METHOD_NAME &&
        routeByFastMatch(selfPrompt)?.payload?.assignToSelf === true &&
        !routeByFastMatch(selfPrompt)?.payload?.physicianName,
    );

    const meMatch = matchPhysicianAgainstList(doctorRows(), {
      physicianName: "me",
    });
    const methewByName = matchPhysicianAgainstList(doctorRows(), {
      physicianName: "Gennie Methew",
    });
    const selfByActorId = matchPhysicianAgainstList(doctorRows(), {
      userId: actorId,
    });
    pass(
      "5c physicianName me must NOT fuzzy-match Methew; actorId resolves Tushar",
      meMatch.status === "none" &&
        methewByName.status === "unique" &&
        methewByName.provider.last_name === "Methew" &&
        selfByActorId.status === "unique" &&
        selfByActorId.provider.id === actorId,
      JSON.stringify({ me: meMatch.status, self: selfByActorId.provider?.name }),
    );

    pass(
      "5d named assign still extracts physician (not self)",
      detectAssignProviderIntent("Assign Dr. Jane Doe to this encounter.")
        ?.assignToSelf !== true &&
        detectAssignProviderIntent("Assign Dr. Jane Doe to this encounter.")
          ?.physicianName &&
        /jane/i.test(
          detectAssignProviderIntent("Assign Dr. Jane Doe to this encounter.")
            .physicianName,
        ),
    );
  }

  const pool = memoryPool({ provider_id: null });

  console.log("\n=== UNIT: read assigned / list ===");
  {
    const unassigned = await getEncounterAssignedProvider(
      pool,
      ctx(),
      encounterId,
    );
    pass(
      "6 no physician currently assigned",
      unassigned.ok &&
        !unassigned.providerId &&
        /no physician/i.test(unassigned.message),
    );

    pool.encounters.get(encounterId).provider_id = providerJane;
    pool.encounters.get(encounterId).provider_name = "Jane Doe";
    const assigned = await getEncounterAssignedProvider(
      pool,
      ctx(),
      encounterId,
    );
    pass(
      "7 read currently assigned physician",
      assigned.ok &&
        assigned.providerId === providerJane &&
        /Jane Doe/i.test(assigned.message),
    );

    const listed = await listProvidersForAssignment(pool, ctx(), {
      encounterId,
      authToken: null,
    });
    pass(
      "8 retrieve available physicians (doctor-eligible only)",
      listed.ok &&
        listed.providers.length >= 3 &&
        listed.providers.every((p) => p.id !== "99999999-9999-4999-8999-999999999999") &&
        listed.providers.some((p) => p.id === actorId) &&
        /Eligible physicians/i.test(listed.message),
      `count=${listed.providers?.length}`,
    );

    const statusExec = await executeMethod(GET_ASSIGNED_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: { encounterId },
      pool,
    });
    pass(
      "9 status read never calls PATCH",
      statusExec.ok && statusExec.via === "local_execute",
    );
  }

  console.log("\n=== UNIT: assign / reassign / idempotency ===");
  {
    pool.encounters.get(encounterId).provider_id = null;
    pool.encounters.get(encounterId).provider_name = null;
    pool.encounters.get(encounterId).is_sidelist = false;

    const preview = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "Jane Doe",
    });
    pass(
      "10 unique physician preview asks confirm",
      preview.ok &&
        !preview.noop &&
        preview.targetProviderId === providerJane &&
        /confirm/i.test(preview.previewText),
    );

    // Bug repro: "Assign this patient to me" must target authenticated actor,
    // never fuzzy-match physicianName "me" into Gennie Methew.
    const selfPreview = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      assignToSelf: true,
      physicianName: "me",
      // Forged LLM UUID must be ignored when assignToSelf is set.
      userId: "0004b893-db23-4775-bdf1-751858dae3cc",
    });
    pass(
      "10b assign to me previews authenticated actor (not Methew)",
      selfPreview.ok &&
        !selfPreview.noop &&
        selfPreview.targetProviderId === actorId &&
        /Tushar Sawant/i.test(selfPreview.previewText) &&
        !/Gennie Methew/i.test(selfPreview.previewText) &&
        selfPreview.payload?.userId === actorId,
      selfPreview.previewText?.slice(0, 160),
    );

    const preparedSelf = await prepareMethodCall(ASSIGN_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: {
        hintPrompt: "Assign this patient to me",
        encounterId,
        // LLM may invent a foreign UUID — resolvePayload must overwrite.
        userId: "0004b893-db23-4775-bdf1-751858dae3cc",
        physicianName: "me",
      },
      history: [],
      pool,
    });
    pass(
      "10c resolvePayload self-assign binds actorId, strips me/Methew UUID",
      preparedSelf.ok &&
        preparedSelf.payload?.assignToSelf === true &&
        preparedSelf.payload?.userId === actorId &&
        !preparedSelf.payload?.physicianName,
      JSON.stringify(preparedSelf.payload || preparedSelf),
    );

    const committed = await commitEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      userId: providerJane,
    });
    pass(
      "11 assign physician commits",
      committed.ok &&
        pool.encounters.get(encounterId).provider_id === providerJane,
      committed.message,
    );

    const rePrev = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "John Smith",
    });
    pass(
      "12 reassign preview shows current → new",
      rePrev.ok &&
        !rePrev.noop &&
        /Jane Doe/i.test(rePrev.previewText) &&
        /John Smith/i.test(rePrev.previewText),
    );
    await commitEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      userId: providerJohn,
    });
    pass(
      "13 reassign commits",
      pool.encounters.get(encounterId).provider_id === providerJohn,
    );

    const noop = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "John Smith",
    });
    pass(
      "14 already assigned → noop (no PATCH)",
      noop.noop === true && /already assigned/i.test(noop.previewText),
    );
  }

  console.log("\n=== UNIT: disambiguation / errors / authz ===");
  {
    const amb = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "Smith",
    });
    pass(
      "15 multiple similar names ask clarification",
      amb.noop &&
        amb.needsClarification &&
        /Multiple physicians/i.test(amb.previewText),
    );

    const none = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "Dr. Nobody",
    });
    pass(
      "16 no matching physician",
      none.noop && /No eligible physician matched/i.test(none.previewText),
    );

    const rejectedUuid = await previewEncounterProviderAssignment(
      pool,
      ctx(),
      { encounterId, userId: fakeLlmUuid },
    );
    pass(
      "17 arbitrary LLM-supplied provider UUID rejected",
      rejectedUuid.noop && /not in the eligible/i.test(rejectedUuid.previewText),
    );

    const preparedMissing = await prepareMethodCall(ASSIGN_METHOD_NAME, {
      clinicalContext: ctx({ encounterId: null }),
      payload: {
        physicianName: "Jane Doe",
        hintPrompt: "assign Jane Doe",
      },
      history: [],
      pool: memoryPool({
        extraEncounter: {
          id: encounterOther,
          patient_id: patientA,
          visit_status: "Not Seen",
          date_of_service: "2026-10-01",
          is_delete: false,
          is_sidelist: false,
          provider_id: null,
          location_id: locationId,
          practice_id: practiceA,
          location_name: "OTHER",
        },
      }),
    });
    pass(
      "18 missing / ambiguous encounter asks for id",
      preparedMissing.ok === false &&
        preparedMissing.needsInput &&
        preparedMissing.missing?.some((m) => m.key === "encounterId"),
    );

    pass(
      "19 ambiguous encounter never silent latest",
      resolveEncounterTargetForWrite({
        prompt: "assign Dr. Smith",
        clinicalContext: ctx({ encounterId: null }),
        encounters: [
          { encounterId, dateOfService: "2026-11-19" },
          { encounterId: encounterOther, dateOfService: "2026-10-01" },
        ],
      }).encounterId == null,
    );

    let mismatch = false;
    try {
      await previewEncounterProviderAssignment(
        pool,
        ctx({ patientId: patientB }),
        { encounterId, physicianName: "Jane Doe" },
      );
    } catch (err) {
      mismatch = err.status === 403 || err.status === 404;
    }
    pass("20 patient/encounter mismatch denied", mismatch);

    let wrongPractice = false;
    try {
      await previewEncounterProviderAssignment(
        pool,
        ctx({ practiceId: practiceB }),
        { encounterId, physicianName: "Jane Doe" },
      );
    } catch (err) {
      wrongPractice = err.status === 403 || err.status === 404;
    }
    pass("21 wrong practice denied", wrongPractice);

    process.env.CHATBOT_TEST_ASSIGN_PERM = "deny";
    let deniedPerm = false;
    try {
      await assertCanAssignProvider({ authToken: null });
    } catch (err) {
      deniedPerm = err.status === 403;
    }
    delete process.env.CHATBOT_TEST_ASSIGN_PERM;
    pass("22 unauthorized assignment permission denied", deniedPerm);

    pool.encounters.get(encounterId).is_sidelist = true;
    let sidelisted = false;
    try {
      await previewEncounterProviderAssignment(pool, ctx(), {
        encounterId,
        physicianName: "Jane Doe",
      });
    } catch (err) {
      sidelisted = err.status === 403;
    }
    pool.encounters.get(encounterId).is_sidelist = false;
    pass("23 sidelisted encounter rejected", sidelisted);
  }

  console.log("\n=== UNIT: confirm / cancel / backend ===");
  {
    pool.encounters.get(encounterId).provider_id = null;
    const preview = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "Jane Doe",
    });
    const proposed = await proposeAction(pool, ctx(), {
      actionType: ACTION_TYPES.API_METHOD,
      payload: {
        methodName: ASSIGN_METHOD_NAME,
        encounterId,
        userId: preview.targetProviderId,
        assignType: "doctor",
      },
      previewOverride: {
        ...preview,
        payload: {
          methodName: ASSIGN_METHOD_NAME,
          encounterId,
          userId: preview.targetProviderId,
          assignType: "doctor",
        },
      },
    });
    pass(
      "24 propose stores preview",
      proposed.ok && proposed.action?.state === ACTION_STATES.PREVIEW,
    );

    await rejectAction(pool, ctx(), proposed.action.id, "cancelled_by_user");
    pass(
      "25 cancel leaves assignment unchanged",
      pool.encounters.get(encounterId).provider_id == null,
    );

    const preview2 = await previewEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      physicianName: "Jane Doe",
    });
    const proposed2 = await proposeAction(pool, ctx(), {
      actionType: ACTION_TYPES.API_METHOD,
      payload: {
        methodName: ASSIGN_METHOD_NAME,
        encounterId,
        userId: preview2.targetProviderId,
        assignType: "doctor",
      },
      previewOverride: {
        ...preview2,
        payload: {
          methodName: ASSIGN_METHOD_NAME,
          encounterId,
          userId: preview2.targetProviderId,
          assignType: "doctor",
        },
      },
    });
    const committed = await approveAndCommitAction(pool, ctx(), {
      actionId: proposed2.action.id,
    });
    pass(
      "26 confirm commits assignment",
      committed.ok &&
        pool.encounters.get(encounterId).provider_id === providerJane,
      committed.message,
    );
  }

  {
    const origWrites = process.env.CHATBOT_WRITE_VIA_BACKEND;
    const origInvoke = backendApiClient.invokeRegisteredBackendMethod;
    process.env.CHATBOT_WRITE_VIA_BACKEND = "1";
    process.env.MAIN_BACKEND_URL =
      process.env.MAIN_BACKEND_URL || "http://127.0.0.1:9";
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-assign";

    let missingJwt = false;
    try {
      await commitEncounterProviderAssignment(pool, ctx(), {
        encounterId,
        userId: providerJane,
        authToken: null,
      });
    } catch (err) {
      missingJwt = err.status === 401;
    }
    pass("27 missing JWT denied", missingJwt);

    // Role-bypass token for PROVIDER so permission fetch is skipped
    const jwt = require("jsonwebtoken");
    const token = jwt.sign(
      { id: actorId, role: "PROVIDER", roles: ["PROVIDER"] },
      process.env.JWT_SECRET,
      { expiresIn: "1h" },
    );

    let billed = false;
    backendApiClient.invokeRegisteredBackendMethod = async (backend) => {
      if (String(backend.path || "").includes("assign-provider")) {
        const { AuthorizationError } = require("../services/authorizationService");
        throw new AuthorizationError(
          400,
          "The encounter has already been submitted to the Billing and cannot be modified.",
        );
      }
      if (String(backend.path || "").includes("get-providersbyspeciality")) {
        return { ok: true, data: { data: doctorRows() }, message: "ok" };
      }
      return { ok: true, data: {}, message: "ok" };
    };
    try {
      await commitEncounterProviderAssignment(pool, ctx(), {
        encounterId,
        userId: providerJane,
        authToken: token,
      });
    } catch (err) {
      billed = /billing/i.test(err.message || "");
    }
    pass("28 backend billed-encounter rejection surfaced", billed);

    let dup = false;
    backendApiClient.invokeRegisteredBackendMethod = async (backend) => {
      if (String(backend.path || "").includes("assign-provider")) {
        const { AuthorizationError } = require("../services/authorizationService");
        throw new AuthorizationError(
          400,
          "Patient is already assigned to this provider",
        );
      }
      if (String(backend.path || "").includes("get-providersbyspeciality")) {
        return { ok: true, data: { data: doctorRows() }, message: "ok" };
      }
      return { ok: true, data: {}, message: "ok" };
    };
    try {
      await commitEncounterProviderAssignment(pool, ctx(), {
        encounterId,
        userId: providerMike,
        authToken: token,
      });
    } catch (err) {
      dup = /already assigned to this provider/i.test(err.message || "");
    }
    pass("29 backend duplicate-assignment rejection surfaced", dup);

    let success = false;
    backendApiClient.invokeRegisteredBackendMethod = async (backend, args) => {
      if (String(backend.path || "").includes("get-providersbyspeciality")) {
        return { ok: true, data: { data: doctorRows() }, message: "ok" };
      }
      if (String(backend.path || "").includes("assign-provider")) {
        pool.encounters.get(args.encounterId).provider_id = args.userId;
        const doc = doctorRows().find((d) => d.id === args.userId);
        pool.encounters.get(args.encounterId).provider_name = doc
          ? `${doc.first_name} ${doc.last_name}`
          : "X";
        return {
          ok: true,
          message: "Provider assigned successfully",
          data: { id: args.encounterId, provider_id: args.userId },
        };
      }
      return { ok: true, data: {}, message: "ok" };
    };
    const viaBackend = await commitEncounterProviderAssignment(pool, ctx(), {
      encounterId,
      userId: providerMike,
      authToken: token,
    });
    success =
      viaBackend.ok &&
      viaBackend.via === "backend_api" &&
      pool.encounters.get(encounterId).provider_id === providerMike;
    pass("30 backend assignment success", success);

    let reauthFail = false;
    try {
      await commitEncounterProviderAssignment(
        pool,
        ctx({ patientId: patientB }),
        { encounterId, userId: providerJane, authToken: token },
      );
    } catch (err) {
      reauthFail = err.status === 403 || err.status === 404;
    }
    pass("31 re-authorization failure blocks PATCH", reauthFail);

    let ineligible = false;
    backendApiClient.invokeRegisteredBackendMethod = async (backend) => {
      if (String(backend.path || "").includes("get-providersbyspeciality")) {
        // Provider list no longer includes Jane
        return {
          ok: true,
          data: { data: doctorRows().filter((d) => d.id !== providerJane) },
          message: "ok",
        };
      }
      throw new Error("should not PATCH when provider ineligible");
    };
    try {
      await commitEncounterProviderAssignment(pool, ctx(), {
        encounterId,
        userId: providerJane,
        authToken: token,
      });
    } catch (err) {
      ineligible = /no longer eligible|not eligible/i.test(err.message || "");
    }
    pass("32 provider no longer eligible blocked", ineligible);

    backendApiClient.invokeRegisteredBackendMethod = origInvoke;
    process.env.CHATBOT_WRITE_VIA_BACKEND = origWrites || "0";
  }

  console.log("\n=== UNIT: handler e2e + read-only ===");
  {
    process.env.CHATBOT_WRITE_VIA_BACKEND = "0";
    delete process.env.CHATBOT_TEST_ASSIGN_PERM;
    pool.encounters.get(encounterId).provider_id = null;
    pool.encounters.get(encounterId).is_sidelist = false;

    const listMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Show available physicians.",
      history: [],
      forceRoute: true,
    });
    pass(
      "33 list providers via handler (no confirm)",
      /Eligible physicians/i.test(listMsg || "") &&
        !/confirm/i.test(listMsg || ""),
      String(listMsg).slice(0, 80),
    );

    const whoMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Who is currently assigned to this encounter?",
      history: [],
      forceRoute: true,
    });
    pass(
      "34 who-is-assigned via handler",
      /No physician|Assigned physician/i.test(whoMsg || ""),
      String(whoMsg).slice(0, 80),
    );

    const selfMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Assign this patient to me",
      history: [],
      forceRoute: true,
    });
    pass(
      "34b handler assign-to-me previews Tushar, not Methew",
      /PHYSICIAN ASSIGNMENT/i.test(selfMsg || "") &&
        /Tushar Sawant/i.test(selfMsg || "") &&
        /44444444-4444-4444-8444-444444444444/i.test(selfMsg || "") &&
        !/Gennie Methew/i.test(selfMsg || "") &&
        pool.encounters.get(encounterId).provider_id == null,
      String(selfMsg).slice(0, 200),
    );
    // Cancel pending self-assign so the Jane Doe flow below stays clean.
    await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "cancel",
      history: [],
    });

    const previewMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "Assign Dr. Jane Doe to this encounter.",
      history: [],
      forceRoute: true,
    });
    pass(
      "35 handler assign preview",
      /PHYSICIAN ASSIGNMENT/i.test(previewMsg || "") &&
        /confirm/i.test(previewMsg || "") &&
        pool.encounters.get(encounterId).provider_id == null,
      String(previewMsg).slice(0, 90),
    );

    const commitMsg = await handleSupportedWorkflowAction({
      pool,
      clinicalContext: ctx(),
      prompt: "confirm",
      history: [],
    });
    pass(
      "36 handler confirm assigns",
      pool.encounters.get(encounterId).provider_id === providerJane &&
        /assigned/i.test(commitMsg || ""),
      String(commitMsg).slice(0, 90),
    );

    // Ensure read previewMethod path does not require write
    const readPreview = await previewMethod(LIST_PROVIDERS_METHOD_NAME, {
      clinicalContext: ctx(),
      payload: { encounterId },
      pool,
    });
    // list method has no preview() — default preview text only; execute is the real path
    pass(
      "37 list method has no write backend",
      !getMethod(LIST_PROVIDERS_METHOD_NAME).backend &&
        !getMethod(GET_ASSIGNED_METHOD_NAME).writeCapable,
    );
    void readPreview;
  }

  delete global.__CHATBOT_TEST_PROVIDERS__;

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
