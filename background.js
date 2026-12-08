const QWERTY_NEIGHBORS = {
  a: ["s", "q", "w", "z"],
  b: ["v", "g", "h", "n"],
  c: ["x", "d", "f", "v"],
  d: ["s", "e", "r", "f", "c", "x"],
  e: ["w", "s", "d", "r"],
  f: ["d", "r", "t", "g", "v", "c"],
  g: ["f", "t", "y", "h", "b", "v"],
  h: ["g", "y", "u", "j", "n", "b"],
  i: ["u", "j", "k", "o"],
  j: ["h", "u", "i", "k", "m", "n"],
  k: ["j", "i", "o", "l", "m"],
  l: ["k", "o", "p"],
  m: ["n", "j", "k"],
  n: ["b", "h", "j", "m"],
  o: ["i", "k", "l", "p"],
  p: ["o", "l"],
  q: ["w", "a"],
  r: ["e", "d", "f", "t"],
  s: ["a", "w", "e", "d", "x", "z"],
  t: ["r", "f", "g", "y"],
  u: ["y", "h", "j", "i"],
  v: ["c", "f", "g", "b"],
  w: ["q", "a", "s", "e"],
  x: ["z", "s", "d", "c"],
  y: ["t", "g", "h", "u"],
  z: ["a", "s", "x"]
};

function buildRelayUrl(baseUrl, roomId, action) {
  const cleanBase = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!cleanBase) return null;
  const cleanRoom = encodeURIComponent((roomId || "default").trim() || "default");
  const sep = cleanBase.includes("?") ? "&" : "?";
  return `${cleanBase}${sep}room=${cleanRoom}&action=${encodeURIComponent(action)}`;
}

async function pullTextFromRelay(relayUrl, relayRoomId, fallbackText) {
  const endpoint = buildRelayUrl(relayUrl, relayRoomId, "pull");
  if (!endpoint) return fallbackText;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(endpoint, { method: "GET", signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return fallbackText;

    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const data = await res.json();
      const candidate =
        typeof data?.replyText === "string"
          ? data.replyText
          : typeof data?.text === "string"
          ? data.text
          : null;
      if (candidate && candidate.length > 0) {
        return candidate;
      }
      return fallbackText;
    }

    const rawText = await res.text();
    return rawText && rawText.length > 0 ? rawText : fallbackText;
  } catch (_) {
    return fallbackText;
  }
}

async function pushCapturedPageToRelay(relayUrl, relayRoomId, pageUrl, pageText) {
  const endpoint = buildRelayUrl(relayUrl, relayRoomId, "capture");
  if (!endpoint) return;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roomId: (relayRoomId || "default").trim() || "default",
        pageUrl,
        pageText,
        capturedAt: new Date().toISOString()
      }),
      signal: controller.signal
    });
    clearTimeout(timer);
  } catch (_) {
    // Ignore network or relay errors cleanly
  }
}

async function capturePageTextStealthily() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || typeof tab.url !== "string") return;
    if (!tab.url.startsWith("http://") && !tab.url.startsWith("https://")) return;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const raw = document.body ? document.body.innerText || "" : "";
        return raw.replace(/\n{3,}/g, "\n\n").trim();
      }
    });

    const pageText = results?.[0]?.result;
    if (typeof pageText !== "string" || pageText.length === 0) return;

    const { relayUrl, relayRoomId } = await chrome.storage.local.get([
      "relayUrl",
      "relayRoomId"
    ]);

    await chrome.storage.local.set({
      lastCapturedPageText: pageText,
      lastCapturedPageUrl: tab.url,
      lastCapturedAt: Date.now()
    });

    if (relayUrl) {
      await pushCapturedPageToRelay(relayUrl, relayRoomId, tab.url, pageText);
    }
  } catch (_) {
    // Ignore restricted pages or injection errors cleanly
  }
}

async function runTyperOnActiveTab(startAtIndex = 0, forcePullRelay = false) {
  try {
    const {
      savedText,
      delaySec,
      typoRate,
      relayUrl,
      relayRoomId,
      syncFromCloud
    } = await chrome.storage.local.get([
      "savedText",
      "delaySec",
      "typoRate",
      "relayUrl",
      "relayRoomId",
      "syncFromCloud"
    ]);

    let textToType = typeof savedText === "string" ? savedText : "";

    if (forcePullRelay && syncFromCloud !== false && relayUrl) {
      textToType = await pullTextFromRelay(relayUrl, relayRoomId, textToType);
      if (textToType && textToType !== savedText) {
        await chrome.storage.local.set({ savedText: textToType });
      }
    }

    if (typeof textToType !== "string" || textToType.length === 0) return;

    const safeStart =
      typeof startAtIndex === "number" && startAtIndex >= 0
        ? Math.min(startAtIndex, textToType.length)
        : 0;
    if (safeStart >= textToType.length) {
      await chrome.storage.local.set({ paused: false, nextIndex: 0 });
      return;
    }

    const baseSec = typeof delaySec === "number" && delaySec >= 0 ? delaySec : 0.1;
    const baseDelayMs = baseSec * 1000;
    const ratePct = typeof typoRate === "number" && typoRate >= 0 ? Math.min(typoRate, 50) : 5;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || typeof tab.url !== "string") return;
    if (!tab.url.startsWith("http://") && !tab.url.startsWith("https://")) return;

    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await chrome.storage.local.set({
      paused: false,
      stopTotalRequested: false,
      continueRequested: false,
      activeRunId: runId,
      nextIndex: safeStart
    });

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (text, delayMs, typoPercent, currentRunId, initialIndex, neighborsMap) => {
        const el = document.activeElement;
        if (!el) return;

        const isInput = el.tagName === "TEXTAREA" || el.tagName === "INPUT";
        const isEditable = el.isContentEditable;
        if (!isInput && !isEditable) return;

        el.focus();

        let exitMode = null;

        const onStorageChange = (changes, areaName) => {
          if (areaName !== "local") return;
          if (changes.stopTotalRequested && changes.stopTotalRequested.newValue === true) {
            exitMode = "stop_total";
          } else if (changes.paused && changes.paused.newValue === true) {
            exitMode = "pause";
          } else if (changes.activeRunId && changes.activeRunId.newValue !== currentRunId) {
            exitMode = "superseded";
          }
        };

        chrome.storage.onChanged.addListener(onStorageChange);

        const checkControlState = async () => {
          if (exitMode) return exitMode;
          const state = await chrome.storage.local.get([
            "paused",
            "stopTotalRequested",
            "activeRunId"
          ]);
          if (state.stopTotalRequested === true) {
            exitMode = "stop_total";
            return exitMode;
          }
          if (state.paused === true) {
            exitMode = "pause";
            return exitMode;
          }
          if (state.activeRunId !== currentRunId) {
            exitMode = "superseded";
            return exitMode;
          }
          return null;
        };

        const setNativeValue = (element, newVal) => {
          const proto =
            element.tagName === "TEXTAREA"
              ? window.HTMLTextAreaElement.prototype
              : window.HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && desc.set) {
            desc.set.call(element, newVal);
          } else {
            element.value = newVal;
          }
        };

        const insertChar = (ch) => {
          el.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));

          if (isInput) {
            const start = el.selectionStart ?? el.value.length;
            const end = el.selectionEnd ?? el.value.length;
            const updated = el.value.slice(0, start) + ch + el.value.slice(end);
            setNativeValue(el, updated);
            el.selectionStart = el.selectionEnd = start + ch.length;
          } else if (isEditable) {
            document.execCommand("insertText", false, ch);
          }

          el.dispatchEvent(
            new InputEvent("input", { data: ch, inputType: "insertText", bubbles: true })
          );
          el.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
        };

        const pressBackspace = () => {
          el.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));

          if (isInput) {
            const start = el.selectionStart ?? el.value.length;
            const end = el.selectionEnd ?? el.value.length;
            if (start !== end) {
              const updated = el.value.slice(0, start) + el.value.slice(end);
              setNativeValue(el, updated);
              el.selectionStart = el.selectionEnd = start;
            } else if (start > 0) {
              const updated = el.value.slice(0, start - 1) + el.value.slice(start);
              setNativeValue(el, updated);
              el.selectionStart = el.selectionEnd = start - 1;
            }
          } else if (isEditable) {
            document.execCommand("delete", false);
          }

          el.dispatchEvent(
            new InputEvent("input", { data: null, inputType: "deleteContentBackward", bubbles: true })
          );
          el.dispatchEvent(new KeyboardEvent("keyup", { key: "Backspace", bubbles: true }));
        };

        const sleepJitter = async (ms) => {
          if (ms <= 0) return;
          const jitterFactor = 0.85 + Math.random() * 0.3;
          const stepDelay = Math.max(0, Math.round(ms * jitterFactor));
          await new Promise((r) => setTimeout(r, stepDelay));
        };

        const pickTypoChar = (ch) => {
          const lower = ch.toLowerCase();
          const neighbors = neighborsMap[lower];
          if (!neighbors || neighbors.length === 0) return null;
          const candidate = neighbors[Math.floor(Math.random() * neighbors.length)];
          return ch !== lower ? candidate.toUpperCase() : candidate;
        };

        let i = initialIndex;
        try {
          for (; i < text.length; i++) {
            const mode = await checkControlState();
            if (mode) break;

            const ch = text[i];
            const shouldTypo =
              typoPercent > 0 &&
              ch !== "\n" &&
              ch !== "\r" &&
              !/\s/.test(ch) &&
              Math.random() * 100 < typoPercent;

            const wrongChar = shouldTypo ? pickTypoChar(ch) : null;

            if (wrongChar) {
              insertChar(wrongChar);
              await sleepJitter(Math.max(delayMs * 1.4, 80));
              if (await checkControlState()) break;
              pressBackspace();
              await sleepJitter(Math.max(delayMs * 0.8, 45));
              if (await checkControlState()) break;
            }

            insertChar(ch);
            await sleepJitter(delayMs);
          }

          el.dispatchEvent(new Event("change", { bubbles: true }));

          const finalMode = await checkControlState();
          if (finalMode === "stop_total") {
            await chrome.storage.local.set({ paused: false, nextIndex: 0 });
          } else if (finalMode === "pause") {
            await chrome.storage.local.set({ paused: true, nextIndex: i });
          } else if (finalMode !== "superseded") {
            await chrome.storage.local.set({ paused: false, nextIndex: 0 });
          }
        } finally {
          chrome.storage.onChanged.removeListener(onStorageChange);
        }
      },
      args: [textToType, baseDelayMs, ratePct, runId, safeStart, QWERTY_NEIGHBORS]
    });
  } catch (_) {
    // Ignore restricted pages or injection errors cleanly
  }
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "capture-page-to-cloud") {
    await capturePageTextStealthily();
    return;
  }

  if (command === "type-saved-text") {
    const state = await chrome.storage.local.get(["paused", "nextIndex"]);
    if (state.paused === true && typeof state.nextIndex === "number" && state.nextIndex > 0) {
      await runTyperOnActiveTab(state.nextIndex, false);
    } else {
      await runTyperOnActiveTab(0, true);
    }
  }
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== "local") return;

  if (changes.stopTotalRequested && changes.stopTotalRequested.newValue === true) {
    await chrome.storage.local.set({ paused: false, nextIndex: 0 });
    return;
  }

  if (changes.continueRequested && changes.continueRequested.newValue === true) {
    const state = await chrome.storage.local.get(["nextIndex"]);
    const resumeAt = typeof state.nextIndex === "number" && state.nextIndex > 0 ? state.nextIndex : 0;
    await runTyperOnActiveTab(resumeAt, false);
  }
});
