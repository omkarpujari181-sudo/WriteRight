/* =============================================================================
   FILE: utils/api.js

   PURPOSE:
   Send selected text to Gemini and return only a clean English sentence.

   ARCHITECTURE:
   This file is loaded by background.js via importScripts(). The network
   call happens in the service worker context, which is the correct place
   for external API requests in a Chrome extension.
   ============================================================================= */

const GEMINI_DEFAULT_MODEL = "gemini-2.0-flash";
const GEMINI_DEFAULT_ENDPOINT_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";
const REQUEST_TIMEOUT_MS = 30000;

const API_LOG_PREFIX = "[WriteRight API]";

const REPHRASE_PROMPT = `
You are an expert English assistant.

Convert the following text into clear, natural, grammatically correct English.

The input may be:

* Any Indian language (Hindi, Marathi, Tamil, etc.)
* Phonetic typing (e.g., "yenare ka")
* Mixed language (Hinglish, etc.)
* Informal or incorrect grammar

Instructions:

* Preserve original meaning
* Fix grammar and clarity
* Keep tone natural

STRICT:

* Return ONLY the final sentence
* No JSON
* No explanation
* No quotes

TEXT:
{{TEXT}}
`;

function parseHtmlTitle(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match && match[1] ? match[1].trim() : "";
}

function getCorporateBlockErrorMessage(bodyText, responseUrl) {
  const lowerText = (bodyText || "").toLowerCase();
  const lowerUrl = (responseUrl || "").toLowerCase();

  const isZscalerIntercept =
    lowerText.includes("zscaler") ||
    lowerText.includes("browser isolation") ||
    lowerText.includes("redirect.isolation.zscaler.com") ||
    lowerUrl.includes("zscaler") ||
    lowerUrl.includes("isolation");

  if (!isZscalerIntercept) return "";

  const title = parseHtmlTitle(bodyText);
  return (
    "Request blocked by Zscaler Browser Isolation" +
    (title ? ` (${title})` : "") +
    ". This extension cannot bypass corporate security policy. Ask IT to allow Gemini API access."
  );
}

function safeParseJson(rawText, responseUrl) {
  const trimmed = (rawText || "").trim();

  if (!trimmed) {
    throw new Error("API returned empty response body.");
  }

  const corporateBlockMessage = getCorporateBlockErrorMessage(trimmed, responseUrl);
  if (corporateBlockMessage) {
    throw new Error(corporateBlockMessage);
  }

  // Required defensive parsing: parse from response.text(), not response.json().
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    console.error(`${API_LOG_PREFIX} Invalid JSON response:`, rawText);
    throw new Error("API did not return JSON");
  }
}

function normalizeText(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^\s*["']|["']\s*$/g, "");
}

function getSafeEndpointBase(rawValue) {
  const candidate = (rawValue || "").trim() || GEMINI_DEFAULT_ENDPOINT_BASE;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") {
      throw new Error("Only https endpoints are allowed.");
    }
    return parsed.toString();
  } catch (error) {
    console.warn(`${API_LOG_PREFIX} Invalid endpoint in settings. Using default.`, error.message);
    return GEMINI_DEFAULT_ENDPOINT_BASE;
  }
}

function buildGeminiUrl(endpointBase, apiKey) {
  const url = new URL(endpointBase);
  url.searchParams.set("key", apiKey);
  return url.toString();
}

async function getApiSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["geminiApiKey"], (res) => {
      if (chrome.runtime.lastError) {
        console.error(
          `${API_LOG_PREFIX} Failed to read API settings from storage:`,
          chrome.runtime.lastError.message
        );
        resolve({
          apiKey: "",
          apiUrl: GEMINI_DEFAULT_ENDPOINT_BASE,
          model: GEMINI_DEFAULT_MODEL,
        });
        return;
      }

      const apiKey = res.geminiApiKey;
      resolve({
        apiKey: apiKey || "",
        apiUrl: GEMINI_DEFAULT_ENDPOINT_BASE,
        model: GEMINI_DEFAULT_MODEL,
      });
    });
  });
}

function buildPrompt(rawText) {
  return REPHRASE_PROMPT.replace("{{TEXT}}", rawText);
}

async function callGemini(apiKey, endpointBase, model, prompt, rawText) {
  const abortController = new AbortController();
  const timeoutId = setTimeout(() => abortController.abort(), REQUEST_TIMEOUT_MS);

  const BASE_URL = endpointBase;
  const finalUrl = `${BASE_URL}?key=${encodeURIComponent(apiKey)}`;
  const normalizedModel = (model || "").trim() || GEMINI_DEFAULT_MODEL;

  let response;
  try {
    response = await fetch(finalUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      // Keep prompt logic unchanged; only map it to the required request field.
      body: JSON.stringify({
        contents: [{
          parts: [{ text: prompt }]
        }]
      }),
      signal: abortController.signal,
    });
  } catch (networkError) {
    if (networkError && networkError.name === "AbortError") {
      throw new Error("Gemini request timed out. Please check your connection and try again.");
    }

    console.error(`${API_LOG_PREFIX} Network error while calling Gemini:`, networkError);
    throw new Error("Could not reach Gemini API. Please check your internet connection.");
  } finally {
    clearTimeout(timeoutId);
  }

  const raw = await response.text();

  console.debug(`${API_LOG_PREFIX} Raw response received`, {
    endpointBase: endpointBase,
    finalUrl: response.url,
    model: normalizedModel,
    inputLength: rawText.length,
    status: response.status,
    ok: response.ok,
    preview: raw.slice(0, 300),
  });

  if (response.status === 403) {
    throw new Error("Network blocking Gemini API (Zscaler likely)");
  }

  if (!response.ok) {
    console.error(`${API_LOG_PREFIX} Gemini error response body:`, raw);
  }

  const lowerRaw = (raw || "").toLowerCase();
  if (
    lowerRaw.includes("zscaler") ||
    lowerRaw.includes("browser isolation") ||
    lowerRaw.includes("<!doctype html")
  ) {
    throw new Error("Network blocking Gemini API (Zscaler likely)");
  }

  const data = safeParseJson(raw, response.url);

  if (!response.ok) {
    const apiMessage = data?.error?.message || data?.message || "Unknown API error";
    throw new Error(`Gemini API error (${response.status}): ${apiMessage}`);
  }

  return data;
}

async function rephraseText(rawText) {
  if (!rawText || rawText.trim().length === 0) {
    throw new Error("No text was selected. Please select some text first.");
  }

  const settings = await getApiSettings();
  const apiKey = (settings.apiKey || "").trim();
  const endpointBase = getSafeEndpointBase(settings.apiUrl);
  const model = (settings.model || "").trim() || GEMINI_DEFAULT_MODEL;

  if (!apiKey) {
    throw new Error("No Gemini API key found. Open extension settings and save your key.");
  }

  // If user kept an old endpoint with another model, auto-normalize endpoint from model.
  let finalEndpointBase = endpointBase;
  if (!endpointBase.includes("/models/") || !endpointBase.includes(":generateContent")) {
    finalEndpointBase =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  }

  const prompt = buildPrompt(rawText);
  const data = await callGemini(apiKey, finalEndpointBase, model, prompt, rawText);

  const output = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  const cleaned = normalizeText(output);

  if (!cleaned) {
    console.error(`${API_LOG_PREFIX} Empty Gemini output payload:`, data);
    throw new Error("Gemini returned empty output. Please try again.");
  }

  return cleaned;
}
