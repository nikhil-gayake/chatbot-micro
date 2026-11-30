/**
 * Slice 01 Step 1.3 / 1.3.1 — Context Epoch (+ hardening) tests
 *
 * Usage:
 *   node scripts/test-context-epoch.js
 * Optional HTTP:
 *   TEST_BASE_URL=http://127.0.0.1:19300 node scripts/test-context-epoch.js
 */

require("dotenv").config();
const jwt = require("jsonwebtoken");
const http = require("http");
const { randomUUID } = require("crypto");

const {
  AuthorizationError,
  INITIAL_CONTEXT_EPOCH,
  createClinicalContext,
  initialEpoch,
  incrementEpoch,
  readSessionEpoch,
  readDurableEpoch,
  parseClientEpoch,
  resolvePatientContextTransition,
  buildActorContext,
  buildAuthorizedPracticeContext,
  authorizePatientInContext,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");

const {
  createSession,
  getOwnedSession,
  updateOwnedSession,
  deleteSession,
} = require("../services/sessionService");

const {
  createChatSession,
  getChatSession,
  compareAndAdvanceContextEpoch,
  ensureContextEpochColumn,
  deleteChatSession,
} = require("../services/chatService");

const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:19300";
const secret = process.env.JWT_SECRET;

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

function mockPool(handler) {
  return {
    execute: async (sql, params = []) => handler(sql, params),
  };
}

function request(method, routePath, { headers = {}, body, query } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(routePath, BASE);
    if (query) {
      Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
    }
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(data
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(data),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let parsed = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {
            /* keep */
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function runUnitTests() {
  console.log("\n=== UNIT: epoch helpers ===");

  const practiceA = "11111111-1111-4111-8111-111111111111";
  const practiceB = "22222222-2222-4222-8222-222222222222";
  const patientA = "33333333-3333-4333-8333-333333333333";
  const patientB = "66666666-6666-4666-8666-666666666666";
  const userId = "44444444-4444-4444-8444-444444444444";
  const otherUser = "55555555-5555-4555-8555-555555555555";

  pass("1 initial epoch is 1", initialEpoch() === INITIAL_CONTEXT_EPOCH && initialEpoch() === 1);

  {
    const t = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientA,
      sessionEpoch: 1,
      clientEpoch: null,
    });
    pass(
      "2 same-patient continue preserves epoch",
      t.type === "continue" && t.epoch === 1 && t.patientId === patientA,
      JSON.stringify(t),
    );
  }

  {
    const t = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientB,
      sessionEpoch: 1,
      clientEpoch: 1,
    });
    pass(
      "3 valid epoch permits authorized switch",
      t.type === "switch" &&
        t.fromPatientId === patientA &&
        t.toPatientId === patientB &&
        t.previousEpoch === 1 &&
        t.nextEpoch === 2,
      JSON.stringify(t),
    );
  }

  {
    const missing = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientB,
      sessionEpoch: 1,
      clientEpoch: null,
    });
    pass(
      "3b switch without client epoch is stale",
      missing.type === "stale" && missing.status === 409,
      JSON.stringify(missing),
    );
  }

  {
    const back = resolvePatientContextTransition({
      sessionPatientId: patientB,
      requestPatientId: patientA,
      sessionEpoch: 2,
      clientEpoch: 2,
    });
    pass(
      "4 switch back creates new epoch",
      back.type === "switch" &&
        back.toPatientId === patientA &&
        back.nextEpoch === 3,
      JSON.stringify(back),
    );
  }

  {
    const stale = resolvePatientContextTransition({
      sessionPatientId: patientA,
      requestPatientId: patientB,
      sessionEpoch: 3,
      clientEpoch: 1,
    });
    pass(
      "5 stale client epoch cannot switch patients",
      stale.type === "stale" && stale.status === 409 && stale.epoch === 3,
      JSON.stringify(stale),
    );
  }

  pass("6 incrementEpoch(2) === 3", incrementEpoch(2) === 3);
  pass(
    "7 parseClientEpoch reads contextEpoch",
    parseClientEpoch({ contextEpoch: 4 }) === 4 &&
      parseClientEpoch({ epoch: 5 }) === 5 &&
      parseClientEpoch({}) === null,
  );

  console.log("\n=== UNIT: Redis session persistence ===");

  const sessionId = randomUUID();
  await createSession({
    sessionId,
    userId,
    patientId: patientA,
    history: [],
    metadata: {
      dbSessionId: randomUUID(),
      practiceId: practiceA,
      contextEpoch: initialEpoch(),
    },
  });

  {
    const s = await getOwnedSession(sessionId, userId);
    pass(
      "8 initial epoch persisted on Redis session",
      s && s.patientId === patientA && readSessionEpoch(s) === 1,
    );
  }

  {
    await updateOwnedSession(sessionId, userId, {
      patientId: patientB,
      metadata: { practiceId: practiceA, contextEpoch: 2 },
    });
    const s = await getOwnedSession(sessionId, userId);
    pass(
      "9 switch updates Redis patient + epoch",
      s.patientId === patientB && readSessionEpoch(s) === 2,
    );
  }

  {
    const stolen = await getOwnedSession(sessionId, otherUser);
    pass("10 session ownership still enforced", stolen === null);
  }

  {
    const actor = buildActorContext({ user: { id: userId, roles: ["USER"] } });
    pass(
      "11 generic actor context has no patient/epoch",
      actor.actorId === userId &&
        actor.patientId === null &&
        actor.epoch === null,
    );
  }

  {
    const practiceCtx = createClinicalContext({
      actorId: userId,
      practiceId: practiceA,
    });
    try {
      await authorizePatientInContext(
        mockPool(async () => [[]]),
        practiceCtx,
        patientB,
        { epoch: 2 },
      );
      pass("12 unauthorized patient switch rejected", false, "expected throw");
    } catch (err) {
      pass(
        "12 unauthorized patient switch rejected",
        err instanceof AuthorizationError && err.status === 404,
        err.message,
      );
    }
  }

  {
    try {
      await buildAuthorizedPracticeContext(
        mockPool(async () => [[]]),
        {
          user: { id: userId, roles: ["USER"] },
          body: { practiceId: practiceB },
          headers: {},
        },
      );
      pass("13 cross-practice rejected", false, "expected throw");
    } catch (err) {
      pass(
        "13 cross-practice rejected",
        err instanceof AuthorizationError && err.status === 403,
        err.message,
      );
    }
  }

  await deleteSession(sessionId);

  console.log("\n=== UNIT: durable Postgres epoch + CAS ===");

  let dbSession = null;
  try {
    await ensureContextEpochColumn();

    dbSession = await createChatSession({
      patientId: patientA,
      title: "epoch-hardening-test",
      createdBy: userId,
      redisSessionId: randomUUID(),
      contextEpoch: 1,
    });

    pass(
      "14 createChatSession stores context_epoch",
      dbSession && readDurableEpoch(dbSession) === 1,
      dbSession ? `epoch=${dbSession.context_epoch}` : "null",
    );

    // Simulate Redis expiry restore source
    const reloaded = await getChatSession(dbSession.id, userId);
    pass(
      "15 restoration source preserves epoch",
      reloaded && readDurableEpoch(reloaded) === 1,
    );

    const cas1 = await compareAndAdvanceContextEpoch({
      sessionId: dbSession.id,
      userId,
      expectedEpoch: 1,
      nextEpoch: 2,
      patientId: patientB,
    });
    pass(
      "16 CAS switch increments durable epoch",
      cas1 &&
        String(cas1.patient_id) === patientB &&
        readDurableEpoch(cas1) === 2,
      cas1 ? `epoch=${cas1.context_epoch}` : "null",
    );

    const after = await getChatSession(dbSession.id, userId);
    pass(
      "17 epoch increment survives re-read",
      after && readDurableEpoch(after) === 2 && String(after.patient_id) === patientB,
    );

    // Stale CAS with old expected epoch must fail
    const casStale = await compareAndAdvanceContextEpoch({
      sessionId: dbSession.id,
      userId,
      expectedEpoch: 1,
      nextEpoch: 2,
      patientId: patientA,
    });
    const afterStale = await getChatSession(dbSession.id, userId);
    pass(
      "18 stale CAS cannot overwrite epoch",
      casStale == null &&
        readDurableEpoch(afterStale) === 2 &&
        String(afterStale.patient_id) === patientB,
    );

    // Concurrent switches: only one of two CAS from epoch 2 wins
    const [r1, r2] = await Promise.all([
      compareAndAdvanceContextEpoch({
        sessionId: dbSession.id,
        userId,
        expectedEpoch: 2,
        nextEpoch: 3,
        patientId: patientA,
      }),
      compareAndAdvanceContextEpoch({
        sessionId: dbSession.id,
        userId,
        expectedEpoch: 2,
        nextEpoch: 3,
        patientId: patientA,
      }),
    ]);
    const winners = [r1, r2].filter(Boolean);
    const finalRow = await getChatSession(dbSession.id, userId);
    pass(
      "19 concurrent switches: single CAS winner",
      winners.length === 1 && readDurableEpoch(finalRow) === 3,
      `winners=${winners.length} epoch=${finalRow?.context_epoch}`,
    );

    // Old generation guard simulation: durable epoch moved → generation epoch stale
    const generationEpoch = 2;
    pass(
      "20 old generation epoch is stale after switch",
      readDurableEpoch(finalRow) !== generationEpoch &&
        readDurableEpoch(finalRow) === 3,
    );

    // Ownership: other user CAS fails
    const otherCas = await compareAndAdvanceContextEpoch({
      sessionId: dbSession.id,
      userId: otherUser,
      expectedEpoch: 3,
      nextEpoch: 4,
      patientId: patientB,
    });
    pass("21 CAS enforces session ownership", otherCas == null);
  } catch (err) {
    pass("durable-epoch-block", false, err.stack || err.message);
  } finally {
    if (dbSession?.id) {
      try {
        await deleteChatSession(dbSession.id, userId);
      } catch {
        /* ignore cleanup */
      }
    }
  }
}

async function runHttpRegression() {
  console.log("\n=== HTTP regression (optional) ===");

  if (!secret) {
    pass("H0 JWT_SECRET", false, "missing");
    return;
  }

  const userA = "00000000-0000-4000-8000-0000000000aa";
  const tokenA = jwt.sign(
    { id: userA, email: "a@test.com", roles: ["USER"] },
    secret,
    { expiresIn: "16h" },
  );
  const auth = { Authorization: `Bearer ${tokenA}` };

  let serverUp = true;
  try {
    const health = await request("GET", "/");
    pass("H1 health", health.status === 200, `status=${health.status}`);
  } catch (err) {
    serverUp = false;
    pass("H1 health", false, `unreachable: ${err.message}`);
  }
  if (!serverUp) {
    console.log("Skipping HTTP checks — start server on TEST_BASE_URL");
    return;
  }

  {
    const r = await request("POST", "/api/ai/ask", {
      headers: auth,
      body: { prompt: "hi" },
    });
    pass(
      "H2 generic ask still works",
      r.status !== 401 && r.status !== 403 && r.status !== 400,
      `status=${r.status}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: { prompt: "hello" },
    });
    pass("H3 missing practice still 400", r.status === 400, `status=${r.status}`);
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: {
        prompt: "hello",
        practiceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    });
    pass(
      "H4 unauthorized practice still 403",
      r.status === 403,
      `status=${r.status}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: {
        prompt: "continue",
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        practiceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        contextEpoch: 1,
        patientId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      },
    });
    pass(
      "H5 ownership/practice fail-closed",
      r.status === 403 || r.status === 404,
      `status=${r.status}`,
    );
  }
}

(async () => {
  try {
    await runUnitTests();
    await runHttpRegression();
  } catch (err) {
    pass("fatal", false, err.stack || err.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\nSummary: ${results.length - failed.length}/${results.length} passed`,
  );
  process.exit(failed.length ? 1 : 0);
})();
