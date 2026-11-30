/**
 * Slice 01 Step 1.5 — Intent Classification & Risk-Aware Routing tests
 *
 * Usage:
 *   INTENT_USE_GEMINI=0 node scripts/test-intent-routing.js
 * Optional HTTP:
 *   TEST_BASE_URL=http://127.0.0.1:19300 INTENT_USE_GEMINI=0 node scripts/test-intent-routing.js
 */

require("dotenv").config();
process.env.INTENT_USE_GEMINI = process.env.INTENT_USE_GEMINI || "0";

const jwt = require("jsonwebtoken");
const http = require("http");

const {
  INTENTS,
  RISK,
  classifyQuestion,
  classifyIntentDeterministic,
  classifyIntent,
  applySafeFallback,
  buildWorkflowActionResponse,
  createIntentResult,
} = require("../router/questionRouter");

const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:19300";
const secret = process.env.JWT_SECRET;

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
};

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
  console.log("\n=== UNIT: deterministic intents ===");

  {
    const r = classifyIntentDeterministic("hello");
    pass(
      "1 GENERAL greeting",
      r.intent === INTENTS.GENERAL &&
        r.requiresPatient === false &&
        r.actionRequested === false &&
        r.riskLevel === RISK.R0_READ,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic("Find patient John Smith");
    pass(
      "2 PATIENT_LOOKUP",
      r.intent === INTENTS.PATIENT_LOOKUP &&
        r.retrievalScope === "patient_search" &&
        r.actionRequested === false,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic(
      "What medications is the patient on?",
    );
    pass(
      "3 CLINICAL_QA medications",
      r.intent === INTENTS.CLINICAL_QA &&
        r.requiresPatient === true &&
        r.requiresClinicalRetrieval === true,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic("encounter list");
    pass(
      "3b ENCOUNTER_LIST",
      r.intent === INTENTS.ENCOUNTER_LIST &&
        r.requiresPatient === true &&
        r.retrievalScope === "patient_encounters",
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic(
      "Prepare a progress note for this patient",
    );
    pass(
      "4 NOTE progress note",
      r.intent === INTENTS.NOTE && r.riskLevel === RISK.R0_READ,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic(
      "Is the patient ready for discharge today?",
    );
    pass(
      "5 DISCHARGE",
      r.intent === INTENTS.DISCHARGE,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic(
      "How many patients were admitted this week?",
    );
    pass(
      "6 ANALYTICS",
      r.intent === INTENTS.ANALYTICS && r.requiresPatient === false,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic("Please sign the note for this encounter");
    pass(
      "7 WORKFLOW_ACTION sign",
      r.intent === INTENTS.WORKFLOW_ACTION &&
        r.actionRequested === true &&
        r.riskLevel === RISK.R1_ACTION &&
        r.requiresClinicalRetrieval === false,
      JSON.stringify(r),
    );
  }

  {
    // Mentioning patient alone is not a lookup
    const r = classifyIntentDeterministic(
      "The patient has improved over the last 24 hours",
    );
    pass(
      "8 patient mention is CLINICAL_QA not lookup",
      r.intent === INTENTS.CLINICAL_QA,
      JSON.stringify(r),
    );
  }

  {
    const r = classifyIntentDeterministic(
      "Please review the clinical situation carefully regarding comorbidities and trajectory",
    );
    pass(
      "9 ambiguous / low-confidence flagged",
      r.ambiguous === true && r.confidence < 0.55,
      JSON.stringify(r),
    );
  }

  {
    const low = createIntentResult({
      intent: INTENTS.GENERAL,
      confidence: 0.4,
      ambiguous: true,
      reason: "test",
      source: "rules",
    });
    const fbPatient = applySafeFallback(low, { hasPatientContext: true });
    const fbNone = applySafeFallback(low, { hasPatientContext: false });
    pass(
      "10 fallback with patient → CLINICAL_QA",
      fbPatient.intent === INTENTS.CLINICAL_QA && fbPatient.source === "fallback",
    );
    pass(
      "11 fallback without patient → GENERAL",
      fbNone.intent === INTENTS.GENERAL && fbNone.source === "fallback",
    );
  }

  {
    const msg = buildWorkflowActionResponse(
      classifyIntentDeterministic("prescribe metformin"),
    );
    pass(
      "12 workflow response is non-executing",
      /cannot execute/i.test(msg) &&
        /no database write was performed/i.test(msg) &&
        !/executing write/i.test(msg),
      msg.slice(0, 80),
    );
  }

  {
    // Backward compatible string API
    pass(
      "13 classifyQuestion returns string intent",
      classifyQuestion("prepare a soap note") === "NOTE" &&
        classifyQuestion("sign the note") === "WORKFLOW_ACTION",
    );
  }

  {
    const asyncResult = await classifyIntent("hello there", {
      useGemini: false,
      hasPatientContext: false,
    });
    pass(
      "14 classifyIntent async without Gemini",
      asyncResult.intent === INTENTS.GENERAL,
      JSON.stringify(asyncResult),
    );
  }

  {
    // NOTE drafting vs workflow: create a note is NOTE, not write-back
    const note = classifyIntentDeterministic("create a progress note");
    const write = classifyIntentDeterministic("update the chart with new diagnosis");
    pass(
      "15 distinguish note draft vs chart write",
      note.intent === INTENTS.NOTE &&
        write.intent === INTENTS.WORKFLOW_ACTION,
      `note=${note.intent} write=${write.intent}`,
    );
  }

  {
    const structured = classifyIntentDeterministic("find patient by MRN");
    pass(
      "16 structured fields present",
      structured.intent &&
        typeof structured.confidence === "number" &&
        typeof structured.requiresPatient === "boolean" &&
        typeof structured.requiresClinicalRetrieval === "boolean" &&
        structured.retrievalScope &&
        structured.riskLevel &&
        typeof structured.actionRequested === "boolean" &&
        structured.reason,
    );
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
      "H2 generic /ask still works",
      r.status !== 401 && r.status !== 403 && r.status !== 400,
      `status=${r.status}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: { prompt: "hello" },
    });
    pass(
      "H3 missing practice still enforced",
      r.status === 400,
      `status=${r.status}`,
    );
  }

  {
    const r = await request("POST", "/api/ai/generate-with-history", {
      headers: auth,
      body: {
        prompt: "sign the note",
        practiceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    });
    // Unauthorized practice first, or if somehow allowed must not write
    pass(
      "H4 unauthorized practice / no write",
      r.status === 403 ||
        (r.status === 200 && r.body?.executed === false),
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
      "H5 session ownership / practice fail-closed",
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
