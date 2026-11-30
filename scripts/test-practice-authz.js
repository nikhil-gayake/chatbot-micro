/**
 * Phase 0 Step 2B — Practice & Patient Authorization tests
 *
 * Covers unit (mocked pool) + HTTP regression against a running server.
 * Usage:
 *   node scripts/test-practice-authz.js
 * Optional:
 *   TEST_BASE_URL=http://127.0.0.1:19300 node scripts/test-practice-authz.js
 */

require("dotenv").config();
const jwt = require("jsonwebtoken");
const http = require("http");
const fs = require("fs");
const path = require("path");

const {
  AuthorizationError,
  assertPracticeAccess,
  assertPatientInPractice,
  resolvePracticeId,
  isUuid,
} = require("../services/authorizationService");

const { findPatients, SEARCH_RESULT_LIMIT } = require("../utils/patientSearch");
const {
  getPatientData,
  savePatientData,
} = require("../services/sessionService");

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
  console.log("\n=== UNIT: authorizationService ===");

  const practiceA = "11111111-1111-4111-8111-111111111111";
  const practiceB = "22222222-2222-4222-8222-222222222222";
  const patientA = "33333333-3333-4333-8333-333333333333";
  const userId = "44444444-4444-4444-8444-444444444444";
  const tenantId = "55555555-5555-4555-8555-555555555555";

  // resolvePracticeId
  {
    const req = { body: { practiceId: practiceA }, headers: {} };
    pass(
      "1 resolvePracticeId from body",
      resolvePracticeId(req) === practiceA,
      resolvePracticeId(req),
    );
  }
  {
    const req = { body: {}, headers: { "x-practice-id": practiceB } };
    pass(
      "2 resolvePracticeId from header",
      resolvePracticeId(req) === practiceB,
      resolvePracticeId(req),
    );
  }
  {
    const req = { body: {}, headers: {} };
    pass("3 resolvePracticeId missing → null", resolvePracticeId(req) === null);
  }

  // Missing practice
  try {
    await assertPracticeAccess(mockPool(async () => [[]]), { id: userId, roles: ["USER"] }, null);
    pass("4 Missing practiceId → 400", false, "did not throw");
  } catch (err) {
    pass(
      "4 Missing practiceId → 400",
      err instanceof AuthorizationError && err.status === 400,
      err.message,
    );
  }

  // Unauthorized membership
  {
    const pool = mockPool(async () => [[]]);
    try {
      await assertPracticeAccess(
        pool,
        { id: userId, role: "USER", roles: ["USER"] },
        practiceA,
      );
      pass("5 Unauthorized practice → 403", false, "did not throw");
    } catch (err) {
      pass(
        "5 Unauthorized practice → 403",
        err instanceof AuthorizationError && err.status === 403,
        err.message,
      );
    }
  }

  // Authorized membership
  {
    const pool = mockPool(async (sql, params) => {
      if (sql.includes("user_practice_access")) {
        return [[{ id: practiceA, tenant_id: tenantId }]];
      }
      return [[]];
    });
    const result = await assertPracticeAccess(
      pool,
      { id: userId, role: "USER", roles: ["PROVIDER"] },
      practiceA,
    );
    pass("6 Authorized practice → allowed", result?.id === practiceA, JSON.stringify(result));
  }

  // SUPER_ADMIN
  {
    let sawTenantFilter = false;
    let sawMembership = false;
    const pool = mockPool(async (sql) => {
      if (sql.includes("tenant_id")) sawTenantFilter = true;
      if (sql.includes("user_practice_access")) sawMembership = true;
      return [[{ id: practiceA }]];
    });
    await assertPracticeAccess(
      pool,
      { id: userId, role: "SUPER_ADMIN", roles: ["SUPER_ADMIN"] },
      practiceA,
    );
    pass(
      "7 SUPER_ADMIN uses practices table (not membership)",
      !sawMembership && !sawTenantFilter,
      `membership=${sawMembership} tenantFilter=${sawTenantFilter}`,
    );
  }

  // TENANT
  {
    let usedTenantFilter = false;
    const pool = mockPool(async (sql, params) => {
      if (sql.includes("tenant_id") && params[1] === tenantId) {
        usedTenantFilter = true;
        return [[{ id: practiceA, tenant_id: tenantId }]];
      }
      return [[]];
    });
    await assertPracticeAccess(
      pool,
      { id: tenantId, role: "TENANT", roles: ["TENANT"] },
      practiceA,
    );
    pass("8 TENANT filters practices by tenant_id=user.id", usedTenantFilter);
  }

  // Spoofed / invalid UUID practice
  try {
    await assertPracticeAccess(
      mockPool(async () => [[]]),
      { id: userId, roles: ["USER"] },
      "not-a-uuid",
    );
    pass("9 Invalid practice UUID → 400", false);
  } catch (err) {
    pass(
      "9 Invalid practice UUID → 400",
      err instanceof AuthorizationError && err.status === 400,
      err.message,
    );
  }

  // Patient in practice
  {
    const pool = mockPool(async () => [[{ ok: 1 }]]);
    const ok = await assertPatientInPractice(pool, patientA, practiceA);
    pass("10 Patient in authorized practice → allowed", ok === true);
  }

  // Patient not in practice
  try {
    await assertPatientInPractice(mockPool(async () => [[]]), patientA, practiceA);
    pass("11 Patient not in practice → 404", false);
  } catch (err) {
    pass(
      "11 Patient not in practice → 404",
      err instanceof AuthorizationError && err.status === 404,
      err.message,
    );
  }

  // Deleted encounters ignored — SQL must include is_delete
  {
    let sqlText = "";
    const pool = mockPool(async (sql) => {
      sqlText = sql;
      return [[{ ok: 1 }]];
    });
    await assertPatientInPractice(pool, patientA, practiceA);
    pass(
      "12 assertPatientInPractice ignores deleted encounters",
      sqlText.includes("is_delete"),
      "is_delete present in SQL",
    );
  }

  // Unknown patient UUID format
  try {
    await assertPatientInPractice(mockPool(async () => [[]]), "bad-id", practiceA);
    pass("13 Unknown/invalid patient ID → safe 404", false);
  } catch (err) {
    pass(
      "13 Unknown/invalid patient ID → safe 404",
      err instanceof AuthorizationError && err.status === 404,
      err.message,
    );
  }

  console.log("\n=== UNIT: patientSearch ===");

  try {
    await findPatients(mockPool(async () => [[]]), { name: "Test" }, null);
    pass("14 findPatients without practiceId throws 400", false);
  } catch (err) {
    pass(
      "14 findPatients without practiceId throws 400",
      err instanceof AuthorizationError && err.status === 400,
      err.message,
    );
  }

  {
    let sqlText = "";
    let params = [];
    const pool = mockPool(async (sql, p) => {
      sqlText = sql;
      params = p;
      return [[]];
    });
    await findPatients(pool, { name: "Alice" }, practiceA);
    pass(
      "15 Name search scoped by practice_id",
      sqlText.includes("l.practice_id") && params[0] === practiceA,
    );
    pass(
      "16 Search LIMIT enforced",
      sqlText.includes("LIMIT") && params[params.length - 1] === SEARCH_RESULT_LIMIT,
      `limit=${params[params.length - 1]}`,
    );
    pass(
      "17 Search uses INNER JOIN encounters + locations",
      /INNER JOIN public\.encounters/i.test(sqlText) &&
        /INNER JOIN public\.locations/i.test(sqlText),
    );
  }

  {
    let sqlText = "";
    let params = [];
    const pool = mockPool(async (sql, p) => {
      sqlText = sql;
      params = p;
      return [[]];
    });
    await findPatients(pool, { mrn: "123" }, practiceA);
    pass(
      "18 MRN search practice-scoped",
      params[0] === practiceA && /mrn/i.test(sqlText),
    );
  }

  {
    let params = [];
    const pool = mockPool(async (sql, p) => {
      params = p;
      return [[]];
    });
    await findPatients(pool, { dob: "1990-01-01" }, practiceA);
    pass("19 DOB search practice-scoped", params[0] === practiceA);
  }

  {
    let params = [];
    const pool = mockPool(async (sql, p) => {
      params = p;
      return [[]];
    });
    await findPatients(pool, { patientId: patientA }, practiceA);
    pass(
      "20 PatientId search practice-scoped",
      params[0] === practiceA && params.includes(patientA),
    );
  }

  {
    const rows = await findPatients(
      mockPool(async () => [[]]),
      {},
      practiceA,
    );
    pass("21 Empty criteria → no directory dump", Array.isArray(rows) && rows.length === 0);
  }

  console.log("\n=== UNIT: patientFetch + Redis cache ===");

  {
    const src = fs.readFileSync(
      path.join(__dirname, "../utils/patientFetch.js"),
      "utf8",
    );
    pass(
      "22 fetchFullPatientData requires practiceId + scopes encounters",
      src.includes("practiceId is required") &&
        src.includes("l.practice_id = ?") &&
        src.includes("COALESCE(e.is_delete, false) = false"),
    );
  }

  {
    const practiceX = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const practiceY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const patientZ = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    await savePatientData(practiceX, patientZ, {
      patient: { id: patientZ, tag: "X" },
      practiceId: practiceX,
    });
    await savePatientData(practiceY, patientZ, {
      patient: { id: patientZ, tag: "Y" },
      practiceId: practiceY,
    });

    const hitX = await getPatientData(practiceX, patientZ);
    const hitY = await getPatientData(practiceY, patientZ);
    const missWrong = await getPatientData(practiceX, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");

    pass(
      "23 Practice-scoped cache isolation (same patient, two practices)",
      hitX?.patient?.tag === "X" && hitY?.patient?.tag === "Y",
      `X=${hitX?.patient?.tag} Y=${hitY?.patient?.tag}`,
    );
    pass(
      "24 Cache miss for unknown patient",
      missWrong == null,
    );
    pass(
      "25 getPatientData without practiceId returns null",
      (await getPatientData(null, patientZ)) == null,
    );
  }

  console.log("\n=== UNIT: frontend wiring ===");
  {
    const popup = fs.readFileSync(
      path.join(__dirname, "../../Tiamd-plus-frontend/src/components/AIAssistantPopup.jsx"),
      "utf8",
    );
    pass(
      "26 AIAssistantPopup sends practiceId from getActivePracticeId",
      popup.includes("getActivePracticeId") &&
        popup.includes("practiceId: activePracticeId"),
    );
  }
  {
    const api = fs.readFileSync(
      path.join(__dirname, "../../Tiamd-plus-frontend/src/lib/api-ai.js"),
      "utf8",
    );
    pass(
      "27 api-ai.js still attaches Bearer JWT",
      api.includes("Authorization") && api.includes('localStorage.getItem("token")'),
    );
  }
}

async function runHttpTests() {
  console.log("\n=== HTTP: server regression ===");

  if (!secret) {
    pass("HTTP suite skipped — JWT_SECRET missing", false);
    return;
  }

  let serverUp = false;
  try {
    const health = await request("GET", "/");
    serverUp = health.status === 200;
  } catch {
    serverUp = false;
  }

  if (!serverUp) {
    console.log("(server not reachable at " + BASE + " — starting ephemeral checks skipped)");
    pass("28 HTTP health reachable", false, `no server at ${BASE}`);
    return;
  }

  pass("28 HTTP health reachable", true);

  const userA = "00000000-0000-4000-8000-0000000000aa";
  const practiceFake = "99999999-9999-4999-8999-999999999999";
  const tokenA = jwt.sign(
    { id: userA, email: "a@test.com", role: "USER", roles: ["USER"] },
    secret,
    { expiresIn: "16h" },
  );

  {
    const r = await request("GET", "/api/ai/chat-sessions");
    pass("29 JWT missing → 401", r.status === 401, `status=${r.status}`);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: "Bearer not-real" },
    });
    pass("30 JWT invalid → 401", r.status === 401, `status=${r.status}`);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    pass(
      "31 Chat session list still works",
      r.status === 200 && r.body?.success === true,
      `status=${r.status}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { prompt: "hello patient", userId: "spoof" },
    });
    pass(
      "32 Missing practiceId → 400",
      r.status === 400 && /practice/i.test(r.body?.message || ""),
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        prompt: "hello patient",
        practiceId: practiceFake,
        patientId: "33333333-3333-4333-8333-333333333333",
      },
    });
    pass(
      "33 Spoofed/unauthorized practiceId → 403",
      r.status === 403,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/ask", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { prompt: "ping" },
    });
    // Auth must pass (not 401). AI engine may 500 without credentials.
    pass(
      "34 Generic /api/ai/ask still auth-ok without practiceId",
      r.status !== 401 && r.status !== 400,
      `status=${r.status}`,
    );
  }

  {
    const sa = jwt.sign(
      { id: userA, role: "SUPER_ADMIN", roles: ["SUPER_ADMIN"] },
      secret,
      { expiresIn: "1h" },
    );
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${sa}` },
      body: {
        prompt: "test",
        practiceId: practiceFake,
        patientId: "33333333-3333-4333-8333-333333333333",
      },
    });
    // Fake practice does not exist → SUPER_ADMIN still 403 (practice must exist)
    pass(
      "35 SUPER_ADMIN still requires existing practice",
      r.status === 403,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }
}

(async () => {
  try {
    await runUnitTests();
    await runHttpTests();
  } catch (err) {
    console.error(err);
    pass("Unexpected test runner error", false, err.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\n---");
  console.log(
    `TOTAL: ${results.length}  PASS: ${results.length - failed.length}  FAIL: ${failed.length}`,
  );
  process.exit(failed.length ? 1 : 0);
})();
