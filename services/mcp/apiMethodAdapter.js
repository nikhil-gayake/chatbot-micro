// =====================================================
// MCP adapter for backend API methods
// =====================================================
// Same policy as chat: validate payload → ask missing keys →
// preview/confirm for writes → execute via main-backend HTTP
// (method.backend + clinician Bearer token).
// Add methods with registerMethod({ backend: { method, path } }) only.

require("../apiMethods/registerAll");

const {
  listMethods,
  getMethod,
  prepareMethodCall,
  executeMethod,
  previewMethod,
} = require("../apiMethods/methodRegistry");
const {
  createClinicalContext,
} = require("../clinicalContextService");
const { AuthorizationError } = require("../authorizationService");
const { logInfo, logError } = require("../../utils/safeLog");

function clinicalContextFromClient(client) {
  return createClinicalContext({
    actorId: client.actorId,
    practiceId: client.practiceId,
    patientId: client.patientId || null,
    encounterId: client.encounterId || null,
    epoch: client.epoch || null,
  });
}

function listMcpApiMethods() {
  return listMethods().map((m) => ({
    name: m.name,
    title: m.title,
    description: m.description,
    backend: m.backend,
    riskLevel: m.riskLevel,
    writeCapable: Boolean(m.writeCapable),
    requiresConfirm: Boolean(m.requiresConfirm || m.writeCapable),
    payloadSchema: m.payloadSchema,
  }));
}

/**
 * MCP entry: prepare or execute a backend-mapped method.
 *
 * @param {object} authenticatedClient - verified claims only
 * @param {{ methodName: string, args?: object, mode?: 'prepare'|'preview'|'execute', history?: array }} input
 * @param {{ pool: object, authToken?: string }} runtime
 */
async function mcpInvokeApiMethod(authenticatedClient, input = {}, runtime = {}) {
  try {
    if (!authenticatedClient?.actorId) {
      throw new AuthorizationError(401, "Unauthorized");
    }
    if (!authenticatedClient.practiceId) {
      throw new AuthorizationError(400, "Practice selection is required");
    }

    const methodName = String(input.methodName || "").trim();
    if (!methodName || !getMethod(methodName)) {
      return {
        ok: false,
        status: 404,
        error: "Unknown or disallowed API method",
        available: listMcpApiMethods().map((m) => m.name),
      };
    }

    const clinicalContext = clinicalContextFromClient(authenticatedClient);
    const mode = String(input.mode || "prepare").toLowerCase();
    const args = input.args && typeof input.args === "object" ? input.args : {};

    // Never trust client-supplied practice/patient overrides in args
    delete args.practiceId;
    delete args.practice_id;
    delete args.patientId;
    delete args.patient_id;
    delete args.actorId;

    if (mode === "prepare") {
      const prepared = await prepareMethodCall(methodName, {
        clinicalContext,
        payload: args,
        history: input.history || [],
        pool: runtime.pool,
      });
      logInfo("mcp.api.prepare", {
        methodName,
        ok: prepared.ok,
        needsInput: Boolean(prepared.needsInput),
      });
      return prepared;
    }

    if (mode === "preview") {
      const previewed = await previewMethod(methodName, {
        clinicalContext,
        payload: args,
        pool: runtime.pool,
      });
      return previewed;
    }

    if (mode === "execute") {
      const method = getMethod(methodName);
      if (method.writeCapable || method.requiresConfirm) {
        return {
          ok: false,
          status: 403,
          error:
            "Write methods cannot execute directly over MCP without the chat action gateway confirm step.",
        };
      }
      return executeMethod(methodName, {
        clinicalContext,
        payload: args,
        pool: runtime.pool,
        authToken: runtime.authToken || null,
      });
    }

    return { ok: false, status: 400, error: "mode must be prepare|preview|execute" };
  } catch (err) {
    logError("mcp.api", err, { methodName: input?.methodName });
    return {
      ok: false,
      status: err.status || 500,
      error: err.message || "API method failed",
    };
  }
}

module.exports = {
  listMcpApiMethods,
  mcpInvokeApiMethod,
};
