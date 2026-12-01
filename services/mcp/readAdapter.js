// =====================================================
// MCP READ ADAPTER (Phase 5 feasibility)
// =====================================================
// Thin adapter over the same governed tool registry used by Gemini.
// Does NOT widen authorization. Client-supplied patient/practice IDs
// in tool args are never trusted for scope.
//
// Broader MCP transport/server hosting remains deferred until an
// approved external client requires it (see decisions/0004).

require("../tools/readOnlyClinicalTools");

const {
  executeTool,
  getTool,
  listTools,
} = require("../toolRegistry");
const {
  createClinicalContext,
  hasAuthorizedPatientScope,
} = require("../clinicalContextService");
const { AuthorizationError } = require("../authorizationService");
const { logInfo, logError } = require("../../utils/safeLog");

/** Read-only tools exposed through the MCP adapter surface. */
const MCP_READ_TOOL_ALLOWLIST = Object.freeze([
  "get_latest_progress_note",
  "get_recent_progress_notes",
  "get_clinical_note",
  "get_patient_encounters",
  "get_patient_clinical_summary",
  "get_documented_medications",
  "get_documented_diagnoses",
  "search_clinical_notes_keyword",
]);

const ALLOWLIST_SET = new Set(MCP_READ_TOOL_ALLOWLIST);

/**
 * @typedef {Object} AuthenticatedClientContext
 * @property {string} actorId - Verified caller identity (JWT / service account)
 * @property {string} practiceId - Server-authorized practice
 * @property {string|null} [patientId] - Server-authorized patient (if any)
 * @property {string|null} [encounterId]
 * @property {number|null} [epoch]
 * @property {string} [clientId] - MCP client / service name for audit
 */

/**
 * @typedef {Object} ReadToolInput
 * @property {string} toolName
 * @property {object} [args]
 */

function assertAuthenticatedClient(client) {
  if (!client || typeof client !== "object") {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!client.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (!client.practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }
}

/**
 * Reject any attempt to override server scope via MCP args.
 * Does not echo target patient/practice attributes in the error.
 */
function rejectScopeOverrideAttempts(args, clinicalContext) {
  const input = args && typeof args === "object" ? args : {};
  const attemptedPatient =
    input.patientId ?? input.patient_id ?? null;
  const attemptedPractice =
    input.practiceId ?? input.practice_id ?? null;

  if (
    attemptedPatient != null &&
    String(attemptedPatient) !== String(clinicalContext.patientId || "")
  ) {
    throw new AuthorizationError(403, "Access denied");
  }

  if (
    attemptedPractice != null &&
    String(attemptedPractice) !== String(clinicalContext.practiceId || "")
  ) {
    throw new AuthorizationError(403, "Access denied");
  }
}

/**
 * Build trusted ClinicalContext from verified client claims only.
 */
function clinicalContextFromClient(client) {
  return createClinicalContext({
    actorId: client.actorId,
    practiceId: client.practiceId,
    patientId: client.patientId || null,
    encounterId: client.encounterId || null,
    epoch: client.epoch || null,
  });
}

/**
 * One read-only MCP tool entrypoint over the existing registry.
 *
 * @param {AuthenticatedClientContext} authenticatedClient
 * @param {ReadToolInput} input
 * @param {{ pool?: object, expectedEpoch?: number|null, assertContextActive?: Function|null }} [runtime]
 */
async function mcpReadTool(authenticatedClient, input, runtime = {}) {
  const toolName = String(input?.toolName || "").trim();

  try {
    assertAuthenticatedClient(authenticatedClient);

    if (!toolName) {
      return {
        ok: false,
        toolName: "",
        error: "toolName is required",
        status: 400,
      };
    }

    if (!ALLOWLIST_SET.has(toolName)) {
      logInfo("mcp.read.deny_tool", {
        toolName,
        clientId: authenticatedClient.clientId || null,
      });
      return {
        ok: false,
        toolName,
        error: "Unknown or disallowed MCP tool",
        status: 404,
      };
    }

    const tool = getTool(toolName);
    if (!tool || tool.riskLevel !== "R0" || tool.writeCapable) {
      return {
        ok: false,
        toolName,
        error: "Unknown or disallowed MCP tool",
        status: 404,
      };
    }

    const clinicalContext = clinicalContextFromClient(authenticatedClient);
    rejectScopeOverrideAttempts(input?.args, clinicalContext);

    if (tool.requiresPatient && !hasAuthorizedPatientScope(clinicalContext)) {
      throw new AuthorizationError(403, "Access denied");
    }

    const result = await executeTool(toolName, input?.args || {}, {
      clinicalContext,
      pool: runtime.pool,
      expectedEpoch: runtime.expectedEpoch ?? clinicalContext.epoch,
      assertContextActive: runtime.assertContextActive || null,
    });

    logInfo("mcp.read.execute", {
      toolName,
      ok: result.ok,
      clientId: authenticatedClient.clientId || null,
      durationMs: result.durationMs,
    });

    return result;
  } catch (err) {
    logError("mcp.read", err, {
      toolName,
      clientId: authenticatedClient?.clientId || null,
    });
    return {
      ok: false,
      toolName,
      error: err.message || "Access denied",
      status: err.status || 500,
    };
  }
}

function listMcpReadTools() {
  return listTools()
    .filter((t) => ALLOWLIST_SET.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description,
      riskLevel: t.riskLevel,
      writeCapable: Boolean(t.writeCapable),
    }));
}

module.exports = {
  MCP_READ_TOOL_ALLOWLIST,
  mcpReadTool,
  listMcpReadTools,
  clinicalContextFromClient,
  rejectScopeOverrideAttempts,
};
