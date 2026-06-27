/* =============================================================================
   FILE: background.js

   WHAT THIS FILE DOES:
   This is the extension's "background service worker" - a script that
   runs separately from any webpage, in the background, for as long as
   Chrome needs it. It does two jobs:
     1. When the extension is installed (or Chrome restarts), it creates
        the right-click menu item: "Rephrase to English".
     2. When the user actually CLICKS that menu item, this file sends a
        message over to content.js (the script running on the actual
        webpage) telling it "the user wants to rephrase their selection".

   WHY IT EXISTS:
   Only background scripts can create and listen to browser-level UI
   like the right-click (context) menu. background.js cannot directly
   touch a webpage's text boxes though - that's content.js's job. So
   background.js acts like a "dispatcher": it notices the menu click and
   passes the job along.

   HOW IT INTERACTS WITH OTHER FILES:
   - manifest.json: registers this file as the "service_worker".
   - utils/api.js: loaded into THIS file via importScripts() below, so we
     can call its rephraseText() function directly, in the same global
     scope (no chrome.runtime messaging needed between the two).
   - content.js: 
       1. We send content.js a "REPHRASE_REQUEST" message when the user
          clicks the right-click menu item, telling it "the user wants
          to rephrase their selection".
       2. content.js sends US a "CALL_AI" message back, asking us to
          actually contact the AI (since background.js, not content.js,
          is the safe place to make external network requests - see the
          big comment in utils/api.js for why).
   =============================================================================
*/

// Load the rephraseText() function (and its helpers) from utils/api.js
// into this same file's scope. importScripts() is a special function
// available only inside service workers/background scripts - it is NOT
// the same as a content script's <script> tag, and it does NOT work
// inside content.js or popup.js.
importScripts("utils/api.js");

const BG_LOG_PREFIX = "[WriteRight BG]";

function sendMessageToTab(tabId, payload) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function injectContentScript(tabId) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(
      {
        target: { tabId: tabId },
        files: ["content.js"],
      },
      () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      }
    );
  });
}

async function sendRephraseRequestWithFallback(tabId, payload) {
  try {
    return await sendMessageToTab(tabId, payload);
  } catch (error) {
    const msg = (error && error.message) || "";
    const receiverMissing =
      msg.includes("Receiving end does not exist") ||
      msg.includes("Could not establish connection");

    if (!receiverMissing) {
      throw error;
    }

    console.warn(
      `${BG_LOG_PREFIX} Content script missing in tab ${tabId}. Injecting and retrying.`
    );

    await injectContentScript(tabId);

    // Retry once after successful injection.
    return await sendMessageToTab(tabId, payload);
  }
}

/* -----------------------------------------------------------------------
   STEP 1: CREATE THE RIGHT-CLICK MENU ITEM

   chrome.runtime.onInstalled fires once, automatically, whenever the
   extension is first installed OR updated to a new version. This is the
   recommended place to set up context menu items (instead of doing it
   every single time background.js wakes up), so we don't accidentally
   create duplicate menu entries.
   ----------------------------------------------------------------------- */
chrome.runtime.onInstalled.addListener(() => {
  console.debug(`${BG_LOG_PREFIX} onInstalled triggered, rebuilding context menu`);

  // Rebuild menu safely to avoid duplicate-id errors after updates/reloads.
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      // A unique internal name we use to recognize THIS menu item later.
      id: "rephrase-to-english",

      // The text the user actually sees in the right-click menu.
      title: "Rephrase to English",

      // "selection" means: only SHOW this menu item when the user has
      // text highlighted/selected on the page. It won't appear otherwise.
      contexts: ["selection"],
    });

    if (chrome.runtime.lastError) {
      console.error(
        `${BG_LOG_PREFIX} Failed to create context menu:`,
        chrome.runtime.lastError.message
      );
      return;
    }

    console.debug(`${BG_LOG_PREFIX} Context menu ready`);
  });
});

/* -----------------------------------------------------------------------
   STEP 2: LISTEN FOR THE MENU ITEM BEING CLICKED

   chrome.contextMenus.onClicked fires whenever ANY context menu item
   created by this extension is clicked. We check `info.menuItemId` to
   make sure it's OUR item (useful if you add more menu items later).
   ----------------------------------------------------------------------- */
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "rephrase-to-english") return;

  console.debug(`${BG_LOG_PREFIX} Context menu clicked`, {
    tabId: tab && tab.id,
    selectionLength: (info.selectionText || "").length,
  });

  // Safety check: make sure we actually know which browser tab to talk to.
  if (!tab || !tab.id) {
    console.warn(`${BG_LOG_PREFIX} Missing tab info, cannot send message to content script`);
    return;
  }

  // `info.selectionText` is provided automatically by Chrome - it's the
  // exact text the user had highlighted when they right-clicked.
  // We pass it along to content.js as a helpful fallback/double-check,
  // even though content.js primarily tracks selection itself for more
  // precise replacement (see content.js's lastActiveElement tracking).
  (async () => {
    try {
      const response = await sendRephraseRequestWithFallback(tab.id, {
        action: "REPHRASE_REQUEST",
        text: info.selectionText,
      });

      if (response && !response.success) {
        console.warn(`${BG_LOG_PREFIX} Content script reported failure:`, response.error);
        return;
      }

      console.debug(`${BG_LOG_PREFIX} Content script completed successfully`);
    } catch (error) {
      console.warn(`${BG_LOG_PREFIX} Could not reach page content script.`, error.message);
    }
  })();
});

/* -----------------------------------------------------------------------
   STEP 3: LISTEN FOR content.js ASKING US TO ACTUALLY CALL THE AI.

   content.js cannot safely make the external fetch() call itself (see
   the explanation at the top of utils/api.js), so instead it sends US a
   message of the shape { action: "CALL_AI", text: "..." } and waits for
   our reply. We call rephraseText() (loaded above via importScripts) and
   send the result - or a friendly error message - back.
   ----------------------------------------------------------------------- */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "GEMINI_CALL") {
    fetch(message.url, {
      method: "POST",
      headers: message.headers,
      body: message.body,
    })
      .then((res) => res.json())
      .then((data) => sendResponse({ success: true, data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));

    return true; // keep async
  }

  if (message && message.action === "CALL_AI") {
    console.debug(`${BG_LOG_PREFIX} CALL_AI received`, {
      tabId: sender?.tab?.id,
      textLength: (message.text || "").length,
    });

    const text = (message.text || "").trim();
    if (!text) {
      sendResponse({
        success: false,
        error: "No text provided for rephrasing.",
      });
      return false;
    }

    rephraseText(text)
      .then((englishText) => {
        const cleaned = (englishText || "").trim();
        if (!cleaned) {
          sendResponse({
            success: false,
            error: "AI returned empty text.",
          });
          return;
        }

        console.debug(`${BG_LOG_PREFIX} CALL_AI success`, {
          outputLength: cleaned.length,
        });
        sendResponse({ success: true, text: cleaned });
      })
      .catch((error) => {
        console.error(`${BG_LOG_PREFIX} CALL_AI failed:`, error);
        sendResponse({ success: false, error: error.message });
      });

    // Returning `true` keeps the message channel open so we can call
    // sendResponse() later, after the (slow) network request finishes.
    return true;
  }
});

/* -----------------------------------------------------------------------
   PREMIUM MODE (COMMENTED OUT FOR NOW)
   This shows how you might add MORE context menu items later, one for
   each tone (casual/formal/professional), once Premium Mode is enabled.
   To enable this later:
     1. Uncomment the block below.
     2. Update content.js's message listener to read `message.tone` and
        pass it to a premium rephrase function (see utils/api.js's
        commented-out rephraseTextPremium function).
   ----------------------------------------------------------------------- */

// chrome.runtime.onInstalled.addListener(() => {
//   chrome.contextMenus.create({
//     id: "rephrase-premium-parent",
//     title: "Rephrase to English (Premium)",
//     contexts: ["selection"],
//   });
//   chrome.contextMenus.create({
//     id: "rephrase-premium-casual",
//     parentId: "rephrase-premium-parent",
//     title: "Casual tone",
//     contexts: ["selection"],
//   });
//   chrome.contextMenus.create({
//     id: "rephrase-premium-formal",
//     parentId: "rephrase-premium-parent",
//     title: "Formal tone",
//     contexts: ["selection"],
//   });
//   chrome.contextMenus.create({
//     id: "rephrase-premium-professional",
//     parentId: "rephrase-premium-parent",
//     title: "Professional tone",
//     contexts: ["selection"],
//   });
// });
//
// chrome.contextMenus.onClicked.addListener((info, tab) => {
//   const toneMap = {
//     "rephrase-premium-casual": "casual",
//     "rephrase-premium-formal": "formal",
//     "rephrase-premium-professional": "professional",
//   };
//   const tone = toneMap[info.menuItemId];
//   if (!tone || !tab || !tab.id) return;
//
//   chrome.tabs.sendMessage(tab.id, {
//     action: "REPHRASE_REQUEST_PREMIUM",
//     text: info.selectionText,
//     tone: tone,
//   });
// });
