const { GoogleGenAI } = require("@google/genai");

const MODEL = "gemini-embedding-2";
const DIMENSIONS = 768;

function retrievalInput(text, taskType) {
  return taskType === "RETRIEVAL_QUERY"
    ? `task: question answering | query: ${text}`
    : `title: Clinical note summary | text: ${text}`;
}

function validateEmbedding(values) {
  if (!Array.isArray(values) || values.length !== DIMENSIONS ||
      values.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error("INVALID_CLINICAL_EMBEDDING");
  }
  return values;
}

async function embedClinicalText(text, taskType, client) {
  if (typeof text !== "string" || !text.trim()) {
    throw new TypeError("Clinical embedding text is required");
  }
  if (!(["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"].includes(taskType))) {
    throw new TypeError("Unsupported clinical embedding task type");
  }
  const ai = client || new GoogleGenAI({
    vertexai: true,
    project: process.env.PROJECT_ID,
    location: process.env.CLINICAL_EMBEDDING_LOCATION || "us",
  });
  const response = await ai.models.embedContent({
    model: MODEL,
    contents: retrievalInput(text, taskType),
    config: { outputDimensionality: DIMENSIONS },
  });
  return validateEmbedding(response.embeddings?.[0]?.values);
}

module.exports = { MODEL, DIMENSIONS, retrievalInput, validateEmbedding, embedClinicalText };
