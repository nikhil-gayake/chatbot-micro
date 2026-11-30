const {
  generateChatInVertex,
  generateContentWithToolsInVertex,
} = require("./aiChatVertexService");
const {
  generateChatInGenAI,
  generateContentWithToolsInGenAI,
} = require("./aiChatGenService");
const { logInfo, logError } = require("../utils/safeLog");

async function runChatEngine(prompt) {
  const engine = process.env.AI_ENGINE;

  try {
    if (engine === "VERTEX") {
      logInfo("ai.engine", { engine: "VERTEX" });
      return await generateChatInVertex(prompt);
    }

    if (engine === "GENAI") {
      logInfo("ai.engine", { engine: "GENAI" });
      return await generateChatInGenAI(prompt);
    }

    throw new Error(
      `Unknown AI_ENGINE: "${engine}". Use VERTEX or GENAI`,
    );
  } catch (error) {
    logError("ai.engine", error, { engine: engine || "unset" });
    throw error;
  }
}

/**
 * Tool-aware generateContent via the configured AI_ENGINE client.
 * Does not create a duplicate Gemini client.
 */
async function runChatEngineWithTools({
  contents,
  functionDeclarations = null,
}) {
  const engine = process.env.AI_ENGINE;

  try {
    if (engine === "VERTEX") {
      logInfo("ai.engine.tools", { engine: "VERTEX" });
      return await generateContentWithToolsInVertex({
        contents,
        functionDeclarations,
      });
    }

    if (engine === "GENAI") {
      logInfo("ai.engine.tools", { engine: "GENAI" });
      return await generateContentWithToolsInGenAI({
        contents,
        functionDeclarations,
      });
    }

    throw new Error(
      `Unknown AI_ENGINE: "${engine}". Use VERTEX or GENAI`,
    );
  } catch (error) {
    logError("ai.engine.tools", error, { engine: engine || "unset" });
    throw error;
  }
}

module.exports = { runChatEngine, runChatEngineWithTools };
