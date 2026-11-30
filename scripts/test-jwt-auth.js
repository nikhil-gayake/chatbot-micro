require("dotenv").config();
const jwt = require("jsonwebtoken");
const http = require("http");
const fs = require("fs");
const path = require("path");

const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:19300";
const secret = process.env.JWT_SECRET;

if (!secret) {
  console.error("FAIL | JWT_SECRET missing");
  process.exit(1);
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
            /* keep raw */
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

(async () => {
  const results = [];
  const pass = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
  };

  const userA = "00000000-0000-4000-8000-0000000000aa";
  const userB = "00000000-0000-4000-8000-0000000000bb";
  const tokenA = jwt.sign(
    { id: userA, email: "a@test.com", roles: ["USER"] },
    secret,
    { expiresIn: "16h" },
  );
  const tokenB = jwt.sign(
    { id: userB, email: "b@test.com", roles: ["USER"] },
    secret,
    { expiresIn: "16h" },
  );

  {
    const r = await request("GET", "/");
    pass("1 Health public", r.status === 200, `status=${r.status}`);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions");
    pass(
      "2 No token -> 401",
      r.status === 401,
      `status=${r.status} msg=${r.body && r.body.message}`,
    );
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: "Bearer not-a-real-token" },
    });
    pass("3 Invalid token -> 401", r.status === 401, `status=${r.status}`);
  }

  {
    const expired = jwt.sign({ id: userA, email: "e@t.com" }, secret, {
      expiresIn: "-10s",
    });
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${expired}` },
    });
    pass("4 Expired token -> 401", r.status === 401, `status=${r.status}`);
  }

  {
    const r = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${tokenA}` },
      query: { userId: userB },
    });
    pass(
      "5 Valid token list sessions",
      r.status === 200 && r.body.success === true,
      `status=${r.status}`,
    );
  }

  {
    const listB = await request("GET", "/api/ai/chat-sessions", {
      headers: { Authorization: `Bearer ${tokenB}` },
      query: { userId: userA },
    });
    const sessionsB = listB.body.sessions || [];
    const leaked = sessionsB.some((s) => String(s.created_by) === String(userA));
    pass(
      "6 Spoofed query userId ignored",
      listB.status === 200 && !leaked,
      `status=${listB.status} leaked=${leaked}`,
    );
  }

  {
    const r = await request("POST", "/get-ai-response", { body: { prompt: "hi" } });
    pass(
      "7 No token /get-ai-response -> 401",
      r.status === 401,
      `status=${r.status}`,
    );
  }

  {
    const r = await request(
      "GET",
      "/api/ai/chat-session/00000000-0000-4000-8000-000000000099",
      {
        headers: { Authorization: `Bearer ${tokenA}` },
        query: { userId: userB },
      },
    );
    pass(
      "8 Get session functional with JWT",
      r.status === 200 && r.body.message === "Session not found",
      `status=${r.status} msg=${r.body && r.body.message}`,
    );
  }

  {
    const r = await request(
      "DELETE",
      "/api/ai/chat-session/00000000-0000-4000-8000-000000000099",
      {
        headers: { Authorization: `Bearer ${tokenA}` },
        query: { userId: userB },
      },
    );
    pass(
      "9 Delete session functional with JWT",
      r.status === 200 && r.body.success === true,
      `status=${r.status}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { prompt: "patient with mrn ZZZNOMATCH999", userId: userB },
    });
    pass(
      "10 generate-with-history auth passes (JWT not body.userId)",
      r.status !== 401,
      `status=${r.status} success=${r.body && r.body.success} message=${r.body && (r.body.message || r.body.error)}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/ask", {
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { prompt: "Reply with only: OK" },
    });
    // Auth layer passes when not 401. AI engine success depends on Vertex/Gemini credentials.
    const authOk = r.status !== 401;
    const aiOk =
      r.status === 200 && r.body && r.body.success === true && !!r.body.result;
    pass(
      "11a /api/ai/ask auth accepts valid token",
      authOk,
      `status=${r.status} msg=${r.body && (r.body.message || r.body.error)}`,
    );
    pass(
      "11b /api/ai/ask AI engine returns result",
      aiOk,
      aiOk
        ? "AI result received"
        : `status=${r.status} (auth passed; AI engine unavailable in this environment)`,
    );
  }

  {
    const src = fs.readFileSync(
      path.join(__dirname, "../../Tiamd-plus-frontend/src/lib/api-ai.js"),
      "utf8",
    );
    const ok =
      src.includes('localStorage.getItem("token")') &&
      src.includes("Authorization") &&
      src.includes("getAuthHeaders");
    pass(
      "12 Frontend api-ai.js sends Bearer from localStorage",
      ok,
      ok ? "getAuthHeaders present" : "missing",
    );
  }

  {
    const src = fs.readFileSync(
      path.join(
        __dirname,
        "../../Tiamd-plus-frontend/src/pages/RoundingList/NoteEditor.jsx",
      ),
      "utf8",
    );
    const ok =
      src.includes('localStorage.getItem("token")') &&
      src.includes("Authorization") &&
      src.includes("/get-ai-response");
    pass(
      "13 NoteEditor fetch sends Bearer token",
      ok,
      ok ? "Authorization wired" : "missing",
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log("---");
  console.log(
    `TOTAL: ${results.length}  PASS: ${results.length - failed.length}  FAIL: ${failed.length}`,
  );
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
