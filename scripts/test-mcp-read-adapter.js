/**
 * Slice 01 Task 5 — MCP read adapter (same policy boundary as local tools)
 *
 * Usage:
 *   node scripts/test-mcp-read-adapter.js
 */

require("dotenv").config();

const {
  mcpReadTool,
  listMcpReadTools,
  MCP_READ_TOOL_ALLOWLIST,
} = require("../services/mcp/readAdapter");
const { ensureRegistered } = require("../services/tools/readOnlyClinicalTools");
const {
  createClinicalContext,
} = require("../services/clinicalContextService");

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

function authorizedClient(overrides = {}) {
  return {
    actorId,
    practiceId: practiceA,
    patientId: patientA,
    epoch: 1,
    clientId: "test-mcp-client",
    ...overrides,
  };
}

function mockPoolForEncounters() {
  return {
    async execute(sql) {
      const text = String(sql);
      // assertPatientInPractice probe
      if (text.includes("SELECT 1 AS ok") && text.includes("encounters")) {
        return [[{ ok: 1 }]];
      }
      if (text.includes("FROM public.encounters e")) {
        return [
          [
            {
              id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              date_of_service: "2026-01-15",
              visit_type: "Office",
              visit_status: "Active",
              location_name: "Main",
              practice_id: practiceA,
              provider_id: null,
              provider_name: "Jane Doe",
              fin: null,
              mrn: "MRN-1",
              bed_assignment: null,
              is_signed_notes: false,
              created_at: "2026-01-15 09:00:00",
            },
          ],
        ];
      }
      return [[]];
    },
  };
}

async function main() {
  ensureRegistered();

  console.log("\n=== UNIT: MCP allowlist ===");
  {
    const listed = listMcpReadTools();
    pass(
      "1 MCP surface lists only allowlisted read tools",
      listed.length === MCP_READ_TOOL_ALLOWLIST.length &&
        listed.every((t) => MCP_READ_TOOL_ALLOWLIST.includes(t.name)) &&
        listed.every((t) => t.riskLevel === "R0" && !t.writeCapable),
    );
  }

  console.log("\n=== UNIT: negative authorization ===");

  {
    const r = await mcpReadTool(
      authorizedClient(),
      {
        toolName: "get_patient_encounters",
        args: { patientId: patientB },
      },
      { pool: mockPoolForEncounters() },
    );
    pass(
      "2 MCP client requesting another patient → Access denied",
      r.ok === false &&
        r.status === 403 &&
        r.error === "Access denied" &&
        !String(r.error).includes(patientB) &&
        !String(JSON.stringify(r)).includes(patientB),
      `status=${r.status} error=${r.error}`,
    );
  }

  {
    const r = await mcpReadTool(
      authorizedClient(),
      {
        toolName: "get_latest_progress_note",
        args: { practiceId: practiceB },
      },
      { pool: mockPoolForEncounters() },
    );
    pass(
      "3 MCP client overriding practice → Access denied",
      r.ok === false &&
        r.status === 403 &&
        r.error === "Access denied" &&
        !String(JSON.stringify(r)).includes(practiceB),
      `status=${r.status}`,
    );
  }

  {
    const r = await mcpReadTool(
      authorizedClient({ patientId: null }),
      { toolName: "get_patient_encounters", args: {} },
      { pool: mockPoolForEncounters() },
    );
    pass(
      "4 MCP without authorized patient → Access denied",
      r.ok === false && r.status === 403,
      `status=${r.status}`,
    );
  }

  {
    const r = await mcpReadTool(
      { actorId, practiceId: practiceA, patientId: patientA },
      { toolName: "sign_the_note", args: {} },
    );
    pass(
      "5 Unknown / write tool rejected",
      r.ok === false && (r.status === 404 || r.status === 403),
      `status=${r.status} error=${r.error}`,
    );
  }

  {
    const r = await mcpReadTool(
      { practiceId: practiceA, patientId: patientA },
      { toolName: "get_patient_encounters", args: {} },
    );
    pass(
      "6 Missing actorId → Unauthorized",
      r.ok === false && r.status === 401,
      `status=${r.status}`,
    );
  }

  console.log("\n=== UNIT: authorized read ===");

  {
    const r = await mcpReadTool(
      authorizedClient(),
      { toolName: "get_patient_encounters", args: { limit: 5 } },
      { pool: mockPoolForEncounters() },
    );
    pass(
      "7 Authorized MCP read returns encounters for server scope only",
      r.ok === true &&
        r.result?.found === true &&
        r.result?.encounters?.length === 1 &&
        r.result.encounters[0].encounterId ===
          "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" &&
        r.result.encounters[0].practiceId === practiceA,
      `ok=${r.ok} err=${r.error}`,
    );
  }

  {
    // Scope identity must come from authenticated client, not createClinicalContext
    // built from untrusted args — sanity that helper matches authorized client.
    const ctx = createClinicalContext({
      actorId,
      practiceId: practiceA,
      patientId: patientA,
      epoch: 1,
    });
    pass(
      "8 Trusted context shape unchanged for MCP path",
      ctx.patientId === patientA && ctx.practiceId === practiceA,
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
