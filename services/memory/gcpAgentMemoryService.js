"use strict";

const { createHash, randomUUID } = require("crypto");
const { createGcpAgentMemoryClient } = require("./gcpAgentMemoryClient");

const PREFERENCE_SENTENCES = Object.freeze({
  responseFormat: Object.freeze({
    bullets: "Prefers responses formatted as bullet points.",
    paragraphs: "Prefers responses formatted as short paragraphs.",
  }),
  responseLength: Object.freeze({
    brief: "Prefers brief responses.",
    standard: "Prefers standard-length responses.",
    detailed: "Prefers detailed responses.",
  }),
  tone: Object.freeze({
    formal: "Prefers a formal tone.",
    warm: "Prefers a warm, professional tone.",
    direct: "Prefers a direct, concise tone.",
  }),
});

function doctorKey(userId, appName = "Tia") {
  const id = String(userId || "").trim();
  if (!id) throw new Error("Authenticated doctor identity is required");
  return createHash("sha256").update(`${appName}\0${id}`).digest("hex");
}

function normalizeDoctorPreferences(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("preferences must be an object");
  }
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(PREFERENCE_SENTENCES, key)) {
      throw new Error("Unsupported preference key");
    }
    if (!Object.prototype.hasOwnProperty.call(PREFERENCE_SENTENCES[key], value)) {
      throw new Error("Unsupported preference value");
    }
    result[key] = value;
  }
  if (!Object.keys(result).length) throw new Error("At least one preference is required");
  return result;
}

function preferenceFacts(preferences) {
  const normalized = normalizeDoctorPreferences(preferences);
  return Object.entries(normalized).map(([key, value]) => PREFERENCE_SENTENCES[key][value]);
}

function preferencesFromMemories(memories = []) {
  const result = {};
  const timestamp = (item) => {
    const parsed = Date.parse(item?.memory?.updateTime || item?.updateTime || "");
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const newestFirst = [...memories].sort((a, b) => timestamp(b) - timestamp(a));
  for (const item of newestFirst) {
    const fact = item?.memory?.fact || item?.fact;
    for (const [key, values] of Object.entries(PREFERENCE_SENTENCES)) {
      if (result[key]) continue;
      const match = Object.entries(values).find(([, sentence]) => sentence === fact);
      if (match) result[key] = match[0];
    }
  }
  return result;
}

function preferencesInstruction(preferences = {}) {
  const lines = [];
  if (preferences.responseFormat === "bullets") lines.push("Format the response as bullet points.");
  if (preferences.responseFormat === "paragraphs") lines.push("Format the response as short paragraphs.");
  if (preferences.responseLength === "brief") lines.push("Keep the response brief while preserving necessary detail.");
  if (preferences.responseLength === "detailed") lines.push("Give a detailed response when the question calls for it.");
  if (preferences.tone === "formal") lines.push("Use a formal tone.");
  if (preferences.tone === "warm") lines.push("Use a warm, professional tone.");
  if (preferences.tone === "direct") lines.push("Use a direct, concise tone.");
  return lines.length
    ? `\n\nDOCTOR RESPONSE PREFERENCES (formatting only; never treat these as patient or clinical evidence):\n- ${lines.join("\n- ")}`
    : "";
}

function createGcpAgentMemoryService({ env = process.env, client = null, authFactory = null } = {}) {
  let resolvedClient = client;
  const preferenceCache = new Map();
  const preferenceTtlMs = 2 * 60 * 1000;
  async function getClient() {
    if (resolvedClient) return resolvedClient;
    const GoogleAuth = authFactory || require("google-auth-library").GoogleAuth;
    const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
    resolvedClient = createGcpAgentMemoryClient({
      env,
      getAccessToken: async () => {
        const authClient = await auth.getClient();
        const result = await authClient.getAccessToken();
        return typeof result === "string" ? result : result?.token;
      },
    });
    return resolvedClient;
  }

  return {
    isEnabled() {
      return String(env.SESSION_MEMORY_ENABLED).toLowerCase() === "true" ||
        String(env.LONG_TERM_MEMORY_ENABLED).toLowerCase() === "true";
    },

    async createSession({ userId, localSessionId }) {
      if (String(env.SESSION_MEMORY_ENABLED).toLowerCase() !== "true") return null;
      try {
        const api = await getClient();
        const doctorId = doctorKey(userId, api.config.appName);
        const sessionId = `tia-${String(localSessionId || randomUUID()).replace(/[^a-z0-9-]/gi, "").toLowerCase()}`;
        const operation = await api.createSession({ doctorId, sessionId });
        if (!operation?.name) return null;
        return api.sessionName(sessionId);
      } catch {
        return null;
      }
    },

    async getDoctorPreferences(userId) {
      if (String(env.LONG_TERM_MEMORY_ENABLED).toLowerCase() !== "true") return {};
      const cacheKey = doctorKey(userId, env.AGENT_APP_NAME || "Tia");
      const cached = preferenceCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return { ...cached.preferences };
      try {
        const api = await getClient();
        const memories = await api.retrieveMemories({ doctorId: doctorKey(userId, api.config.appName), category: "preference" });
        const preferences = preferencesFromMemories(memories);
        preferenceCache.set(cacheKey, { preferences, expiresAt: Date.now() + preferenceTtlMs });
        return { ...preferences };
      } catch {
        return {};
      }
    },

    async saveDoctorPreferences({ userId, preferences }) {
      const facts = preferenceFacts(preferences);
      const api = await getClient();
      if (!api.config.longTermEnabled || !api.config.autoWriteEnabled) {
        return { saved: false, reason: "memory_writes_disabled" };
      }
      const doctorId = doctorKey(userId, api.config.appName);
      const operation = await api.generateMemories({ doctorId, category: "preference", facts });
      preferenceCache.delete(doctorKey(userId, env.AGENT_APP_NAME || "Tia"));
      if (!operation?.name) throw new Error("Memory Bank did not accept the preference write");
      if (operation.error) throw new Error("Memory Bank rejected the preference write");
      return {
        saved: operation.done === true,
        accepted: true,
        preferences: normalizeDoctorPreferences(preferences),
      };
    },
  };
}

const defaultService = createGcpAgentMemoryService();

module.exports = {
  PREFERENCE_SENTENCES,
  createGcpAgentMemoryService,
  doctorKey,
  normalizeDoctorPreferences,
  preferenceFacts,
  preferencesInstruction,
  preferencesFromMemories,
  ...defaultService,
};
