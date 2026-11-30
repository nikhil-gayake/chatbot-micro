"use strict";

const API_VERSION = "v1beta1";
const API_SUFFIX = "aiplatform.googleapis.com";
const SAFE_CATEGORIES = new Set(["preference"]);
const SAFE_PREFERENCE_FACTS = new Set([
  "Prefers responses formatted as bullet points.",
  "Prefers responses formatted as short paragraphs.",
  "Prefers brief responses.",
  "Prefers standard-length responses.",
  "Prefers detailed responses.",
  "Prefers a formal tone.",
  "Prefers a warm, professional tone.",
  "Prefers a direct, concise tone.",
]);

function enabled(value) {
  return String(value || "").trim().toLowerCase() === "true";
}

function required(value, name) {
  if (!value || !String(value).trim()) throw new Error(`${name} is required`);
  return String(value).trim();
}

function resourceId(value, name) {
  const id = required(value, name);
  if (id.includes("/") || id.includes("?")) throw new Error(`${name} must be a resource ID`);
  return encodeURIComponent(id);
}

function makeConfig(env = process.env) {
  return {
    appName: env.AGENT_APP_NAME || "",
    projectId: env.PROJECT_ID || "",
    runtimeId: env.AGENT_SESSIONS_RUNTIME_ID || "",
    runtimeLocation: env.AGENT_SESSIONS_LOCATION || "",
    memoryBankId: env.AGENT_MEMORY_BANK_ID || "",
    memoryBankName: env.AGENT_MEMORY_BANK_NAME || "",
    memoryLocation: env.AGENT_MEMORY_LOCATION || "",
    sessionsEnabled: enabled(env.SESSION_MEMORY_ENABLED),
    longTermEnabled: enabled(env.LONG_TERM_MEMORY_ENABLED),
    autoWriteEnabled: enabled(env.MEMORY_AUTO_WRITE_ENABLED),
  };
}

function createGcpAgentMemoryClient({ env = process.env, getAccessToken, fetchImpl = globalThis.fetch } = {}) {
  const config = makeConfig(env);
  if (typeof getAccessToken !== "function") throw new Error("getAccessToken callback is required");
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available");

  function endpoint(location, path) {
    const project = encodeURIComponent(required(config.projectId, "PROJECT_ID"));
    const region = required(location, "location");
    return `https://${region}-${API_SUFFIX}/${API_VERSION}/projects/${project}/locations/${encodeURIComponent(region)}/${path}`;
  }

  async function request(url, { method = "GET", body } = {}) {
    const token = required(await getAccessToken(), "Google access token");
    const response = await fetchImpl(url, {
      method,
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await response.text();
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch { data = raw; }
    }
    if (!response.ok) {
      const error = new Error(`Agent Platform request failed (${response.status})`);
      error.status = response.status;
      error.details = data;
      throw error;
    }
    return data;
  }

  function runtimePath(sessionId = "") {
    const runtime = resourceId(config.runtimeId, "AGENT_SESSIONS_RUNTIME_ID");
    return `reasoningEngines/${runtime}/sessions${sessionId ? `/${resourceId(sessionId, "sessionId")}` : ""}`;
  }

  function memoryPath(suffix = "") {
    const bank = resourceId(config.memoryBankId, "AGENT_MEMORY_BANK_ID");
    // Current Memory Bank REST methods use a reasoningEngine parent resource.
    return `reasoningEngines/${bank}/memories${suffix}`;
  }

  function memoryScope(doctorId, category) {
    if (!SAFE_CATEGORIES.has(category)) throw new Error("Only preference memories can be read or written");
    return { doctor_id: required(doctorId, "doctorId"), category };
  }

  return {
    config: Object.freeze({ ...config }),
    memoryScope,

    sessionName(sessionId) {
      const project = encodeURIComponent(required(config.projectId, "PROJECT_ID"));
      const location = encodeURIComponent(required(config.runtimeLocation, "AGENT_SESSIONS_LOCATION"));
      return `projects/${project}/locations/${location}/${runtimePath(sessionId)}`;
    },

    async createSession({ doctorId, sessionId } = {}) {
      if (!config.sessionsEnabled) return null;
      const body = { userId: required(doctorId, "doctorId") };
      const baseUrl = endpoint(config.runtimeLocation, runtimePath());
      const url = sessionId
        ? `${baseUrl}?sessionId=${resourceId(sessionId, "sessionId")}`
        : baseUrl;
      return request(url, { method: "POST", body });
    },

    async retrieveMemories({ doctorId, category } = {}) {
      if (!config.longTermEnabled) return [];
      const scope = memoryScope(doctorId, category);
      const result = await request(endpoint(config.memoryLocation, `${memoryPath(":retrieve")}`), {
        method: "POST", body: { scope },
      });
      return result?.retrievedMemories || [];
    },

    async generateMemories({ doctorId, category, facts } = {}) {
      if (!config.longTermEnabled || !config.autoWriteEnabled) return null;
      const scope = memoryScope(doctorId, category);
      const cleanFacts = Array.isArray(facts) ? facts : [];
      if (cleanFacts.length < 1 || cleanFacts.length > 5) throw new Error("Provide 1 to 5 pre-filtered memory facts");
      if (cleanFacts.some((fact) => !SAFE_PREFERENCE_FACTS.has(fact))) {
        throw new Error("Only allowlisted doctor preferences can be written");
      }
      const directMemories = cleanFacts.map((fact) => ({ fact: required(fact, "fact") }));
      const body = { directMemoriesSource: { directMemories }, scope };
      return request(endpoint(config.memoryLocation, `${memoryPath(":generate")}`), { method: "POST", body });
    },
  };
}

module.exports = { createGcpAgentMemoryClient, makeConfig, memoryScope: (doctorId, category) => ({ doctor_id: required(doctorId, "doctorId"), category: SAFE_CATEGORIES.has(category) ? category : (() => { throw new Error("Only preference memories can be read or written"); })() }) };
