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

async function runTyperOnActiveTab(startAtIndex = 0) {
  try {
    const { savedText, delaySec, typoRate } = await chrome.storage.local.get([
      "savedText",
      "delaySec",
      "typoRate"
    ]);
    if (typeof savedText !== "string" || savedText.length === 0) return;

    const safeStart =
      typeof startAtIndex === "number" && startAtIndex >= 0
        ? Math.min(startAtIndex, savedText.length)
        : 0;
    if (safeStart >= savedText.length) {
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

        let exitMode = null; // "pause" | "stop_total" | "superseded" | null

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
      args: [savedText, baseDelayMs, ratePct, runId, safeStart, QWERTY_NEIGHBORS]
    });
  } catch (_) {
    // Ignore restricted pages or injection errors cleanly
  }
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "type-saved-text") return;
  const state = await chrome.storage.local.get(["paused", "nextIndex"]);
  if (state.paused === true && typeof state.nextIndex === "number" && state.nextIndex > 0) {
    await runTyperOnActiveTab(state.nextIndex);
  } else {
    await runTyperOnActiveTab(0);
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
    await runTyperOnActiveTab(resumeAt);
  }
});
