// =====================================================
// BACKEND API METHOD REGISTRY
// =====================================================
// Register chatbot/MCP methods that mirror main-backend APIs.
// Missing required payload keys → ask the clinician (no silent call).
// Adding a method = registerMethod({...}) in methods/*.js

const { AuthorizationError } = require("../authorizationService");
const { hasAuthorizedPatientScope } = require("../clinicalContextService");
const { logInfo, logError } = require("../../utils/safeLog");

/** @type {Map<string, object>} */
const registry = new Map();

class MethodValidationError extends Error {
  constructor(message, missing = []) {
    super(message);
    this.name = "MethodValidationError";
    this.missing = missing;
    this.status = 400;
  }
}

function registerMethod(method) {
  if (!method?.name || typeof method.name !== "string") {
    throw new Error("API method name is required");
  }
  if (registry.has(method.name)) {
    throw new Error(`Duplicate API method: ${method.name}`);
  }
  if (!method.payloadSchema || typeof method.payloadSchema !== "object") {
    throw new Error(`API method ${method.name} missing payloadSchema`);
  }
  const writeCapable = Boolean(method.writeCapable || method.requiresConfirm);
  if (writeCapable && (!method.backend?.method || !method.backend?.path)) {
    throw new Error(
      `Write API method ${method.name} must declare backend.method and backend.path`,
    );
  }
  // execute() required only as offline/local fallback (CHATBOT_WRITE_VIA_BACKEND=0)
  if (typeof method.execute !== "function" && !writeCapable) {
    throw new Error(`API method ${method.name} missing execute()`);
  }
  let toStore = { ...method };
  if (typeof method.execute !== "function" && writeCapable) {
    const name = method.name;
    toStore = {
      ...method,
      async execute() {
        throw new Error(
          `${name}: CHATBOT_WRITE_VIA_BACKEND=0 but no local execute() implemented`,
        );
      },
    };
  }
  registry.set(toStore.name, Object.freeze(toStore));
  return toStore.name;
}

function getMethod(name) {
  return registry.get(name) || null;
}

function listMethods() {
  return Array.from(registry.values());
}

function clearMethodsForTests() {
  registry.clear();
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === "";
}

/**
 * Validate payload against method.payloadSchema.
 * @returns {{ ok: true, payload } | { ok: false, missing: Array<{key, ask}> }}
 */
function validateMethodPayload(method, rawPayload = {}) {
  const schema = method.payloadSchema || {};
  const properties = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const payload = { ...(rawPayload || {}) };
  const missing = [];

  for (const key of required) {
    if (isBlank(payload[key])) {
      const prop = properties[key] || {};
      missing.push({
        key,
        ask:
          prop.ask ||
          `Please provide "${key}" to continue this ${method.name} request.`,
      });
    }
  }

  // Type coercion for known primitives
  for (const [key, prop] of Object.entries(properties)) {
    if (isBlank(payload[key])) continue;
    if (prop.type === "boolean") {
      if (typeof payload[key] === "string") {
        const t = payload[key].trim().toLowerCase();
        if (["true", "yes", "1", "seen"].includes(t)) payload[key] = true;
        else if (["false", "no", "0", "unseen"].includes(t)) payload[key] = false;
      }
      if (typeof payload[key] !== "boolean") {
        missing.push({
          key,
          ask: prop.ask || `"${key}" must be true or false.`,
        });
      }
    }
    if (prop.type === "uuid") {
      const v = String(payload[key]);
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          v,
        )
      ) {
        missing.push({
          key,
          ask: prop.ask || `"${key}" must be a valid encounter/record UUID.`,
        });
      }
    }
  }

  if (missing.length) {
    return { ok: false, missing, payload };
  }
  return { ok: true, payload };
}

function formatMissingQuestions(method, missing) {
  const lines = [
    `I can run **${method.title || method.name}** (backend: ${method.backend?.method || "?"} ${method.backend?.path || ""}).`,
    "I still need:",
    ...missing.map((m, i) => `${i + 1}. ${m.ask}`),
    "No API call was made yet.",
  ];
  return lines.join("\n");
}

function assertMethodScope(method, clinicalContext) {
  if (!clinicalContext?.actorId) {
    throw new AuthorizationError(401, "Unauthorized");
  }
  if (method.requiresPractice && !clinicalContext.practiceId) {
    throw new AuthorizationError(400, "Practice selection is required");
  }
  if (method.requiresPatient && !hasAuthorizedPatientScope(clinicalContext)) {
    throw new AuthorizationError(403, "Access denied");
  }
}

/**
 * Prepare a method call: resolve + validate. Does not execute.
 */
async function prepareMethodCall(methodName, {
  clinicalContext,
  payload = {},
  history = [],
  pool = null,
  collectionRef = null,
} = {}) {
  const method = getMethod(methodName);
  if (!method) {
    return {
      ok: false,
      status: 404,
      error: `Unknown API method: ${methodName}`,
    };
  }

  assertMethodScope(method, clinicalContext);

  let resolved = { ...payload };
  if (typeof method.resolvePayload === "function") {
    resolved = await method.resolvePayload({
      payload: resolved,
      clinicalContext,
      history,
      pool,
      collectionRef,
    });
  }

  const clarificationAsk = resolved?._clarificationAsk
    ? String(resolved._clarificationAsk)
    : null;
  if (resolved && Object.prototype.hasOwnProperty.call(resolved, "_clarificationAsk")) {
    delete resolved._clarificationAsk;
  }

  const validated = validateMethodPayload(method, resolved);
  if (!validated.ok) {
    const missing = clarificationAsk
      ? validated.missing.map((m, i) =>
          i === 0 ? { ...m, ask: clarificationAsk } : m,
        )
      : validated.missing;
    return {
      ok: false,
      needsInput: true,
      method: method.name,
      missing,
      message: clarificationAsk
        ? [
            `I can run **${method.title || method.name}** (backend: ${method.backend?.method || "?"} ${method.backend?.path || ""}).`,
            clarificationAsk,
            "No API call was made yet.",
          ].join("\n")
        : formatMissingQuestions(method, missing),
      backend: method.backend || null,
    };
  }

  return {
    ok: true,
    method: method.name,
    payload: validated.payload,
    requiresConfirm: Boolean(method.requiresConfirm || method.writeCapable),
    backend: method.backend || null,
  };
}

/**
 * Execute a prepared method (after validation / confirm).
 * Default for writes: HTTP to main-backend using method.backend + authToken.
 * method.execute is local fallback when CHATBOT_WRITE_VIA_BACKEND=0.
 */
async function executeMethod(methodName, {
  clinicalContext,
  payload,
  pool,
  authToken = null,
} = {}) {
  const method = getMethod(methodName);
  if (!method) {
    throw new AuthorizationError(404, `Unknown API method: ${methodName}`);
  }
  assertMethodScope(method, clinicalContext);

  const validated = validateMethodPayload(method, payload);
  if (!validated.ok) {
    throw new MethodValidationError(
      formatMissingQuestions(method, validated.missing),
      validated.missing,
    );
  }

  const started = Date.now();
  try {
    const {
      writesViaBackend,
      invokeRegisteredBackendMethod,
    } = require("../backendApiClient");

    let result;
    const useBackendHttp =
      writesViaBackend() &&
      method.backend?.method &&
      method.backend?.path;

    if (useBackendHttp) {
      if (typeof method.beforeBackendExecute === "function") {
        await method.beforeBackendExecute({
          args: validated.payload,
          clinicalContext,
          pool,
          authToken,
        });
      }
      const resolvedBackend =
        typeof method.resolveBackend === "function"
          ? method.resolveBackend(validated.payload) || method.backend
          : method.backend;
      const api = await invokeRegisteredBackendMethod(
        resolvedBackend,
        validated.payload,
        authToken,
      );
      if (typeof method.afterBackendExecute === "function") {
        result = await method.afterBackendExecute({
          args: validated.payload,
          clinicalContext,
          pool,
          api,
          authToken,
        });
      } else {
        result = {
          ok: true,
          via: "backend_api",
          message: api.message,
          backend: api.data || null,
          ...validated.payload,
        };
      }
    } else {
      if (typeof method.execute !== "function") {
        throw new AuthorizationError(
          500,
          `API method ${methodName} has no execute() and backend HTTP is disabled`,
        );
      }
      result = await method.execute({
        args: validated.payload,
        clinicalContext,
        pool,
        authToken,
      });
    }

    logInfo("apiMethod.execute", {
      method: methodName,
      ok: true,
      via: useBackendHttp ? "backend_api" : "local_execute",
      durationMs: Date.now() - started,
      backend: method.backend?.path || null,
    });
    return {
      ok: true,
      method: methodName,
      result,
      durationMs: Date.now() - started,
      via: useBackendHttp ? "backend_api" : "local_execute",
    };
  } catch (err) {
    logError("apiMethod.execute", err, { method: methodName });
    throw err;
  }
}

/**
 * Preview helper when method defines preview().
 */
async function previewMethod(methodName, {
  clinicalContext,
  payload,
  pool,
  authToken = null,
  history = [],
} = {}) {
  const prepared = await prepareMethodCall(methodName, {
    clinicalContext,
    payload,
    history:
      Array.isArray(history) && history.length
        ? history
        : Array.isArray(payload?.history)
          ? payload.history
          : [],
    pool,
  });
  if (!prepared.ok) return prepared;

  const method = getMethod(methodName);
  if (typeof method.preview === "function") {
    const preview = await method.preview({
      args: prepared.payload,
      clinicalContext,
      pool,
      authToken,
      history: prepared.payload?.history || history || [],
    });
    return { ok: true, ...prepared, preview };
  }
  return {
    ok: true,
    ...prepared,
    preview: {
      previewText: `Ready to call ${method.backend?.method} ${method.backend?.path} with payload ${JSON.stringify(prepared.payload)}. Reply "confirm" to proceed.`,
    },
  };
}

module.exports = {
  registerMethod,
  getMethod,
  listMethods,
  clearMethodsForTests,
  validateMethodPayload,
  formatMissingQuestions,
  prepareMethodCall,
  executeMethod,
  previewMethod,
  MethodValidationError,
};
