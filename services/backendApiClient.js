// =====================================================
// Main-backend HTTP client (chatbot / MCP → Tiamd-plus-backend)
// =====================================================
// ALL registered write methods call real backend APIs with the
// clinician Bearer token. Path/body come from method.backend.

const axios = require("axios");
const { AuthorizationError } = require("./authorizationService");

function getBackendBaseUrl() {
  const raw =
    process.env.MAIN_BACKEND_URL ||
    process.env.TIA_BACKEND_URL ||
    process.env.BACKEND_API_URL ||
    "";
  return String(raw).trim().replace(/\/+$/, "");
}

function writesViaBackend() {
  // Default ON. Unit tests can set CHATBOT_WRITE_VIA_BACKEND=0.
  return process.env.CHATBOT_WRITE_VIA_BACKEND !== "0";
}

function extractBearerToken(authHeaderOrToken) {
  if (!authHeaderOrToken) return null;
  const raw = String(authHeaderOrToken).trim();
  if (!raw) return null;
  if (/^bearer\s+/i.test(raw)) return raw.slice(7).trim();
  return raw;
}

/**
 * Normalize registry paths to Express mount paths.
 * "/patients/..." → "/api/patients/..."
 */
function normalizeApiPath(pathTemplate) {
  const p = String(pathTemplate || "").trim();
  if (!p) return p;
  if (p.startsWith("/api/")) return p;
  if (p.startsWith("/patients")) return `/api${p}`;
  if (p.startsWith("/")) return `/api${p}`;
  return `/api/${p}`;
}

/**
 * Substitute :param tokens from args. Remaining keys become JSON body
 * (unless httpMethod is GET/DELETE — then unused keys become query).
 */
function buildBackendRequest(pathTemplate, args = {}, httpMethod = "POST") {
  const used = new Set();
  const normalized = normalizeApiPath(pathTemplate);
  const path = normalized.replace(/:([A-Za-z0-9_]+)/g, (_, key) => {
    used.add(key);
    const value = args[key];
    if (value === undefined || value === null || String(value).trim() === "") {
      throw new AuthorizationError(
        400,
        `Missing path parameter "${key}" for backend ${pathTemplate}`,
      );
    }
    return encodeURIComponent(String(value));
  });

  const rest = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (used.has(key)) continue;
    if (value === undefined) continue;
    rest[key] = value;
  }

  const method = String(httpMethod || "POST").toUpperCase();
  const useQuery = method === "GET" || method === "DELETE";
  return {
    path,
    method,
    body: useQuery ? undefined : rest,
    query: useQuery ? rest : undefined,
    pathParams: Array.from(used),
  };
}

/**
 * Generic authenticated call to main-backend.
 *
 * @param {{ authToken: string, method: string, path: string, body?: object, query?: object }} opts
 */
async function invokeBackendRequest({
  authToken,
  method = "POST",
  path,
  body = undefined,
  query = undefined,
} = {}) {
  const base = getBackendBaseUrl();
  if (!base) {
    throw new AuthorizationError(
      500,
      "MAIN_BACKEND_URL is not configured on the chatbot service",
    );
  }
  const token = extractBearerToken(authToken);
  if (!token) {
    throw new AuthorizationError(
      401,
      "Auth token required to call main-backend API",
    );
  }
  if (!path) {
    throw new AuthorizationError(400, "Backend path is required");
  }

  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const httpMethod = String(method || "POST").toUpperCase();

  try {
    const response = await axios.request({
      url,
      method: httpMethod,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      data: body,
      params: query,
      timeout: Number(process.env.BACKEND_API_TIMEOUT_MS) || 20000,
      validateStatus: () => true,
    });

    if (response.status >= 200 && response.status < 300) {
      return {
        ok: true,
        status: response.status,
        data: response.data,
        message:
          response.data?.message ||
          `Backend ${httpMethod} ${path} succeeded`,
        via: "backend_api",
      };
    }

    const msg =
      response.data?.message ||
      response.data?.error ||
      `Backend API failed (${response.status}) ${httpMethod} ${path}`;
    const err = new AuthorizationError(
      response.status >= 400 && response.status < 600 ? response.status : 502,
      msg,
    );
    err.backendStatus = response.status;
    err.backendBody = response.data;
    throw err;
  } catch (err) {
    if (err instanceof AuthorizationError) throw err;
    throw new AuthorizationError(
      502,
      err?.message || "Backend API request failed",
    );
  }
}

/**
 * Invoke from a registered method.backend descriptor + payload args.
 * @param {{ method: string, path: string, body?: object }} backend
 * @param {object} args - validated payload (path + body keys)
 * @param {string} authToken
 */
async function invokeRegisteredBackendMethod(backend, args, authToken) {
  if (!backend?.method || !backend?.path) {
    throw new AuthorizationError(
      500,
      "API method is missing backend.method / backend.path",
    );
  }

  // Optional explicit body key allow-list from registry
  let payload = { ...(args || {}) };
  if (backend.body && typeof backend.body === "object") {
    const allowedBody = new Set(Object.keys(backend.body));
    const pathKeys = new Set(
      [...String(backend.path).matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]),
    );
    const filtered = {};
    for (const [k, v] of Object.entries(payload)) {
      if (pathKeys.has(k) || allowedBody.has(k)) filtered[k] = v;
    }
    payload = filtered;
  }

  const built = buildBackendRequest(backend.path, payload, backend.method);
  return invokeBackendRequest({
    authToken,
    method: built.method,
    path: built.path,
    body: built.body,
    query: built.query,
  });
}

/** @deprecated prefer invokeRegisteredBackendMethod — kept for callers */
async function patchEncounterSeenStatus({
  authToken,
  encounterId,
  seen,
  role = undefined,
} = {}) {
  const args = { encounterId, seen };
  if (role != null && String(role).trim() !== "") args.role = role;
  return invokeRegisteredBackendMethod(
    {
      method: "PATCH",
      path: "/patients/encounters/:encounterId/seen",
      body: { seen: "boolean", role: "string?" },
    },
    args,
    authToken,
  );
}

module.exports = {
  getBackendBaseUrl,
  writesViaBackend,
  extractBearerToken,
  normalizeApiPath,
  buildBackendRequest,
  invokeBackendRequest,
  invokeRegisteredBackendMethod,
  patchEncounterSeenStatus,
};
