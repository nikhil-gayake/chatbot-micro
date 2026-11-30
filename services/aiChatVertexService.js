const { GoogleGenAI } = require("@google/genai");


const ai = new GoogleGenAI({
  vertexai: true,
  project: process.env.PROJECT_ID,
  location: process.env.LOCATION,
});

const SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
];

const usageEvents = [];

function noteUsage(response, started) {
  if (process.env.GEMINI_USAGE_TRACE !== "1") return;
  const usage = response?.usageMetadata || {};
  if (usageEvents.length > 40) usageEvents.shift();
  usageEvents.push({
    model: "gemini-2.5-flash",
    ms: Date.now() - started,
    promptTokens: usage.promptTokenCount ?? null,
    outputTokens: usage.candidatesTokenCount ?? null,
    totalTokens: usage.totalTokenCount ?? null,
  });
}

function drainUsageEvents() {
  return usageEvents.splice(0, usageEvents.length);
}

function normalizeToolResponse(response) {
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

async function generateChatInVertex(prompt) {
  const started = Date.now();
  try {
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      config: {
        temperature: 0.4,
        topP: 0.95,
        maxOutputTokens: 8192,
        safetySettings: SAFETY_SETTINGS,
      },
    });

    noteUsage(response, started);
    return response.text;
  } catch (error) {
    const { logError } = require("../utils/safeLog");
    logError("ai.vertex", error);

    throw new Error("VERTEX_CHAT_FAILED");
  }
}

/**
 * Multi-turn generateContent with optional functionDeclarations.
 * Reuses the existing Vertex GoogleGenAI client.
 */
async function generateContentWithToolsInVertex({
  contents,
  functionDeclarations = null,
}) {
  const started = Date.now();
  try {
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

    noteUsage(response, started);
    return normalizeToolResponse(response);
  } catch (error) {
    const { logError } = require("../utils/safeLog");
    logError("ai.vertex.tools", error);
    throw new Error("VERTEX_CHAT_FAILED");
  }
}

module.exports = {
  generateChatInVertex,
  generateContentWithToolsInVertex,
  drainUsageEvents,
};