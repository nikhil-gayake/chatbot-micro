require("dotenv").config();
const { MODEL, DIMENSIONS, embedClinicalText } = require("../services/vector/clinicalEmbeddingService");

(async () => {
  const document = await embedClinicalText(
    "Synthetic note: The patient has a documented penicillin allergy.",
    "RETRIEVAL_DOCUMENT",
  );
  const query = await embedClinicalText(
    "Which allergy is documented in the synthetic note?",
    "RETRIEVAL_QUERY",
  );
  console.log(JSON.stringify({
    model: MODEL,
    location: process.env.CLINICAL_EMBEDDING_LOCATION || "us",
    dimensions: DIMENSIONS,
    documentDimensions: document.length,
    queryDimensions: query.length,
  }));
})().catch((error) => {
  console.error("Synthetic embedding probe failed", error?.code || error?.name || "Error");
  process.exitCode = 1;
});
