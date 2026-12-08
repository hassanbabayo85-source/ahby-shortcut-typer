chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "type-saved-text") return;

  const { savedText, delaySec } = await chrome.storage.local.get(["savedText", "delaySec"]);
  if (typeof savedText !== "string" || savedText.length === 0) return;

  const baseSec = typeof delaySec === "number" && delaySec >= 0 ? delaySec : 0.1;
  const baseDelayMs = baseSec * 1000;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (text, delayMs) => {
      const el = document.activeElement;
      if (!el) return;

      const isInput = el.tagName === "TEXTAREA" || el.tagName === "INPUT";
      const isEditable = el.isContentEditable;
      if (!isInput && !isEditable) return;

      el.focus();

      const setNativeValue = (element, newVal) => {
        const proto = element.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && desc.set) {
          desc.set.call(element, newVal);
        } else {
          element.value = newVal;
        }
      };

      for (const ch of text) {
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

        el.dispatchEvent(new InputEvent("input", { data: ch, inputType: "insertText", bubbles: true }));
        el.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));

        if (delayMs > 0) {
          const jitterFactor = 0.85 + Math.random() * 0.3;
          const stepDelay = Math.max(0, Math.round(delayMs * jitterFactor));
          await new Promise((r) => setTimeout(r, stepDelay));
        }
      }

      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    args: [savedText, baseDelayMs]
  });
});
