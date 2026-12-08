chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "type-saved-text") return;

  try {
    const { savedText, delaySec, typoRate } = await chrome.storage.local.get([
      "savedText",
      "delaySec",
      "typoRate"
    ]);
    if (typeof savedText !== "string" || savedText.length === 0) return;

    const baseSec = typeof delaySec === "number" && delaySec >= 0 ? delaySec : 0.1;
    const baseDelayMs = baseSec * 1000;
    const ratePct = typeof typoRate === "number" && typoRate >= 0 ? Math.min(typoRate, 50) : 5;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || typeof tab.url !== "string") return;
    if (!tab.url.startsWith("http://") && !tab.url.startsWith("https://")) return;

    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await chrome.storage.local.set({ stopRequested: false, activeRunId: runId });

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (text, delayMs, typoPercent, currentRunId) => {
        const el = document.activeElement;
        if (!el) return;

        const isInput = el.tagName === "TEXTAREA" || el.tagName === "INPUT";
        const isEditable = el.isContentEditable;
        if (!isInput && !isEditable) return;

        el.focus();

        let shouldStop = false;
        const onStorageChange = (changes, areaName) => {
          if (areaName !== "local") return;
          if (changes.stopRequested && changes.stopRequested.newValue === true) {
            shouldStop = true;
          }
          if (changes.activeRunId && changes.activeRunId.newValue !== currentRunId) {
            shouldStop = true;
          }
        };

        chrome.storage.onChanged.addListener(onStorageChange);

        const checkStopped = async () => {
          if (shouldStop) return true;
          const state = await chrome.storage.local.get(["stopRequested", "activeRunId"]);
          if (state.stopRequested === true || state.activeRunId !== currentRunId) {
            shouldStop = true;
            return true;
          }
          return false;
        };

        const qwertyNeighbors = {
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
          const neighbors = qwertyNeighbors[lower];
          if (!neighbors || neighbors.length === 0) return null;
          const candidate = neighbors[Math.floor(Math.random() * neighbors.length)];
          return ch !== lower ? candidate.toUpperCase() : candidate;
        };

        try {
          for (const ch of text) {
            if (await checkStopped()) break;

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
              if (await checkStopped()) break;
              pressBackspace();
              await sleepJitter(Math.max(delayMs * 0.8, 45));
              if (await checkStopped()) break;
            }

            insertChar(ch);
            await sleepJitter(delayMs);
          }

          el.dispatchEvent(new Event("change", { bubbles: true }));
        } finally {
          chrome.storage.onChanged.removeListener(onStorageChange);
        }
      },
      args: [savedText, baseDelayMs, ratePct, runId]
    });
  } catch (_) {
    // Ignore restricted pages or injection errors cleanly
  }
});
