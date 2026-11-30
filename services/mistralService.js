const axios = require("axios");

const MISTRAL_API_URL = "https://api.mistral.ai/v1/chat/completions";

const MODELS = {
  SMALL: "mistral-small",
  LARGE: "mistral-large-latest"
};

const LENGTH_THRESHOLD = 1900;

const getMistralResponse = async (prompt) => {
  try {
        const promptLength = prompt.length;
    const selectedModel = promptLength > LENGTH_THRESHOLD ? MODELS.LARGE : MODELS.SMALL;

    
    
    const response = await axios.post(
      MISTRAL_API_URL,
      {
        // model: "mistral-small",
        // model: "mistral-large-latest",
           model: selectedModel,
        messages: [
          {
            role: "user",
            content: prompt,
          },
        ],
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.MISTRAL_API_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );

    return response.data.choices[0].message.content;
  } catch (error) {
    console.error(
      "Mistral Service Error:",
      error.response?.data || error.message
    );
    throw new Error("Mistral AI request failed");
  }
};

module.exports = { getMistralResponse };
