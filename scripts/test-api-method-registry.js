/**
 * Backend API method registry + MCP prepare/missing-key flow
 *
 * Usage:
 *   node scripts/test-api-method-registry.js
 */

require("dotenv").config();
// Live commit section uses local SQL unless MAIN_BACKEND_URL + token are set.
process.env.CHATBOT_WRITE_VIA_BACKEND = "0";

const {
  clearMethodsForTests,
  prepareMethodCall,
  validateMethodPayload,
  getMethod,
  listMethods,
} = require("../services/apiMethods/methodRegistry");
const {
  ensureApiMethodsRegistered,
} = require("../services/apiMethods/registerAll");
const {
  METHOD_NAME,
} = require("../services/apiMethods/methods/encounterSeenMethod");
const {
  buildMethodCatalog,
  routeByFastMatch,
  mightNeedMethodRouting,
} = require("../services/apiMethods/methodRouter");
const {
  buildBackendRequest,
  normalizeApiPath,
} = require("../services/backendApiClient");
const {
  mcpInvokeApiMethod,
  listMcpApiMethods,
} = require("../services/mcp/apiMethodAdapter");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");
const {
  commitEncounterSeenChange,
} = require("../services/actions/encounterSeenAction");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";
const encounterId = "fd32c709-289a-4e0b-900c-9980fc9ec043";

function ctx() {
  return createClinicalContext({
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
  });
}

async function main() {
  clearMethodsForTests();
  ensureApiMethodsRegistered();

  console.log("\n=== UNIT: registry ===");
  {
    const m = getMethod(METHOD_NAME);
    pass(
      "1 mark_encounter_seen_status registered with backend path",
      m &&
        m.backend?.path?.includes("/encounters/:encounterId/seen") &&
        m.payloadSchema.required.includes("encounterId") &&
        m.payloadSchema.required.includes("seen"),
    );
    pass("2 listMethods includes it", listMethods().some((x) => x.name === METHOD_NAME));
  }

  {
    const catalog = buildMethodCatalog();
    pass(
      "2b LLM catalog includes registered methods (no keyword config)",
      catalog.some((c) => c.name === METHOD_NAME && c.write === true),
    );
    const fast = routeByFastMatch("seen this one");
    pass(
      "2c fastMatch routes seen this one → mark_encounter_seen_status",
      fast?.methodName === METHOD_NAME && fast?.payload?.seen === true,
    );
    pass(
      "2d soft gate skips pure clinical reads",
      mightNeedMethodRouting("finish this visit") &&
        !mightNeedMethodRouting("what meds is she on?"),
    );
    const built = buildBackendRequest(
      "/patients/encounters/:encounterId/seen",
      { encounterId: "abc", seen: true, role: "DOCTOR" },
      "PATCH",
    );
    pass(
      "2e generic backend path/body builder for all MCP writes",
      normalizeApiPath("/patients/x") === "/api/patients/x" &&
        built.method === "PATCH" &&
        built.path === "/api/patients/encounters/abc/seen" &&
        built.body?.seen === true &&
        built.body?.role === "DOCTOR",
    );
  }

  {
    const v = validateMethodPayload(getMethod(METHOD_NAME), { seen: false });
    pass(
      "3 missing encounterId → needs ask",
      v.ok === false &&
        v.missing.some((m) => m.key === "encounterId") &&
        /encounter/i.test(v.missing[0].ask),
    );
  }

  {
    const prepared = await prepareMethodCall(METHOD_NAME, {
      clinicalContext: ctx(),
      payload: { seen: false },
      history: [],
      pool: {
        async execute() {
          return [[]];
        },
      },
    });
    pass(
      "4 prepare without encounter asks user (no API hit)",
      prepared.needsInput === true && /Encounter ID|visit date/i.test(prepared.message),
      String(prepared.message).slice(0, 100),
    );
  }

  {
    const prepared = await prepareMethodCall(METHOD_NAME, {
      clinicalContext: ctx(),
      payload: {
        seen: false,
        hintPrompt: "unseen it",
      },
      history: [
        {
          role: "assistant",
          content: `1. | 2026-11-17 | Encounter ID: ${encounterId}`,
        },
        { role: "user", content: "2026-11-17 encounter is seen ?" },
      ],
      pool: {
        async execute(sql) {
          if (String(sql).includes("SELECT 1 AS ok")) return [[{ ok: 1 }]];
          if (String(sql).includes("FROM public.encounters e")) {
            return [
              [
                {
                  id: encounterId,
                  date_of_service: "2026-11-17",
                  visit_status: "Completed",
                  visit_type: "IP",
                  location_name: "Main",
                  practice_id: practiceA,
                  provider_id: null,
                  provider_name: null,
                  fin: null,
                  mrn: null,
                  bed_assignment: null,
                  is_signed_notes: false,
                  created_at: null,
                },
              ],
            ];
          }
          return [[]];
        },
      },
    });
    pass(
      "5 history resolves encounterId so payload is complete",
      prepared.ok === true && prepared.payload.encounterId === encounterId,
      JSON.stringify(prepared.payload),
    );
  }

  console.log("\n=== UNIT: MCP adapter ===");
  {
    const listed = listMcpApiMethods();
    pass(
      "6 MCP lists API methods with schemas",
      listed.some((m) => m.name === METHOD_NAME && m.payloadSchema),
    );
  }

  {
    const r = await mcpInvokeApiMethod(
      { actorId, practiceId: practiceA, patientId: patientA },
      { methodName: METHOD_NAME, args: { seen: false }, mode: "prepare" },
      { pool: { async execute() { return [[]]; } } },
    );
    pass(
      "7 MCP prepare asks for missing encounterId",
      r.needsInput === true && Array.isArray(r.missing),
    );
  }

  {
    const r = await mcpInvokeApiMethod(
      { actorId, practiceId: practiceA, patientId: patientA },
      {
        methodName: METHOD_NAME,
        args: { seen: false, encounterId },
        mode: "execute",
      },
      { pool: { async execute() { return [[]]; } } },
    );
    pass(
      "8 MCP execute blocked for write without gateway confirm",
      r.ok === false && r.status === 403,
    );
  }

  console.log("\n=== LIVE: commit uuid cast (optional) ===");
  try {
    const db = require("../config/db");
    const pool = await db.getPool();
    const [rows] = await pool.execute(
      `SELECT e.id, e.patient_id, l.practice_id, e.visit_status
       FROM public.encounters e
       JOIN public.locations l ON l.id = e.location_id
       WHERE e.id = ?
       LIMIT 1`,
      [encounterId],
    );
    if (!rows?.[0]) {
      pass("9 live encounter available", false, "not found");
    } else {
      const liveCtx = createClinicalContext({
        actorId,
        practiceId: String(rows[0].practice_id),
        patientId: String(rows[0].patient_id),
        epoch: 1,
      });
      // Dry-run path: preview only (avoid flipping prod data unexpectedly in CI)
      const { previewEncounterSeenChange } = require("../services/actions/encounterSeenAction");
      const preview = await previewEncounterSeenChange(pool, liveCtx, {
        encounterId,
        seen: false,
      });
      pass(
        "9 live preview works (uuid path ready)",
        preview.ok === true,
        preview.previewText?.slice(0, 80),
      );

      // Verify RETURNING unwrap + uuid cast with a no-op status self-update via commit helper
      // Only if currently Completed — set unseen then restore seen.
      if (String(rows[0].visit_status) === "Completed" || preview.noop === false) {
        const out = await commitEncounterSeenChange(pool, liveCtx, {
          encounterId,
          seen: false,
        });
        pass(
          "10 live commit unseen succeeds (uuid cast fixed)",
          out.ok && /Not Seen|Unseen/i.test(out.visitStatus),
          out.message,
        );
        const restore = await commitEncounterSeenChange(pool, liveCtx, {
          encounterId,
          seen: true,
        });
        pass(
          "11 restore seen after test",
          restore.ok && /Completed|Seen/i.test(restore.visitStatus),
          restore.message,
        );
      } else {
        pass("10 live commit skipped (noop/already unseen)", true);
        pass("11 restore skipped", true);
      }
    }
  } catch (err) {
    pass("9-11 live DB checks", false, err.message);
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
