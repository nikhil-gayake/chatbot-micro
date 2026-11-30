/**
 * Slice 02 Task 2.1 — Epoch-scoped conversation history
 *
 * Usage:
 *   node scripts/apply-migrations.js
 *   node scripts/test-session-history-epoch.js
 */

require("dotenv").config();

const { randomUUID } = require("crypto");
const { applyMigrations } = require("./apply-migrations");

const {
  filterHistoryByEpoch,
  buildActiveEpochPromptHistory,
  createHistoryTurn,
  mapDbMessageToHistoryTurn,
  readMessageEpoch,
} = require("../utils/conversationHistory");

const {
  createSession,
  getOwnedSession,
  updateOwnedSession,
  deleteSession,
} = require("../services/sessionService");

const {
  createChatSession,
  saveOwnedChatMessage,
  getOwnedChatMessages,
  getChatMessages,
  compareAndAdvanceContextEpoch,
  deleteChatSession,
  ensureContextEpochColumn,
} = require("../services/chatService");

const {
  resolvePatientContextTransition,
  readDurableEpoch,
  initialEpoch,
} = require("../services/clinicalContextService");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

const practiceA = "11111111-1111-4111-8111-111111111111";
const patientA = "33333333-3333-4333-8333-333333333333";
const patientB = "66666666-6666-4666-8666-666666666666";
const userId = process.env.TEST_USER_ID || "44444444-4444-4444-8444-444444444444";
const otherUser = "55555555-5555-4555-8555-555555555555";

async function runUnitFilterTests() {
  console.log("\n=== UNIT: filterHistoryByEpoch ===");

  const epoch1 = [
    createHistoryTurn({ role: "user", content: "A-q1", contextEpoch: 1 }),
    createHistoryTurn({ role: "assistant", content: "A-a1", contextEpoch: 1 }),
  ];
  const epoch2 = [
    createHistoryTurn({ role: "user", content: "B-q1", contextEpoch: 2 }),
    createHistoryTurn({ role: "assistant", content: "B-a1", contextEpoch: 2 }),
  ];
  const legacy = [
    { role: "user", content: "legacy-untagged" },
  ];
  const mixed = [...epoch1, ...legacy, ...epoch2];

  {
    const h = filterHistoryByEpoch(mixed, 1);
    pass(
      "1 Patient A messages visible in epoch 1",
      h.length === 2 &&
        h.every((m) => m.contextEpoch === 1) &&
        h[0].content === "A-q1",
    );
  }

  {
    const h = filterHistoryByEpoch(mixed, 2);
    pass(
      "2 After switch to epoch 2, patient A messages excluded",
      h.length === 2 &&
        h.every((m) => m.contextEpoch === 2) &&
        !h.some((m) => String(m.content).startsWith("A-")),
    );
  }

  {
    const h = filterHistoryByEpoch(mixed, 2);
    pass(
      "3 Patient B messages visible in epoch 2",
      h.some((m) => m.content === "B-q1") && h.some((m) => m.content === "B-a1"),
    );
  }

  {
    const prompt = buildActiveEpochPromptHistory(mixed, 2);
    pass(
      "4 Prompt history strips epoch and excludes other epochs",
      prompt.length === 2 &&
        prompt.every((m) => m.role && m.content && m.contextEpoch == null) &&
        !prompt.some((m) => m.content === "A-q1") &&
        !prompt.some((m) => m.content === "legacy-untagged"),
    );
  }

  {
    pass(
      "5 Never infer missing epoch from current session epoch",
      readMessageEpoch({ role: "user", content: "x" }) == null &&
        filterHistoryByEpoch(legacy, 1).length === 0 &&
        filterHistoryByEpoch(legacy, null).length === 1,
    );
  }

  {
    const mapped = mapDbMessageToHistoryTurn({
      role: "user",
      content: "from-db",
      context_epoch: 3,
    });
    pass(
      "6 DB row maps context_epoch without remapping",
      mapped.contextEpoch === 3 && mapped.content === "from-db",
    );
  }

  {
    // Switching back: epoch 1 history still only epoch 1
    const again = filterHistoryByEpoch(mixed, 1);
    pass(
      "7 Switching back cannot mix epochs",
      again.length === 2 && again.every((m) => m.contextEpoch === 1),
    );
  }

  {
    const transition = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientB,
      sessionEpoch: 1,
      clientEpoch: 1,
    });
    pass(
      "8 Stale epoch still rejected at transition layer",
      resolvePatientContextTransition({
        sessionPatientId: patientA,
        requestPatientId: patientB,
        sessionEpoch: 2,
        clientEpoch: 1,
      }).type === "stale" && transition.type === "switch",
    );
  }
}

async function runRedisTests() {
  console.log("\n=== UNIT: Redis history epoch metadata ===");

  const sessionId = randomUUID();
  const history = [
    createHistoryTurn({ role: "user", content: "A1", contextEpoch: 1 }),
    createHistoryTurn({ role: "assistant", content: "A1r", contextEpoch: 1 }),
  ];

  await createSession({
    sessionId,
    userId,
    patientId: patientA,
    history,
    metadata: {
      dbSessionId: randomUUID(),
      practiceId: practiceA,
      contextEpoch: 1,
    },
  });

  {
    const s = await getOwnedSession(sessionId, userId);
    pass(
      "9 Redis stores per-message contextEpoch",
      s?.history?.[0]?.contextEpoch === 1 && s?.history?.[1]?.content === "A1r",
    );
  }

  {
    await updateOwnedSession(sessionId, userId, {
      patientId: patientB,
      history: [
        ...history,
        createHistoryTurn({ role: "user", content: "B1", contextEpoch: 2 }),
        createHistoryTurn({ role: "assistant", content: "B1r", contextEpoch: 2 }),
      ],
      metadata: { practiceId: practiceA, contextEpoch: 2 },
    });
    const s = await getOwnedSession(sessionId, userId);
    const prompt = buildActiveEpochPromptHistory(s.history, 2);
    pass(
      "10 Redis restoration preserves epochs; prompt uses only active",
      s.history.length === 4 &&
        prompt.length === 2 &&
        prompt[0].content === "B1" &&
        !prompt.some((m) => m.content === "A1"),
    );
  }

  {
    pass(
      "11 Session ownership still enforced",
      (await getOwnedSession(sessionId, otherUser)) == null,
    );
  }

  await deleteSession(sessionId);
}

async function runDbTests() {
  console.log("\n=== DB: chatbot_messages.context_epoch ===");

  let dbSession = null;
  try {
    await ensureContextEpochColumn();
    await applyMigrations();

    dbSession = await createChatSession({
      patientId: patientA,
      title: "history-epoch-test",
      createdBy: userId,
      redisSessionId: randomUUID(),
      contextEpoch: 1,
    });

    if (!dbSession?.id) {
      pass("12 create session for message epoch test", false, "no session");
      return;
    }

    await saveOwnedChatMessage({
      sessionId: dbSession.id,
      userId,
      role: "user",
      content: "patient-A-question",
      contextEpoch: 1,
    });
    await saveOwnedChatMessage({
      sessionId: dbSession.id,
      userId,
      role: "assistant",
      content: "patient-A-answer",
      contextEpoch: 1,
    });

    const epoch1Rows = await getOwnedChatMessages(dbSession.id, userId, {
      contextEpoch: 1,
    });
    pass(
      "12 PG epoch 1 filter returns A messages",
      Array.isArray(epoch1Rows) &&
        epoch1Rows.length === 2 &&
        epoch1Rows.every((r) => Number(r.context_epoch) === 1),
    );

    const cas = await compareAndAdvanceContextEpoch({
      sessionId: dbSession.id,
      userId,
      expectedEpoch: 1,
      nextEpoch: 2,
      patientId: patientB,
    });
    pass(
      "13 CAS advances to epoch 2 for patient B",
      cas && readDurableEpoch(cas) === 2 && String(cas.patient_id) === patientB,
    );

    await saveOwnedChatMessage({
      sessionId: dbSession.id,
      userId,
      role: "user",
      content: "patient-B-question",
      contextEpoch: 2,
    });
    await saveOwnedChatMessage({
      sessionId: dbSession.id,
      userId,
      role: "assistant",
      content: "patient-B-answer",
      contextEpoch: 2,
    });

    const epoch2Rows = await getChatMessages(dbSession.id, { contextEpoch: 2 });
    pass(
      "14 PG history retrieval filters by epoch 2",
      epoch2Rows.length === 2 &&
        epoch2Rows.every((r) => Number(r.context_epoch) === 2) &&
        epoch2Rows[0].content === "patient-B-question",
    );

    const allRows = await getOwnedChatMessages(dbSession.id, userId);
    const promptFromDb = buildActiveEpochPromptHistory(
      (allRows || []).map(mapDbMessageToHistoryTurn),
      2,
    );
    pass(
      "15 Handlers/Gemini would receive only epoch-2 turns",
      allRows.length === 4 &&
        promptFromDb.length === 2 &&
        promptFromDb.every((m) => String(m.content).includes("patient-B")),
    );

    const epoch1Again = await getChatMessages(dbSession.id, { contextEpoch: 1 });
    pass(
      "16 Older epoch still queryable and unmixed",
      epoch1Again.length === 2 &&
        epoch1Again.every((r) => String(r.content).includes("patient-A")),
    );

    const staleCas = await compareAndAdvanceContextEpoch({
      sessionId: dbSession.id,
      userId,
      expectedEpoch: 1,
      nextEpoch: 3,
      patientId: patientA,
    });
    pass("17 Stale epoch CAS rejected", staleCas == null);

    pass(
      "18 initialEpoch helper unchanged",
      initialEpoch() === 1,
    );
  } catch (err) {
    pass("12-18 DB tests", false, err.message);
  } finally {
    if (dbSession?.id) {
      try {
        await deleteChatSession(dbSession.id, userId);
      } catch {
        /* ignore */
      }
    }
  }
}

async function main() {
  await runUnitFilterTests();
  await runRedisTests();
  await runDbTests();

  console.log("\n=== SUMMARY ===");
  const failed = results.filter((r) => !r.ok);
  console.log(
    `Passed ${results.length - failed.length}/${results.length}` +
      (failed.length
        ? ` | Failed: ${failed.map((f) => f.name).join(", ")}`
        : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("TEST_HARNESS_FAILED", err.message);
  process.exit(1);
});
