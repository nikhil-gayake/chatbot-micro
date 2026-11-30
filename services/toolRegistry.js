// =====================================================
// READ-ONLY TOOL REGISTRY
// =====================================================
// Central registration + execution for Gemini-callable tools.
// Gemini never touches SQL/Redis; backend validates and executes.

const { AuthorizationError } = require("./authorizationService");
const {
  hasAuthorizedPatientScope,
} = require("./clinicalContextService");
const { logInfo, logError } = require("../utils/safeLog");

const MAX_TOOL_ROUNDS = 3;
const MAX_TOOL_CALLS = 5;

/** @type {Map<string, object>} */
const registry = new Map();

class ToolExecutionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "ToolExecutionError";
    this.status = status;
  }
}

function assertReadOnly(tool) {
  if (!tool || tool.riskLevel !== "R0" || tool.writeCapable) {
    throw new ToolExecutionError("Only read-only tools are allowed", 403);
  }
}

/**
 * Register a tool. Rejects duplicates and non-R0 tools.
 */
function registerTool(tool) {
  if (!tool?.name || typeof tool.name !== "string") {
    throw new Error("Tool name is required");
  }
  if (registry.has(tool.name)) {
    throw new Error(`Duplicate tool registration: ${tool.name}`);
  }
  if (typeof tool.execute !== "function") {
    throw new Error(`Tool ${tool.name} missing execute()`);
  }
  if (tool.riskLevel !== "R0" || tool.writeCapable === true) {
    throw new Error(`Tool ${tool.name} is not read-only`);
  }
  if (!tool.parametersJsonSchema && !tool.parameters) {
    throw new Error(`Tool ${tool.name} missing parameter schema`);
  }

  registry.set(tool.name, Object.freeze({ ...tool }));
  return tool.name;
}

function getTool(name) {
  return registry.get(name) || null;
}

function listTools() {
  return Array.from(registry.values());
}

function clearRegistryForTests() {
  registry.clear();
}

/**
 * Gemini functionDeclarations from registered tools.
 */
function getGeminiFunctionDeclarations() {
  return listTools().map((tool) => ({
    name: tool.name,
    description: tool.description || tool.name,
    parametersJsonSchema: tool.parametersJsonSchema || {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  }));
}

function validateArgsAgainstSchema(args, schema) {
  const input = args && typeof args === "object" ? args : {};
  if (schema?.additionalProperties === false) {
    const allowed = new Set(Object.keys(schema.properties || {}));
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) {
        throw new ToolExecutionError(`Unexpected argument: ${key}`);
      }
    }
  }
  for (const req of schema?.required || []) {
    if (input[req] === undefined || input[req] === null) {
      throw new ToolExecutionError(`Missing required argument: ${req}`);
    }
  }
  return input;
}

/**
 * Strip Gemini-supplied identity/scope fields — never trusted.
 */
function stripUntrustedScopeArgs(args) {
  const clean = { ...(args || {}) };
  delete clean.patientId;
  delete clean.patient_id;
  delete clean.practiceId;
  delete clean.practice_id;
  delete clean.actorId;
  delete clean.userId;
  delete clean.epoch;
  delete clean.contextEpoch;
  return clean;
}

function requireToolContext(clinicalContext, tool) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (tool.requiresPractice && !clinicalContext.practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }
  if (tool.requiresPatient && !hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

/**
 * Execute a registered tool under trusted ClinicalContext.
 * @returns {Promise<{ ok: boolean, toolName: string, durationMs: number, result?: any, error?: string }>}
 */
async function executeTool(toolName, rawArgs, runtime = {}) {
  const started = Date.now();
  const {
    clinicalContext,
    pool,
    authorizedPatientData = null,
    expectedEpoch = null,
    assertContextActive = null,
  } = runtime;

  try {
    const tool = getTool(toolName);
    if (!tool) {
      throw new ToolExecutionError(`Unknown tool: ${toolName}`, 404);
    }
    assertReadOnly(tool);
    requireToolContext(clinicalContext, tool);

    if (typeof assertContextActive === "function") {
      const guard = await assertContextActive(expectedEpoch);
      if (!guard?.ok) {
        throw new ToolExecutionError(
          "Clinical context epoch mismatch",
          409,
        );
      }
    }

    const args = validateArgsAgainstSchema(
      stripUntrustedScopeArgs(rawArgs),
      tool.parametersJsonSchema || tool.parameters,
    );

    if (typeof tool.validate === "function") {
      tool.validate(args, clinicalContext);
    }

    const result = await tool.execute({
      args,
      clinicalContext,
      pool,
      authorizedPatientData,
      expectedEpoch,
    });

    // Re-check epoch after execution so stale requests never receive results
    if (typeof assertContextActive === "function") {
      const guard = await assertContextActive(expectedEpoch);
      if (!guard?.ok) {
        throw new ToolExecutionError(
          "Clinical context changed during tool execution",
          409,
        );
      }
    }

    const durationMs = Date.now() - started;
    logInfo("tool.execute", {
      toolName,
      durationMs,
      ok: true,
    });

    return { ok: true, toolName, durationMs, result };
  } catch (err) {
    const durationMs = Date.now() - started;
    logError("tool.execute", err, { toolName, durationMs, ok: false });
    return {
      ok: false,
      toolName,
      durationMs,
      error: err.message || "Tool execution failed",
      status: err.status || 500,
    };
  }
}

module.exports = {
  MAX_TOOL_ROUNDS,
  MAX_TOOL_CALLS,
  ToolExecutionError,
  registerTool,
  getTool,
  listTools,
  clearRegistryForTests,
  getGeminiFunctionDeclarations,
  executeTool,
  stripUntrustedScopeArgs,
  validateArgsAgainstSchema,
};
