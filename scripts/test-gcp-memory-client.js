"use strict";

const assert = require("assert");
const { createGcpAgentMemoryClient, makeConfig, memoryScope } = require("../services/memory/gcpAgentMemoryClient");
const {
  createGcpAgentMemoryService,
  doctorKey,
  normalizeDoctorPreferences,
  preferenceFacts,
  preferencesFromMemories,
  preferencesInstruction,
} = require("../services/memory/gcpAgentMemoryService");

const env = {
  AGENT_APP_NAME: "synthetic-agent",
  PROJECT_ID: "synthetic-project",
  AGENT_MEMORY_BANK_ID: "222333444",
  AGENT_MEMORY_BANK_NAME: "Synthetic bank",
  AGENT_MEMORY_LOCATION: "us-central1",
  AGENT_SESSIONS_RUNTIME_ID: "111222333",
  AGENT_SESSIONS_LOCATION: "us-central1",
  SESSION_MEMORY_ENABLED: "true",
  LONG_TERM_MEMORY_ENABLED: "true",
  MEMORY_AUTO_WRITE_ENABLED: "true",
};

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => data == null ? "" : JSON.stringify(data) };
}

async function main() {
  assert.deepStrictEqual(memoryScope("hashed-doctor", "preference"), { doctor_id: "hashed-doctor", category: "preference" });
  assert.throws(() => memoryScope("hashed-doctor", "doctor"), /preference/);
  assert.deepStrictEqual(makeConfig({ ...env, SESSION_MEMORY_ENABLED: "false" }).sessionsEnabled, false);

  const calls = [];
  const client = createGcpAgentMemoryClient({
    env,
    getAccessToken: async () => "synthetic-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.includes(":retrieve")) return response({ retrievedMemories: [{ memory: { fact: "Prefers brief responses." } }] });
      return response({ name: "synthetic-operation" });
    },
  });

  await client.createSession({ doctorId: "doctor-17" });
  assert.match(calls[0].url, /reasoningEngines\/111222333\/sessions$/);
  assert.deepStrictEqual(JSON.parse(calls[0].options.body), { userId: "doctor-17" });
  await client.createSession({ doctorId: "doctor-17", sessionId: "tia-session-1" });
  assert.match(calls[1].url, /sessions\?sessionId=tia-session-1$/);
  assert.deepStrictEqual(JSON.parse(calls[1].options.body), { userId: "doctor-17" });

  const memories = await client.retrieveMemories({ doctorId: "hashed-doctor", category: "preference" });
  assert.deepStrictEqual(memories, [{ memory: { fact: "Prefers brief responses." } }]);
  assert.match(calls[2].url, /reasoningEngines\/222333444\/memories:retrieve$/);
  assert.deepStrictEqual(JSON.parse(calls[2].options.body).scope, { doctor_id: "hashed-doctor", category: "preference" });

  await client.generateMemories({ doctorId: "hashed-doctor", category: "preference", facts: ["Prefers brief responses."] });
  assert.match(calls[3].url, /reasoningEngines\/222333444\/memories:generate$/);
  const generated = JSON.parse(calls[3].options.body);
  assert.deepStrictEqual(generated.scope, { doctor_id: "hashed-doctor", category: "preference" });
  assert.deepStrictEqual(generated.directMemoriesSource.directMemories, [{ fact: "Prefers brief responses." }]);
  await assert.rejects(client.generateMemories({ doctorId: "hashed-doctor", category: "preference", facts: ["Patient has diabetes"] }), /allowlisted/);

  const disabled = createGcpAgentMemoryClient({
    env: { ...env, SESSION_MEMORY_ENABLED: "false", LONG_TERM_MEMORY_ENABLED: "false" },
    getAccessToken: async () => "unused",
    fetchImpl: async () => { throw new Error("disabled client must not issue requests"); },
  });
  assert.strictEqual(await disabled.createSession({ doctorId: "doctor-17" }), null);
  assert.deepStrictEqual(await disabled.retrieveMemories({ doctorId: "doctor-17", category: "doctor" }), []);

  const noAutoWrite = createGcpAgentMemoryClient({
    env: { ...env, MEMORY_AUTO_WRITE_ENABLED: "false" },
    getAccessToken: async () => "unused",
    fetchImpl: async () => { throw new Error("auto-write disabled client must not issue requests"); },
  });
  assert.strictEqual(await noAutoWrite.generateMemories({ doctorId: "doctor-17", category: "doctor", facts: ["Uses calendar blocks"] }), null);

  assert.deepStrictEqual(normalizeDoctorPreferences({ responseFormat: "bullets", tone: "warm" }), { responseFormat: "bullets", tone: "warm" });
  assert.deepStrictEqual(preferenceFacts({ responseFormat: "bullets", responseLength: "brief" }), ["Prefers responses formatted as bullet points.", "Prefers brief responses."]);
  assert.throws(() => normalizeDoctorPreferences({ notes: "Patient prefers..." }), /Unsupported preference/);
  assert.throws(() => normalizeDoctorPreferences({ tone: "clinical details" }), /Unsupported preference value/);
  assert.notStrictEqual(doctorKey("doctor-a"), doctorKey("doctor-b"));
  assert.deepStrictEqual(preferencesFromMemories([
    { memory: { fact: "Prefers responses formatted as bullet points." } },
    { memory: { fact: "Patient has diabetes." } },
  ]), { responseFormat: "bullets" });
  assert.deepStrictEqual(preferencesFromMemories([
    { memory: { fact: "Prefers responses formatted as bullet points.", updateTime: "2026-01-01T00:00:00Z" } },
    { memory: { fact: "Prefers responses formatted as short paragraphs.", updateTime: "2026-02-01T00:00:00Z" } },
  ]), { responseFormat: "paragraphs" });
  assert.match(preferencesInstruction({ responseFormat: "bullets" }), /formatting only/);

  const serviceCalls = [];
  const mockApi = {
    config: { appName: "Tia", sessionsEnabled: true, longTermEnabled: true, autoWriteEnabled: true },
    sessionName: (sessionId) => `projects/synthetic-project/locations/us-central1/reasoningEngines/111222333/sessions/${sessionId}`,
    createSession: async (args) => {
      serviceCalls.push(["create", args]);
      return { name: "synthetic-session-operation" };
    },
    generateMemories: async (args) => {
      serviceCalls.push(["generate", args]);
      return { name: "synthetic-operation", done: true };
    },
    retrieveMemories: async (args) => {
      serviceCalls.push(["retrieve", args]);
      return [{ memory: { fact: "Prefers brief responses." } }];
    },
  };
  const service = createGcpAgentMemoryService({ env, client: mockApi });
  const cloudName = await service.createSession({ userId: "doctor-17", localSessionId: "00000000-0000-0000-0000-000000000001" });
  assert.match(cloudName, /sessions\/tia-00000000-0000-0000-0000-000000000001$/);
  assert.strictEqual(serviceCalls[0][1].doctorId, doctorKey("doctor-17", "Tia"));
  assert.deepStrictEqual(await service.getDoctorPreferences("doctor-17"), { responseLength: "brief" });
  const saved = await service.saveDoctorPreferences({ userId: "doctor-17", preferences: { responseFormat: "bullets" } });
  assert.strictEqual(saved.saved, true);
  assert.strictEqual(saved.accepted, true);
  assert.strictEqual(serviceCalls.at(-1)[0], "generate");

  console.log("PASS | GCP Agent memory client synthetic contract checks");
}

main().catch((error) => {
  console.error(`FAIL | ${error.message}`);
  process.exitCode = 1;
});
