/* =============================================================================
   FILE: content.js

   WHAT THIS FILE DOES:
   This file is injected into EVERY webpage you visit (WhatsApp Web,
   LinkedIn, Gmail, etc. - because manifest.json says "matches": ["<all_urls>"]).
   Its job is to:
     1. Keep track of WHICH text box you last clicked/typed in, and WHERE
        your text selection is, so we know exactly what to replace later.
     2. Listen for a message from background.js telling us the user
        clicked "Rephrase to English" in the right-click menu.
     3. Call rephraseText() (defined in utils/api.js, loaded just before
        this file - see manifest.json) to get the English version.
     4. Replace the selected text in the page with that English version.

   WHY IT EXISTS:
   background.js (the extension's "brain") cannot directly touch a
   webpage's HTML - only a content script like this one, which lives
   INSIDE the webpage, can read/write text boxes, text areas, and
   "contenteditable" elements (the kind WhatsApp Web and LinkedIn use
   instead of normal <textarea> boxes).

   HOW IT INTERACTS WITH OTHER FILES:
   - background.js: sends this file a message of the shape
       { action: "REPHRASE_REQUEST" }
     whenever the user clicks the right-click menu item. This file then
     sends background.js a SEPARATE message ({ action: "CALL_AI" }) to
     ask it to actually contact the AI (background.js does the network
     call, not this file - see the explanation inside utils/api.js for
     why content scripts shouldn't make that call directly).
   =============================================================================
*/

/* -----------------------------------------------------------------------
   STEP 1: TRACK THE LAST ACTIVE EDITABLE ELEMENT AND SELECTION

   Why do we need this?
   When the user RIGHT-CLICKS, the browser briefly shows a context menu.
   Clicking a menu item can shift focus away from the text box for a
   moment. So instead of relying on "whatever is focused right now" at
   the exact instant the menu item is clicked, we constantly save a
   reference to the box and exact selection the user was working in,
   updated every time they click or release a key inside an editable
   area. That way, when the message arrives, we know exactly where to
   put the replacement text back.
   ----------------------------------------------------------------------- */

// Will hold the actual DOM element (input, textarea, or contenteditable div)
// that the user last interacted with.
let lastActiveElement = null;

// For normal <input>/<textarea> boxes, we also remember exactly which
// characters (by position) were selected, so we can replace just that part.
let lastSelectionStart = null;
let lastSelectionEnd = null;

// For "contenteditable" elements (WhatsApp Web, LinkedIn, Gmail use these
// instead of plain <textarea>), the browser tracks selections using a
// "Range" object instead of simple start/end numbers. We save a CLONE of
// that range so we can restore/use it later even after focus changes.
let lastEditableRange = null;
let lastEditableRoot = null;

const CS_LOG_PREFIX = "[WriteRight CS]";

/* -----------------------------------------------------------------------
   FUNCTION: isEditableElement(el)
   PURPOSE:  Decide whether a given DOM element is something a user could
             type real text into.
   INPUTS:   el - any DOM element (or null).
   OUTPUT:   true/false
   ----------------------------------------------------------------------- */
function isEditableElement(el) {
  if (!el) return false;

  const tagName = el.tagName ? el.tagName.toUpperCase() : "";

  // Normal HTML text boxes.
  if (tagName === "TEXTAREA") return true;
  if (tagName === "INPUT") {
    // Only text-like input types count (ignore checkboxes, buttons, etc.)
    const type = (el.type || "text").toLowerCase();
    return ["text", "search", "email", "url", "tel"].includes(type);
  }

  // "contenteditable" elements: WhatsApp Web's message box, LinkedIn's
  // post/comment box, Gmail's compose body, etc. all use a <div> (or
  // similar) with contenteditable="true" instead of a real <textarea>.
  if (el.isContentEditable) return true;

  return false;
}

function findEditableFromNode(node) {
  if (!node) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if (!element) return null;
  return element.closest("[contenteditable='true'], textarea, input");
}

/* -----------------------------------------------------------------------
   FUNCTION: saveCurrentSelectionInfo()
   PURPOSE:  Whenever the user clicks or releases a key inside an editable
             element, remember exactly what is selected/focused so we can
             use it later when the right-click menu item is clicked.
   INPUTS:   none (reads from the live page state)
   OUTPUT:   none (saves into the `lastActiveElement` / `lastSelection*`
             variables declared above)
   ----------------------------------------------------------------------- */
function saveCurrentSelectionInfo() {
  const active = document.activeElement;
  const selection = window.getSelection ? window.getSelection() : null;
  const selectionEditable = selection ? findEditableFromNode(selection.anchorNode) : null;
  const target = isEditableElement(active)
    ? active
    : isEditableElement(selectionEditable)
    ? selectionEditable
    : null;

  if (!target) return;

  lastActiveElement = target;

  const tagName = target.tagName ? target.tagName.toUpperCase() : "";

  if (tagName === "INPUT" || tagName === "TEXTAREA") {
    // selectionStart/selectionEnd are built-in browser properties that
    // tell us exactly which characters are highlighted in a text box.
    lastSelectionStart = target.selectionStart;
    lastSelectionEnd = target.selectionEnd;
    lastEditableRange = null;
    lastEditableRoot = null;
  } else if (target.isContentEditable) {
    // For contenteditable elements, the selection lives on `window`,
    // not on the element itself.
    if (selection && selection.rangeCount > 0) {
      // .cloneRange() makes a safe copy that won't change if the user
      // clicks elsewhere before we use it.
      lastEditableRange = selection.getRangeAt(0).cloneRange();
      lastEditableRoot = target;
    }
    lastSelectionStart = null;
    lastSelectionEnd = null;
  }

  console.debug(`${CS_LOG_PREFIX} Selection captured`, {
    elementTag: target.tagName,
    isContentEditable: !!target.isContentEditable,
    inputSelection:
      lastSelectionStart !== null && lastSelectionEnd !== null
        ? [lastSelectionStart, lastSelectionEnd]
        : null,
    hasEditableRange: !!lastEditableRange,
  });
}

// We listen for BOTH "mouseup" (after dragging to select text) and
// "keyup" (after selecting with Shift+Arrow keys) so we catch every way
// a user might select text. `true` as the third argument makes these
// listeners "capture" events early, even inside iframes/shadow DOM-like
// widgets used by sites like WhatsApp Web.
document.addEventListener("mouseup", saveCurrentSelectionInfo, true);
document.addEventListener("keyup", saveCurrentSelectionInfo, true);
document.addEventListener("selectionchange", saveCurrentSelectionInfo, true);

/* -----------------------------------------------------------------------
   FUNCTION: getSelectedText()
   PURPOSE:  Figure out the exact text string the user has selected right
             now, using whichever kind of element we last saved.
   INPUTS:   none
   OUTPUT:   string (may be empty if nothing is selected)
   ----------------------------------------------------------------------- */
function getSelectedText() {
  // Prefer currently active selection first, then fallback to last captured state.
  const liveSelectionText = window.getSelection ? window.getSelection().toString() : "";
  if (liveSelectionText && liveSelectionText.trim()) {
    return liveSelectionText;
  }

  if (!lastActiveElement) return "";

  const tagName = lastActiveElement.tagName
    ? lastActiveElement.tagName.toUpperCase()
    : "";

  if (tagName === "INPUT" || tagName === "TEXTAREA") {
    if (lastSelectionStart === null || lastSelectionEnd === null) return "";
    if (lastSelectionStart === lastSelectionEnd) return "";
    return lastActiveElement.value.substring(
      lastSelectionStart,
      lastSelectionEnd
    );
  }

  if (lastActiveElement.isContentEditable && lastEditableRange) {
    return lastEditableRange.toString();
  }

  return "";
}

/* -----------------------------------------------------------------------
   FUNCTION: replaceSelectedText(newText)
   PURPOSE:  Put the AI's English result into the page, replacing exactly
             the text the user had selected.
   INPUTS:   newText (string) - the rephrased English text.
   OUTPUT:   none (modifies the page's DOM directly)
   LOGIC:    Different element types need different replacement techniques:
               - <input>/<textarea>: slice the .value string manually.
               - contenteditable: use the saved Range object's built-in
                 deleteContents()/insertNode() methods.
   ----------------------------------------------------------------------- */
function replaceSelectedText(newText) {
  if (!lastActiveElement) return;

  const tagName = lastActiveElement.tagName
    ? lastActiveElement.tagName.toUpperCase()
    : "";

  if (tagName === "INPUT" || tagName === "TEXTAREA") {
    const el = lastActiveElement;

    if (typeof lastSelectionStart !== "number" || typeof lastSelectionEnd !== "number") {
      console.warn(`${CS_LOG_PREFIX} Missing input selection offsets`);
      return;
    }

    const before = el.value.substring(0, lastSelectionStart);
    const after = el.value.substring(lastSelectionEnd);

    // Build the new full value: everything before the selection + the
    // new English text + everything after the selection.
    el.value = before + newText + after;

    // Move the cursor to sit right after the newly inserted text, so the
    // user can keep typing naturally.
    const newCursorPos = before.length + newText.length;
    el.setSelectionRange(newCursorPos, newCursorPos);

    // Many websites (React-based ones especially) listen for "input"
    // events to know the text changed. Just setting .value is not always
    // enough to trigger their internal state update, so we manually fire
    // an "input" event to tell the page "hey, this box's content changed!"
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.focus();

    console.debug(`${CS_LOG_PREFIX} Replaced text in input/textarea`, {
      insertedLength: newText.length,
    });
    return;
  }

  if (lastActiveElement.isContentEditable) {
    // Use latest live range when available and compatible, otherwise fallback.
    const liveSelection = window.getSelection ? window.getSelection() : null;
    const liveRange =
      liveSelection && liveSelection.rangeCount > 0
        ? liveSelection.getRangeAt(0)
        : null;

    const rangeBelongsToTarget = (candidateRange) => {
      if (!candidateRange || !lastActiveElement) return false;
      const common = candidateRange.commonAncestorContainer;
      return (
        common === lastActiveElement ||
        (common.nodeType === Node.ELEMENT_NODE
          ? lastActiveElement.contains(common)
          : common.parentElement && lastActiveElement.contains(common.parentElement))
      );
    };

    const range = rangeBelongsToTarget(liveRange) ? liveRange : lastEditableRange;

    if (!range) {
      console.warn(`${CS_LOG_PREFIX} Missing contenteditable range`);
      return;
    }

    // Remove the currently selected content...
    range.deleteContents();

    // ...and insert our new English text in its place.
    const textNode = document.createTextNode(newText);
    range.insertNode(textNode);

    // Move the cursor to just after the inserted text.
    range.setStartAfter(textNode);
    range.setEndAfter(textNode);
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }

    // WhatsApp Web, LinkedIn, etc. also listen for "input" events on
    // contenteditable boxes to detect typing, so we fire one here too.
    (lastEditableRoot || lastActiveElement).dispatchEvent(new Event("input", { bubbles: true }));
    (lastEditableRoot || lastActiveElement).dispatchEvent(new Event("change", { bubbles: true }));
    lastActiveElement.focus();

    console.debug(`${CS_LOG_PREFIX} Replaced text in contenteditable`, {
      insertedLength: newText.length,
    });
  }
}

/* -----------------------------------------------------------------------
   FUNCTION: showInlineNotice(message, isError)
   PURPOSE:  Show the user a small, temporary on-screen notice (for
             example "Rephrasing..." or an error message) without using
             a disruptive browser alert() popup.
   INPUTS:   message (string), isError (boolean) - controls the color.
   OUTPUT:   none (adds and later removes an element from the page)
   ----------------------------------------------------------------------- */
function showInlineNotice(message, isError) {
  // Remove any notice that might already be showing.
  const existing = document.getElementById("rephrase-ext-notice");
  if (existing) existing.remove();

  const notice = document.createElement("div");
  notice.id = "rephrase-ext-notice";
  notice.textContent = message;

  // Inline styles so we don't need a separate CSS file injected into
  // every page (keeps things simple and avoids clashing with site styles).
  notice.style.position = "fixed";
  notice.style.bottom = "20px";
  notice.style.right = "20px";
  notice.style.zIndex = "2147483647"; // max z-index, so it stays on top
  notice.style.padding = "10px 16px";
  notice.style.borderRadius = "8px";
  notice.style.fontFamily = "Arial, sans-serif";
  notice.style.fontSize = "14px";
  notice.style.color = "#ffffff";
  notice.style.backgroundColor = isError ? "#d93025" : "#1a73e8";
  notice.style.boxShadow = "0 2px 8px rgba(0,0,0,0.25)";

  document.body.appendChild(notice);

  // Auto-remove the notice after a few seconds so it doesn't clutter the page.
  setTimeout(() => {
    notice.remove();
  }, 4000);
}

/* -----------------------------------------------------------------------
   STEP 2: LISTEN FOR THE MESSAGE FROM background.js

   When the user clicks "Rephrase to English" in the right-click menu,
   background.js sends a message here. We listen for it with
   chrome.runtime.onMessage, do the actual work, and (optionally) send a
   reply back.
   ----------------------------------------------------------------------- */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.action === "REPHRASE_REQUEST") {
    console.debug(`${CS_LOG_PREFIX} REPHRASE_REQUEST received`, {
      fallbackLength: (message.text || "").length,
    });

    // We use an inner async function because addListener's callback
    // itself cannot be `async` if we want to use `return true` correctly
    // to keep the message channel open for an async sendResponse.
    handleRephraseRequest(message.text)
      .then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error.message }));

    // Returning `true` tells Chrome "wait, I will call sendResponse
    // later" (since our work involves an internet request and isn't
    // instant).
    return true;
  }
});

/* -----------------------------------------------------------------------
   FUNCTION: handleRephraseRequest(selectionTextFromMenu)
   PURPOSE:  The main "traffic controller" for the rephrase feature. Pulls
             together everything above: get the selected text, call the
             AI, replace the text, and show feedback to the user.
   INPUTS:   selectionTextFromMenu (string) - the text Chrome's right-click
             menu reports was selected (a useful fallback/double-check).
   OUTPUT:   a Promise that resolves when done, or rejects with an Error.
   ----------------------------------------------------------------------- */
async function handleRephraseRequest(selectionTextFromMenu) {
  // Prefer the text we tracked ourselves (it lets us know WHERE to put
  // the replacement). Fall back to the menu's reported text only if our
  // own tracking somehow missed it.
  const selectedText = getSelectedText() || selectionTextFromMenu || "";

  if (!selectedText || selectedText.trim().length === 0) {
    console.warn(`${CS_LOG_PREFIX} No selected text found`);
    showInlineNotice("Please select some text first.", true);
    throw new Error("Empty selection.");
  }

  showInlineNotice("Rephrasing...", false);

  try {
    // We do NOT call the AI directly from here. Instead, we ask
    // background.js to do it for us, by sending a "CALL_AI" message and
    // waiting for the reply. We do this because background.js (a
    // service worker, not part of any webpage) is exempt from the page's
    // CORS rules, while a fetch() made directly from content.js would be
    // treated as if the webpage itself made the request and could be
    // blocked - see the big comment at the top of utils/api.js.
    const aiResponse = await chrome.runtime.sendMessage({
      action: "CALL_AI",
      text: selectedText,
    });

    console.debug(`${CS_LOG_PREFIX} CALL_AI response received`, {
      hasResponse: !!aiResponse,
      success: !!(aiResponse && aiResponse.success),
    });

    if (!aiResponse || !aiResponse.success) {
      throw new Error(
        (aiResponse && aiResponse.error) || "The AI service did not respond."
      );
    }

    const finalText = String(aiResponse.text || "").trim();
    if (!finalText) {
      throw new Error("The AI returned empty text. Please try again.");
    }

    replaceSelectedText(finalText);
    showInlineNotice("Done! Text replaced.", false);
  } catch (error) {
    console.error(`${CS_LOG_PREFIX} Rephrase flow failed:`, error);
    // Friendly error handling - show the user WHY it failed (missing API
    // key, no internet, API error, etc.) instead of failing silently.
    showInlineNotice(error.message || "Something went wrong.", true);
    throw error;
  }
}
