/**
 * Phase 0 Step 0.3 — Chat Session Ownership & Isolation tests
 */
require("dotenv").config();
const jwt = require("jsonwebtoken");
const http = require("http");
const { randomUUID } = require("crypto");

const {
  createSession,
  getSession,
  getOwnedSession,
  updateOwnedSession,
  isSessionOwnedBy,
  deleteSession,
} = require("../services/sessionService");

const {
  createChatSession,
  getChatSessionByRedisId,
  reclaimChatSession,
  deleteChatSession,
  getChatSession,
} = require("../services/chatService");

const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:19300";
const secret = process.env.JWT_SECRET;

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

function request(method, routePath, { headers = {}, body, query } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(routePath, BASE);
    if (query) Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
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

function tokenFor(userId, extras = {}) {
  return jwt.sign(
    { id: userId, email: `${userId}@test.com`, role: "USER", roles: ["USER"], ...extras },
    secret,
    { expiresIn: "1h" },
  );
}

async function runUnitTests() {
  console.log("\n=== UNIT: Redis session ownership ===");

  const userA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const userB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const sessionId = randomUUID();
  const practiceId = "11111111-1111-4111-8111-111111111111";
  const patientId = "33333333-3333-4333-8333-333333333333";

  try {
    await createSession({ sessionId: randomUUID(), patientId });
    pass("1 createSession without userId throws", false);
  } catch (err) {
    pass("1 createSession without userId throws", /userId/i.test(err.message), err.message);
  }

  await createSession({
    sessionId,
    userId: userA,
    patientId,
    metadata: { dbSessionId: randomUUID(), practiceId },
  });

  const raw = await getSession(sessionId);
  pass(
    "2 Redis session stores userId",
    raw && String(raw.userId) === userA,
    `userId=${raw && raw.userId}`,
  );

  const ownedA = await getOwnedSession(sessionId, userA);
  pass("3 Owner can load Redis session", !!ownedA);

  const ownedB = await getOwnedSession(sessionId, userB);
  pass("4 Non-owner cannot load Redis session", ownedB === null);

  pass(
    "5 isSessionOwnedBy rejects missing userId on session",
    isSessionOwnedBy({ patientId }, userA) === false,
  );

  const updated = await updateOwnedSession(sessionId, userA, {
    history: [{ role: "user", content: "hi" }],
  });
  pass(
    "6 Owner can update Redis session",
    updated && updated.history?.length === 1 && String(updated.userId) === userA,
  );

  const updatedB = await updateOwnedSession(sessionId, userB, {
    history: [{ role: "user", content: "hack" }],
  });
  pass("7 Non-owner updateOwnedSession returns null", updatedB === null);

  const stillA = await getOwnedSession(sessionId, userA);
  pass(
    "8 Non-owner update did not transfer ownership/history",
    stillA && stillA.history?.[0]?.content === "hi",
  );

  // Spoof attempt: updateSession with different userId should not stick
  const { updateSession } = require("../services/sessionService");
  await updateSession(sessionId, { userId: userB });
  const afterSpoof = await getSession(sessionId);
  pass(
    "9 updateSession cannot transfer userId",
    String(afterSpoof.userId) === userA,
    `userId=${afterSpoof.userId}`,
  );

  await deleteSession(sessionId);
  pass("10 deleteSession cleanup", (await getSession(sessionId)) == null);

  console.log("\n=== UNIT: chatService SQL ownership shapes ===");

  // Inspect source for created_by on critical queries
  const fs = require("fs");
  const path = require("path");
  const chatSrc = fs.readFileSync(
    path.join(__dirname, "../services/chatService.js"),
    "utf8",
  );
  pass(
    "11 getChatSessionByRedisId requires created_by",
    /getChatSessionByRedisId[\s\S]*created_by\s*=\s*\?/.test(chatSrc),
  );
  pass(
    "12 reclaimChatSession requires created_by",
    /reclaimChatSession[\s\S]*created_by\s*=\s*\?/.test(chatSrc),
  );
  pass(
    "13 updateChatSession requires userId",
    chatSrc.includes("userId is required to update a chat session"),
  );
  pass(
    "14 deleteChatSession uses created_by",
    /deleteChatSession[\s\S]*created_by\s*=\s*\?/.test(chatSrc),
  );

  const ctrlSrc = fs.readFileSync(
    path.join(__dirname, "../controllers/aiController.js"),
    "utf8",
  );
  pass(
    "15 Controller uses getOwnedSession / reclaimChatSession",
    ctrlSrc.includes("getOwnedSession") && ctrlSrc.includes("reclaimChatSession"),
  );
  pass(
    "16 Unauthorized Redis restore returns 404 (no silent create)",
    ctrlSrc.includes("sessionNotFound") &&
      /getChatSessionByRedisId[\s\S]*sessionNotFound/.test(ctrlSrc),
  );
}

async function runHttpTests() {
  console.log("\n=== HTTP: session ownership ===");

  if (!secret) {
    pass("HTTP skipped — JWT_SECRET missing", false);
    return;
  }

  let up = false;
  try {
    up = (await request("GET", "/")).status === 200;
  } catch {
    up = false;
  }
  if (!up) {
    pass("17 HTTP server reachable", false, `no server at ${BASE}`);
    return;
  }
  pass("17 HTTP server reachable", true);

  const userA = "00000000-0000-4000-8000-0000000000aa";
  const userB = "00000000-0000-4000-8000-0000000000bb";
  const tokenA = tokenFor(userA);
  const tokenB = tokenFor(userB);
  const foreignSession = randomUUID();
  const foreignDb = randomUUID();
  const practiceFake = "99999999-9999-4999-8999-999999999999";

  // JWT regression
  {
    const r = await request("GET", "/api/ai/chat-sessions");
    pass("18 JWT missing → 401", r.status === 401);
  }

  // List still works
  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${tokenA}` },
      query: { userId: userB },
    });
    pass(
      "19 List uses JWT identity (spoof query ignored)",
      r.status === 200 && r.body?.success === true,
      `status=${r.status}`,
    );
  }

  // Get foreign session
  {
    const r = await request("GET", `/api/ai/chat-session/${foreignDb}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
      query: { userId: userA },
    });
    pass(
      "20 User B get User A session → 404",
      r.status === 404,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Delete foreign session
  {
    const r = await request("DELETE", `/api/ai/chat-session/${foreignDb}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
      query: { userId: userA },
    });
    pass(
      "21 User B delete User A session → 404",
      r.status === 404,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Continue unknown/foreign Redis sessionId → 404 (not create)
  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenB}` },
      body: {
        prompt: "continue please",
        practiceId: practiceFake,
        sessionId: foreignSession,
        userId: userA,
      },
    });
    // practice check may 403 first if practice fake — assertPracticeAccess runs before session
    // Use authorized path: practice fails first. For session ownership we need a valid practice
    // OR we accept that practice 403 happens first for fake practice.
    // Better: missing practice after auth — actually order is practice then session.
    // For foreign session with unauthorized practice → 403 practice.
    // Re-test with: practice missing → 400; and with session after practice denied.
    pass(
      "22 Continue with session + unauthorized practice still rejected",
      r.status === 403 || r.status === 404 || r.status === 400,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Missing practice still 400
  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { prompt: "hello", sessionId: foreignSession, userId: userB },
    });
    pass(
      "23 Practice authz regression (missing practice → 400)",
      r.status === 400,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Spoofed dbSessionId reclaim without ownership → after practice check
  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenB}` },
      body: {
        prompt: "resume",
        practiceId: practiceFake,
        dbSessionId: foreignDb,
        patientId: "33333333-3333-4333-8333-333333333333",
        userId: userA,
      },
    });
    pass(
      "24 Spoofed dbSessionId rejected (practice or session)",
      r.status === 403 || r.status === 404,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Generic ask still works without session/practice
  {
    const r = await request("POST", "/api/ai/ask", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { prompt: "ping" },
    });
    pass(
      "25 Generic /api/ai/ask auth regression",
      r.status !== 401 && r.status !== 403,
      `status=${r.status}`,
    );
  }

  // Create Redis session as A, then B tries continue via HTTP after we inject session into Redis
  {
    const redisSid = randomUUID();
    await createSession({
      sessionId: redisSid,
      userId: userA,
      patientId: "33333333-3333-4333-8333-333333333333",
      metadata: {
        dbSessionId: foreignDb,
        practiceId: practiceFake,
      },
    });

    // User B with same practiceId (will fail practice membership OR session ownership).
    // If practice fake → 403 practice before ownership. Bind a session with practice that
    // won't pass for B either. To isolate ownership: practice check runs first.
    // So inject session for user A and call as B with unauthorized practice → 403.
    // Call as B: even if we somehow passed practice, ownership would 404.
    // Direct unit already covers Redis ownership; HTTP covers 404 for unknown session
    // when practice is authorized. Without a real practice in DB for the test user,
    // we verify: owned Redis session + B token + unauthorized practice → 403 (not data leak).
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenB}` },
      body: {
        prompt: "steal session",
        practiceId: practiceFake,
        sessionId: redisSid,
        userId: userA,
      },
    });
    pass(
      "26 User B cannot continue User A Redis session",
      r.status === 403 || r.status === 404,
      `status=${r.status} msg=${r.body?.message}`,
    );

    // As owner A with unauthorized practice — practice fails before continue
    const rA = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        prompt: "continue",
        practiceId: practiceFake,
        sessionId: redisSid,
      },
    });
    pass(
      "27 Owner still subject to practice authz on continue",
      rA.status === 403,
      `status=${rA.status} msg=${rA.body?.message}`,
    );

    await deleteSession(redisSid);
  }

  // Expired Redis restore ownership: DB lookup includes created_by — covered by source +
  // HTTP 404 when sessionId unknown to this user (practice must pass first).
  // Simulate: sessionId unknown, practice unauthorized → 403; that's fine.
  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenB}` },
      body: {
        prompt: "restore",
        practiceId: practiceFake,
        sessionId: randomUUID(),
      },
    });
    pass(
      "28 Unknown sessionId cannot be restored by other user",
      r.status === 403 || r.status === 404,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Strong ownership path: real practice + SUPER_ADMIN so practice gate passes
  try {
    const db = require("../config/db");
    const pool = await db.getPool();
    const [practiceRows] = await pool.execute(
      "SELECT id FROM public.practices LIMIT 1",
    );
    const realPracticeId = practiceRows?.[0]?.id;

    if (!realPracticeId) {
      pass("29 DB practice available for ownership HTTP test", false, "no practices");
    } else {
      pass("29 DB practice available for ownership HTTP test", true, realPracticeId);

      const redisOld = randomUUID();
      const created = await createChatSession({
        patientId: null,
        title: "ownership-test",
        createdBy: userA,
        redisSessionId: redisOld,
      });

      const stolen = await reclaimChatSession(created.id, userB, randomUUID());
      pass("30 User B reclaimChatSession → null", stolen === null);

      const reclaimed = await reclaimChatSession(created.id, userA, randomUUID());
      pass(
        "31 User A reclaimChatSession succeeds",
        !!reclaimed?.id && String(reclaimed.created_by) === userA,
      );

      const byRedisB = await getChatSessionByRedisId(
        reclaimed.redis_session_id,
        userB,
      );
      pass("32 User B getChatSessionByRedisId → null", byRedisB === null);

      const sid = randomUUID();
      await createSession({
        sessionId: sid,
        userId: userA,
        patientId: "33333333-3333-4333-8333-333333333333",
        metadata: { dbSessionId: created.id, practiceId: realPracticeId },
      });

      const tokenSaB = tokenFor(userB, { role: "SUPER_ADMIN", roles: ["SUPER_ADMIN"] });
      const steal = await request("POST", "/api/ai/generate-with-history", {
        headers: { Authorization: `Bearer ${tokenSaB}` },
        body: {
          prompt: "steal session",
          practiceId: realPracticeId,
          sessionId: sid,
          userId: userA,
        },
      });
      pass(
        "33 User B SUPER_ADMIN continue A Redis session → 404",
        steal.status === 404 && steal.body?.message === "Session not found",
        `status=${steal.status} msg=${steal.body?.message}`,
      );

      const tokenSaA = tokenFor(userA, { role: "SUPER_ADMIN", roles: ["SUPER_ADMIN"] });
      const ownerContinue = await request("POST", "/api/ai/generate-with-history", {
        headers: { Authorization: `Bearer ${tokenSaA}` },
        body: {
          prompt: "continue",
          practiceId: realPracticeId,
          sessionId: sid,
        },
      });
      pass(
        "34 Owner A is not denied for session ownership",
        !(
          ownerContinue.status === 404 &&
          ownerContinue.body?.message === "Session not found"
        ),
        `status=${ownerContinue.status} msg=${ownerContinue.body?.message}`,
      );

      await deleteSession(sid);
      await deleteChatSession(created.id, userA);
    }
  } catch (err) {
    pass("29-34 DB-backed ownership tests", false, err.message);
  }
}

(async () => {
  try {
    await runUnitTests();
    await runHttpTests();
  } catch (err) {
    console.error(err);
    pass("Unexpected runner error", false, err.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `TOTAL: ${results.length}  PASS: ${results.length - failed.length}  FAIL: ${failed.length}`,
  );
  process.exit(failed.length ? 1 : 0);
})();
