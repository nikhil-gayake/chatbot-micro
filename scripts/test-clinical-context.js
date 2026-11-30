/**
 * Slice 01 Step 1.2 — ClinicalContext & Authorization Facade tests
 *
 * Unit (mocked pool) + optional HTTP regression against a running server.
 * Usage:
 *   node scripts/test-clinical-context.js
 * Optional:
 *   TEST_BASE_URL=http://127.0.0.1:19300 node scripts/test-clinical-context.js
 */

require("dotenv").config();
const jwt = require("jsonwebtoken");
const http = require("http");

const {
  AuthorizationError,
  createClinicalContext,
  buildActorContext,
  buildAuthorizedPracticeContext,
  authorizePatientInContext,
  buildPatientClinicalContext,
  hasAuthorizedPatientScope,
} = require("../services/clinicalContextService");

const {
  assertPracticeAccess,
  assertPatientInPractice,
} = require("../services/authorizationService");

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
  console.log("\n=== UNIT: clinicalContextService ===");

  const practiceA = "11111111-1111-4111-8111-111111111111";
  const practiceB = "22222222-2222-4222-8222-222222222222";
  const patientA = "33333333-3333-4333-8333-333333333333";
  const patientB = "66666666-6666-4666-8666-666666666666";
  const userId = "44444444-4444-4444-8444-444444444444";

  // Structure / defaults
  {
    const ctx = createClinicalContext({ actorId: userId, practiceId: practiceA });
    pass(
      "1 createClinicalContext shape",
      ctx.actorId === userId &&
        ctx.practiceId === practiceA &&
        ctx.patientId === null &&
        ctx.encounterId === null &&
        ctx.epoch === null &&
        Object.isFrozen(ctx),
    );
  }

  // Authenticated actor context
  {
    const ctx = buildActorContext({ user: { id: userId, roles: ["USER"] } });
    pass(
      "2 authenticated actor context",
      ctx.actorId === userId &&
        ctx.practiceId === null &&
        ctx.patientId === null,
    );
  }

  // Missing actor rejection
  try {
    buildActorContext({ user: {} });
    pass("3 missing actor rejection", false, "expected throw");
  } catch (err) {
    pass(
      "3 missing actor rejection",
      err instanceof AuthorizationError && err.status === 401,
      err.message,
    );
  }

  // Missing practice on patient-specific build
  try {
    await buildAuthorizedPracticeContext(
      mockPool(async () => [[]]),
      { user: { id: userId, roles: ["USER"] }, body: {}, headers: {} },
    );
    pass("4 missing practice rejection", false, "expected throw");
  } catch (err) {
    pass(
      "4 missing practice rejection",
      err instanceof AuthorizationError && err.status === 400,
      err.message,
    );
  }

  // Unauthorized practice rejection
  try {
    await buildAuthorizedPracticeContext(
      mockPool(async () => [[]]),
      {
        user: { id: userId, roles: ["USER"] },
        body: { practiceId: practiceA },
        headers: {},
      },
    );
    pass("5 unauthorized practice rejection", false, "expected throw");
  } catch (err) {
    pass(
      "5 unauthorized practice rejection",
      err instanceof AuthorizationError && err.status === 403,
      err.message,
    );
  }

  // Valid practice context (membership hit)
  {
    const pool = mockPool(async (sql) => {
      if (String(sql).includes("user_practice_access")) {
        return [[{ id: practiceA, tenant_id: null }]];
      }
      return [[]];
    });
    const ctx = await buildAuthorizedPracticeContext(pool, {
      user: { id: userId, roles: ["USER"] },
      body: { practiceId: practiceA },
      headers: {},
    });
    pass(
      "6 valid practice context",
      ctx.actorId === userId &&
        ctx.practiceId === practiceA &&
        ctx.patientId === null &&
        ctx.encounterId === null &&
        ctx.epoch === null,
    );
  }

  // Patient outside practice rejection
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
      );
      pass("7 patient outside practice rejection", false, "expected throw");
    } catch (err) {
      pass(
        "7 patient outside practice rejection",
        err instanceof AuthorizationError && err.status === 404,
        err.message,
      );
    }
  }

  // Valid patient/practice context
  {
    const practiceCtx = createClinicalContext({
      actorId: userId,
      practiceId: practiceA,
    });
    const pool = mockPool(async () => [[{ ok: 1 }]]);
    const ctx = await authorizePatientInContext(pool, practiceCtx, patientA);
    pass(
      "8 valid patient/practice context",
      ctx.actorId === userId &&
        ctx.practiceId === practiceA &&
        ctx.patientId === patientA &&
        ctx.encounterId === null &&
        ctx.epoch === null &&
        hasAuthorizedPatientScope(ctx) === true,
    );
  }

  // Generic / practice-only context (no patient)
  {
    pass(
      "9 generic without patient scope",
      hasAuthorizedPatientScope(
        createClinicalContext({ actorId: userId, practiceId: practiceA }),
      ) === false,
    );
  }

  // buildPatientClinicalContext end-to-end (mocked)
  {
    let calls = 0;
    const pool = mockPool(async (sql) => {
      calls += 1;
      if (String(sql).includes("user_practice_access")) {
        return [[{ id: practiceA, tenant_id: null }]];
      }
      if (String(sql).includes("encounters")) {
        return [[{ ok: 1 }]];
      }
      return [[]];
    });
    const ctx = await buildPatientClinicalContext(
      pool,
      {
        user: { id: userId, roles: ["USER"] },
        body: { practiceId: practiceA },
        headers: {},
      },
      patientA,
    );
    pass(
      "10 buildPatientClinicalContext",
      ctx.patientId === patientA &&
        ctx.practiceId === practiceA &&
        ctx.actorId === userId &&
        calls === 2,
      `calls=${calls}`,
    );
  }

  // Never trust empty / missing patient when authorizing into context
  try {
    await authorizePatientInContext(
      mockPool(async () => [[{ ok: 1 }]]),
      createClinicalContext({ actorId: userId, practiceId: practiceA }),
      null,
    );
    pass("11 null patient rejected", false, "expected throw");
  } catch (err) {
    pass(
      "11 null patient rejected",
      err instanceof AuthorizationError && err.status === 400,
      err.message,
    );
  }

  // Facade still delegates to underlying authz (sanity)
  {
    const pool = mockPool(async () => [[{ id: practiceB }]]);
    const access = await assertPracticeAccess(
      pool,
      { id: userId, roles: ["SUPER_ADMIN"] },
      practiceB,
    );
    const inPractice = await assertPatientInPractice(
      mockPool(async () => [[{ ok: 1 }]]),
      patientA,
      practiceB,
    );
    pass(
      "12 underlying authz still usable",
      access.id === practiceB && inPractice === true,
    );
  }
}

async function runHttpRegression() {
  console.log("\n=== HTTP regression (optional) ===");

  if (!secret) {
    pass("H0 JWT_SECRET present", false, "missing JWT_SECRET");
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
    pass("H1 health", false, `server unreachable: ${err.message}`);
  }

  if (!serverUp) {
    console.log("Skipping remaining HTTP checks — start server on TEST_BASE_URL");
    return;
  }

  // JWT required
  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      body: { prompt: "hello" },
    });
    pass("H2 JWT required", r.status === 401, `status=${r.status}`);
  }

  // Missing practice on patient-specific path
  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: { prompt: "hello" },
    });
    pass(
      "H3 missing practice → 400",
      r.status === 400 &&
        String(r.body?.message || "").toLowerCase().includes("practice"),
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Unauthorized practice (no membership)
  {
    const fakePractice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: { prompt: "hello", practiceId: fakePractice },
    });
    pass(
      "H4 unauthorized practice → 403",
      r.status === 403,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Patient outside practice (valid UUID, membership may or may not exist —
  // without membership we get 403 first; with a real practice use 404)
  {
    const fakePractice = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const fakePatient = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: {
        prompt: "summarize",
        practiceId: fakePractice,
        patientId: fakePatient,
      },
    });
    pass(
      "H5 unknown practice/patient fail-closed",
      r.status === 403 || r.status === 404,
      `status=${r.status}`,
    );
  }

  // Generic ask path: JWT ok, no practice/patient required
  {
    const r = await request("POST", "/api/ai/ask", {
      headers: auth,
      body: { prompt: "hi" },
    });
    // May 200 or 500 (Gemini/creds) but must not be 401/403 for missing practice
    pass(
      "H6 generic ask without patient/practice",
      r.status !== 401 && r.status !== 403 && r.status !== 400,
      `status=${r.status}`,
    );
  }

  // Session ownership: non-owned sessionId → 404 (not silent create)
  {
    const fakeSession = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const fakePractice = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: {
        prompt: "continue",
        sessionId: fakeSession,
        practiceId: fakePractice,
      },
    });
    // 403 practice first if no membership; if membership somehow exists → 404 session
    pass(
      "H7 unknown session fail-closed",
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
