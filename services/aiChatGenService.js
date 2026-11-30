const { GoogleGenAI } = require("@google/genai");

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
});

const SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HATE_SPEECH",       threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT",  threshold: "OFF" },
  { category: "HARM_CATEGORY_HARASSMENT",         threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",  threshold: "OFF" },
];

const MAX_RETRIES = 1;

// ── Classify the error ────────────────────────────────────────────────────────
function classifyError(error) {
  // The SDK puts the HTTP status code on error.status (number)
  // AND embeds the raw JSON body in error.message
  const status = error?.status;
  const msg    = String(error?.message || "");

  if (status === 429 || msg.includes('"code":429') || msg.includes("RESOURCE_EXHAUSTED")) {
    return "QUOTA";
  }
  if (status === 503 || msg.includes('"code":503') || msg.includes("UNAVAILABLE")) {
    return "UNAVAILABLE";
  }
  if (status === 500 || msg.includes('"code":500')) {
    return "SERVER_ERROR";
  }
  return "OTHER";
}

// ── Extract retryDelay from the structured error body ─────────────────────────
// Google sends:  {"error":{"details":[{"@type":"...RetryInfo","retryDelay":"13s"}]}}
function parseRetryDelaySec(error) {
  try {
    const msg = String(error?.message || "");
    // The message IS the raw JSON body — parse it
    const body = JSON.parse(msg);
    const details = body?.error?.details || [];
    const retryInfo = details.find(
      (d) => d["@type"] === "type.googleapis.com/google.rpc.RetryInfo"
    );
    if (retryInfo?.retryDelay) {
      // "13s" or "13.533s" → ceiling integer seconds
      return Math.ceil(parseFloat(retryInfo.retryDelay)) || 15;
    }
  } catch {
    // message was not pure JSON — fall through
  }

  // Fallback: scan the raw string for a number before "s"
  const match = String(error?.message || "").match(/retryDelay[^0-9]*([0-9.]+)s/);
  if (match) return Math.ceil(parseFloat(match[1])) || 15;

  return 15; // safe default
}

// ── How long to wait before the next attempt ─────────────────────────────────
function waitMsFor(errorType, error, attempt) {
  if (errorType === "QUOTA") {
    // Honour the server's suggested delay
    return parseRetryDelaySec(error) * 1000;
  }
  // 503 / 500: exponential backoff — 5 s, 15 s, 45 s
  return Math.min(5000 * Math.pow(3, attempt - 1), 60_000);
}

function logUsage(response) {
  const inputTokens  = response.usageMetadata?.promptTokenCount     || 0;
  const outputTokens = response.usageMetadata?.candidatesTokenCount || 0;
  const totalTokens  = response.usageMetadata?.totalTokenCount      || 0;
  const inputCost    = (inputTokens  / 1_000_000) * 0.30;
  const outputCost   = (outputTokens / 1_000_000) * 2.50;

  console.log("====================================");
  console.log("Input Tokens  :", inputTokens);
  console.log("Output Tokens :", outputTokens);
  console.log("Total Tokens  :", totalTokens);
  console.log("Input Cost    : $", inputCost.toFixed(8));
  console.log("Output Cost   : $", outputCost.toFixed(8));
  console.log("Total Cost    : $", (inputCost + outputCost).toFixed(8));
  console.log("====================================");
}

function normalizeToolResponse(response) {
  logUsage(response);
  const functionCalls = Array.isArray(response.functionCalls)
    ? response.functionCalls
    : [];
  const modelContent = response.candidates?.[0]?.content || null;
  return {
    text: response.text || "",
    functionCalls,
    modelContent,
  };
}

// ── Single raw call ───────────────────────────────────────────────────────────
async function callGemini(prompt) {
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: {
      temperature:     0.4,
      topP:            0.95,
      maxOutputTokens: 8192,
      safetySettings:  SAFETY_SETTINGS,
    },
  });

  logUsage(response);
  return response.text;
}

/**
 * Multi-turn generateContent with optional functionDeclarations (@google/genai ^2.4).
 * Reuses the same GoogleGenAI client — does not create a second client.
 */
async function generateContentWithToolsInGenAI({
  contents,
  functionDeclarations = null,
}) {
  const config = {
    temperature: 0.4,
    topP: 0.95,
    maxOutputTokens: 8192,
    safetySettings: SAFETY_SETTINGS,
  };

  if (
    Array.isArray(functionDeclarations) &&
    functionDeclarations.length > 0
  ) {
    config.tools = [{ functionDeclarations }];
  }

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents,
    config,
  });

  return normalizeToolResponse(response);
}

// ── Main export: up to MAX_RETRIES attempts with smart backoff ────────────────
async function generateChatInGenAI(prompt) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await callGemini(prompt);
    } catch (error) {
      lastError = error;
      const type = classifyError(error);

      const retryable = type === "QUOTA" || type === "UNAVAILABLE" || type === "SERVER_ERROR";

      if (retryable && attempt < MAX_RETRIES) {
        const waitMs  = waitMsFor(type, error, attempt);
        const waitSec = (waitMs / 1000).toFixed(1);
        const { logWarn } = require("../utils/safeLog");
        logWarn("ai.genai.retry", { type, attempt, max: MAX_RETRIES, waitSec });
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      // All retries exhausted or non-retryable error
      const { logError } = require("../utils/safeLog");
      logError("ai.genai", error, { type });

      if (type === "QUOTA") {
        throw new Error(
          "AI_QUOTA_EXCEEDED: The AI service is temporarily rate-limited. " +
          "Please wait a moment and try again."
        );
      }
      if (type === "UNAVAILABLE") {
        throw new Error(
          "AI_UNAVAILABLE: The AI service is experiencing high demand. " +
          "Please try again in a few seconds."
        );
      }

      throw new Error("GENAI_CHAT_FAILED");
    }
  }
}

module.exports = {
  generateChatInGenAI,
  generateContentWithToolsInGenAI,
};
