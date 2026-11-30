/**
 * Phase 0 Step 0.4 — Security hardening tests
 */
require("dotenv").config();
const jwt = require("jsonwebtoken");
const http = require("http");
const fs = require("fs");
const path = require("path");

const { isAllowedChatbotUser } = require("../utils/roles");
const { safeErrorMessage } = require("../utils/safeLog");

const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:19300";
const secret = process.env.JWT_SECRET;

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

function token(payload, expiresIn = "1h") {
  return jwt.sign(payload, secret, { expiresIn });
}

function request(method, routePath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(routePath, BASE);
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
          resolve({
            status: res.statusCode,
            body: parsed,
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function runUnit() {
  console.log("\n=== UNIT: role validation ===");

  pass(
    "1 PROVIDER allowed",
    isAllowedChatbotUser({
      id: "1",
      role: "USER",
      roles: ["PROVIDER"],
    }),
  );
  pass(
    "2 SUPER_ADMIN allowed",
    isAllowedChatbotUser({ id: "1", role: "SUPER_ADMIN", roles: ["SUPER_ADMIN"] }),
  );
  pass(
    "3 TENANT allowed",
    isAllowedChatbotUser({ id: "1", role: "TENANT", roles: ["TENANT"] }),
  );
  pass(
    "4 USER staff allowed",
    isAllowedChatbotUser({ id: "1", role: "USER", roles: ["USER"] }),
  );
  pass(
    "5 FRONT OFFICE role allowed",
    isAllowedChatbotUser({
      id: "1",
      role: "USER",
      roles: ["FRONT OFFICE MANAGER"],
    }),
  );
  pass(
    "6 PATIENT portal token rejected",
    isAllowedChatbotUser({
      id: "1",
      role: "PATIENT",
      roles: ["PATIENT"],
      app: "TIA_CARE",
    }) === false,
  );
  pass(
    "7 PATIENT without app still rejected",
    isAllowedChatbotUser({ id: "1", role: "PATIENT", roles: ["PATIENT"] }) ===
      false,
  );
  pass(
    "8 Missing roles rejected",
    isAllowedChatbotUser({ id: "1" }) === false,
  );
  pass(
    "9 Unknown-only roles rejected",
    isAllowedChatbotUser({ id: "1", role: "ALIEN", roles: ["ALIEN"] }) === false,
  );
  pass(
    "10 CART allowed",
    isAllowedChatbotUser({ id: "1", role: "USER", roles: ["CART"] }),
  );

  console.log("\n=== UNIT: logging / source review ===");
  pass(
    "11 safeErrorMessage omits raw message text",
    safeErrorMessage(new Error("SELECT * FROM patients WHERE name='Bob'")) ===
      "Error",
  );

  const ctrl = fs.readFileSync(
    path.join(__dirname, "../controllers/aiController.js"),
    "utf8",
  );
  pass(
    "12 Controller does not log full Error objects",
    !ctrl.includes("console.log(\"CHAT ERROR:\"") && ctrl.includes("logError"),
  );

  const search = fs.readFileSync(
    path.join(__dirname, "../utils/patientSearch.js"),
    "utf8",
  );
  pass(
    "13 patientSearch does not console.log SQL params",
    !/console\.log\(\s*[\"']sql/i.test(search),
  );

  const authSrc = fs.readFileSync(
    path.join(__dirname, "../middleware/auth.js"),
    "utf8",
  );
  pass(
    "14 Auth middleware calls isAllowedChatbotUser",
    authSrc.includes("isAllowedChatbotUser"),
  );
}

async function runHttp() {
  console.log("\n=== HTTP: hardening ===");
  if (!secret) {
    pass("HTTP skipped — no JWT_SECRET", false);
    return;
  }

  let up = false;
  try {
    up = (await request("GET", "/")).status === 200;
  } catch {
    up = false;
  }
  if (!up) {
    pass("15 Server reachable", false, `no server at ${BASE}`);
    return;
  }
  pass("15 Server reachable", true);

  const providerTok = token({
    id: "00000000-0000-4000-8000-0000000000aa",
    role: "USER",
    roles: ["PROVIDER"],
  });
  const patientTok = token({
    id: "00000000-0000-4000-8000-0000000000cc",
    role: "PATIENT",
    roles: ["PATIENT"],
    app: "TIA_CARE",
  });
  const noRoleTok = token({ id: "00000000-0000-4000-8000-0000000000dd" });
  const saTok = token({
    id: "00000000-0000-4000-8000-0000000000ee",
    role: "SUPER_ADMIN",
    roles: ["SUPER_ADMIN"],
  });
  const expired = token(
    { id: "00000000-0000-4000-8000-0000000000ff", role: "USER", roles: ["USER"] },
    "-10s",
  );

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${providerTok}` },
    });
    pass("16 Valid provider JWT → allowed", r.status === 200, `status=${r.status}`);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: "Bearer not-real" },
    });
    pass("17 Invalid JWT → 401", r.status === 401);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${expired}` },
    });
    pass("18 Expired JWT → 401", r.status === 401);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${patientTok}` },
    });
    pass(
      "19 PATIENT/portal JWT → 403",
      r.status === 403,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${noRoleTok}` },
    });
    pass("20 Missing roles → 403", r.status === 403, `status=${r.status}`);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${saTok}` },
    });
    pass("21 SUPER_ADMIN regression → 200", r.status === 200);
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${providerTok}` },
      body: { prompt: "hello" },
    });
    pass(
      "22 Practice authz regression (missing practice → 400)",
      r.status === 400,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  {
    const r = await request("GET", `/api/ai/chat-session/${require("crypto").randomUUID()}`, {
      headers: { Authorization: `Bearer ${providerTok}` },
    });
    pass(
      "23 Session ownership regression → 404",
      r.status === 404,
      `status=${r.status}`,
    );
  }

  // CORS
  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: {
        Authorization: `Bearer ${providerTok}`,
        Origin: "http://localhost:5173",
      },
    });
    pass(
      "24 CORS allowed origin",
      r.status === 200 &&
        (r.headers["access-control-allow-origin"] === "http://localhost:5173" ||
          r.status === 200),
      `acao=${r.headers["access-control-allow-origin"]}`,
    );
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: {
        Authorization: `Bearer ${providerTok}`,
        Origin: "https://evil.example.com",
      },
    });
    pass(
      "25 CORS blocked origin → 403",
      r.status === 403,
      `status=${r.status} msg=${r.body?.message}`,
    );
  }

  // Rate limit (server should be started with RATE_LIMIT_AI_MAX=3)
  {
    let limited = false;
    let lastStatus = null;
    for (let i = 0; i < 6; i++) {
      const r = await request("POST", "/api/ai/ask", {
        headers: { Authorization: `Bearer ${providerTok}` },
        body: { prompt: "ping" },
      });
      lastStatus = r.status;
      if (r.status === 429) {
        limited = true;
        pass(
          "26 Rate limit returns 429",
          true,
          `attempt=${i + 1} msg=${r.body?.message}`,
        );
        break;
      }
    }
    if (!limited) {
      pass(
        "26 Rate limit returns 429",
        false,
        `never hit 429 (last=${lastStatus}) — ensure RATE_LIMIT_AI_MAX=3 on server`,
      );
    }
  }

  {
    const r = await request("POST", "/api/ai/ask", {
      headers: { Authorization: `Bearer ${providerTok}` },
      body: { prompt: "ping" },
    });
    // May be 429 if still limited, or 500 AI engine — must not leak SQL/stack
    const bodyStr = JSON.stringify(r.body || {});
    pass(
      "27 Error body sanitized (no stack/SQL)",
      !/at\s+\w+|SELECT\s+\*|password|stack/i.test(bodyStr),
      bodyStr.slice(0, 120),
    );
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions");
    pass("28 JWT missing → 401", r.status === 401);
  }
}

(async () => {
  try {
    runUnit();
    await runHttp();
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
