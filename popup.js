const apiKeyInput = document.getElementById("api-key-input");
const apiEndpointInput = document.getElementById("api-endpoint-input");
const apiModelInput = document.getElementById("api-model-input");
const saveButton = document.getElementById("save-button");
const statusMessage = document.getElementById("status-message");

const DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";
const DEFAULT_MODEL = "gemini-2.0-flash";

const POPUP_LOG_PREFIX = "[WriteRight Popup]";

function showStatus(message, isSuccess) {
  statusMessage.textContent = message;
  statusMessage.className = "status " + (isSuccess ? "success" : "error");
}

function clearStatus() {
  statusMessage.textContent = "";
  statusMessage.className = "status";
}

function isLikelyGeminiKey(value) {
  return typeof value === "string" && value.trim().length >= 20;
}

function validateEndpointUrl(value) {
  if (!value) return { ok: true, normalized: "" };

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "Endpoint must start with https:// for security." };
    }

    return { ok: true, normalized: parsed.toString() };
  } catch (error) {
    return {
      ok: false,
      error:
        "Endpoint URL is invalid. Example: https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent",
    };
  }
}

function loadSettings() {
  chrome.storage.local.get(
    ["geminiApiKey"],
    (result) => {
      if (chrome.runtime.lastError) {
        console.error(
          `${POPUP_LOG_PREFIX} Failed to load settings:`,
          chrome.runtime.lastError.message
        );
        showStatus("Could not load saved settings. Please try again.", false);
        return;
      }

      const key = result.geminiApiKey || "";
      const apiUrl = DEFAULT_ENDPOINT;
      const model = DEFAULT_MODEL;

      apiKeyInput.value = key;
      apiEndpointInput.value = apiUrl;
      apiModelInput.value = model;

      if (key) {
        showStatus("Saved settings loaded.", true);
      }
    }
  );
}

function saveSettings() {
  const token = apiKeyInput.value;
  const cleanKey = token.trim();
  const endpointCandidate = apiEndpointInput.value.trim();
  const model = apiModelInput.value.trim();

  if (!cleanKey || cleanKey.length < 20) {
    showStatus("Please enter a Gemini API key.", false);
    return;
  }

  if (!isLikelyGeminiKey(cleanKey)) {
    showStatus("Please enter a valid API key", false);
    return;
  }

  if (!model) {
    showStatus("Please enter a model name.", false);
    return;
  }

  const endpointCheck = validateEndpointUrl(endpointCandidate || DEFAULT_ENDPOINT);
  if (!endpointCheck.ok) {
    showStatus(endpointCheck.error, false);
    return;
  }

  saveButton.disabled = true;
  showStatus("Saving...", true);

  chrome.storage.local.set(
    {
      geminiApiKey: cleanKey,
    },
    () => {
      saveButton.disabled = false;
      if (chrome.runtime.lastError) {
        console.error(
          `${POPUP_LOG_PREFIX} Failed to save settings:`,
          chrome.runtime.lastError.message
        );
        showStatus("Could not save settings: " + chrome.runtime.lastError.message, false);
        return;
      }

      showStatus("Saved! You can now use rephrase.", true);
    }
  );
}

saveButton.addEventListener("click", saveSettings);

apiKeyInput.addEventListener("input", clearStatus);
apiEndpointInput.addEventListener("input", clearStatus);
apiModelInput.addEventListener("input", clearStatus);

apiKeyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    saveSettings();
  }
});

loadSettings();

/* -----------------------------------------------------------------------
   PREMIUM MODE (COMMENTED OUT FOR NOW)
   This shows how you would save the user's chosen default tone
   (casual/formal/professional) once the <select id="tone-select"> in
   popup.html is uncommented and Premium Mode is enabled.
   ----------------------------------------------------------------------- */

// const toneSelect = document.getElementById("tone-select");
//
// // Load any previously saved tone preference.
// chrome.storage.local.get(["preferredTone"], (result) => {
//   if (result.preferredTone) {
//     toneSelect.value = result.preferredTone;
//   }
// });
//
// // Save the tone whenever the user changes the dropdown.
// toneSelect.addEventListener("change", () => {
//   chrome.storage.local.set({ preferredTone: toneSelect.value });
// });
