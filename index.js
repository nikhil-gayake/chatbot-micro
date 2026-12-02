const express = require("express");
const cors = require("cors");
const { performance } = require("node:perf_hooks");

require("dotenv").config();

// Register read-only Gemini tools at process start (idempotent)
require("./services/tools/readOnlyClinicalTools");

const db = require("./config/db");
const authMiddleware = require("./middleware/auth");
const { createRateLimiter } = require("./middleware/rateLimit");

const { askAI } = require("./controllers/aiController");

const aiRoutes = require("./routes/aiRoutes");
const clinicalVectorRoutes = require("./routes/clinicalVectorRoutes");
const { startClinicalVectorWorker } = require("./services/vector/clinicalVectorWorker");
const { startClinicalBm25RefreshWorker } = require("./services/bm25/clinicalBm25Indexer");

const app = express();

// --------------------------------------------------
// CORS — allow only configured frontend origins
// --------------------------------------------------
const defaultOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "https://tiamdplus.databin.in",
  "https://stg.tiamdplus.databin.in",
  "https://stg-my.tiamd.com",
  "https://stg-my.tiamd.com/"
];

const envOrigins = String(process.env.CORS_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = new Set([...defaultOrigins, ...envOrigins]);

// app.use(
//   cors({
//     origin(origin, callback) {
//       // Non-browser clients (no Origin) — allow; browser must match allowlist
//       if (!origin) return callback(null, true);
//       if (allowedOrigins.has(origin)) return callback(null, true);
//       return callback(new Error("CORS_NOT_ALLOWED"));
//     },
//     credentials: true,
//     allowedHeaders: [
//       "Content-Type",
//       "Authorization",
//       "X-Request-Id",
//       "X-Practice-Id",
//       "X-Location-Id",
//       "X-Fo-Location-Id",
//     ],
//     methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
//   }),
// );


// --------------------------------------------------
// CORS — Allow ALL origins
// --------------------------------------------------
app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Request-Id",
      "X-Practice-Id",
      "X-Location-Id",
      "X-Fo-Location-Id",
    ],
  })
);

app.use(
  express.json({
    limit: process.env.JSON_BODY_LIMIT || "5mb",
  }),
);

app.use(
  express.urlencoded({
    extended: true,
  }),
);

if (process.env.RAG_LATENCY_LOG_ENABLED === "true") {
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api/ai/")) return next();
    const started = performance.now();
    res.on("finish", () => {
      console.log(JSON.stringify({
        scope: "ai.request_latency",
        route: req.route?.path || "unmatched",
        status: res.statusCode,
        durationMs: Math.round(performance.now() - started),
      }));
    });
    next();
  });
}

app.get("/", (req, res) => {
 return res.send("Chatbot Server V1 is running 🚀 ");
});

if (!process.env.JWT_SECRET) {
  console.error(
    "❌ JWT_SECRET is not configured — authenticated routes will reject requests",
  );
}

const aiWindowMs = parseInt(process.env.RATE_LIMIT_AI_WINDOW_MS || `${60 * 1000}`, 10);
const aiMax = parseInt(process.env.RATE_LIMIT_AI_MAX || "30", 10);

const legacyAskRateLimit = createRateLimiter({
  windowMs: aiWindowMs,
  max: aiMax,
  message: "Too many AI requests. Please try again later.",
});

app.use("/api/ai/rag", authMiddleware, clinicalVectorRoutes);
app.use("/api/ai", authMiddleware, aiRoutes);

app.post("/get-ai-response", authMiddleware, legacyAskRateLimit, askAI);

// CORS rejection → safe JSON (must be after routes that may call next(err))
app.use((err, req, res, next) => {
  if (err && err.message === "CORS_NOT_ALLOWED") {
    return res.status(403).json({
      success: false,
      message: "Origin not allowed",
    });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      message: "Request body too large",
    });
  }
  if (err && err.name === "MulterError" && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      success: false,
      message: "File too large. Maximum size is 10 MB.",
    });
  }
  console.error(
    JSON.stringify({
      level: "error",
      scope: "express",
      ts: new Date().toISOString(),
      error: err?.name || "Error",
    }),
  );
  return res.status(500).json({
    success: false,
    message: "Something went wrong",
  });
});

// ---------------- DB CONNECTION TEST ----------------

(async () => {
  try {
    const pool = await db.getPool();

    await pool.execute("SELECT 1");

    console.log("✅ PostgreSQL Connected");
    startClinicalVectorWorker();
    startClinicalBm25RefreshWorker();
  } catch (err) {
    console.log("❌ PostgreSQL Connection Failed");
  }
})();

// ---------------- SERVER ----------------

const port = process.env.PORT || 9300;

app.listen(port, () => {
  console.log(
    `Server running on http://localhost:${port}`
  );
});
