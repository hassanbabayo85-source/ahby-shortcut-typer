(function () {
  let lastUrl = location.href;
  let lastFingerprint = "";
  let timer = null;

  function computeFingerprint() {
    if (!document.body) return "";
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll("script, style, noscript, iframe").forEach((el) => el.remove());
    const txt = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim().slice(0, 12000);
    return `${location.href}::${txt.length}::${txt.slice(0, 200)}::${txt.slice(-200)}`;
  }

  function notifyAutoCaptureIfChanged(force = false) {
    try {
      if (!chrome || !chrome.runtime || !chrome.runtime.id) return;
      const fp = computeFingerprint();
      if (!fp) return;
      const urlChanged = location.href !== lastUrl;
      if (!force && !urlChanged && fp === lastFingerprint) return;
      lastUrl = location.href;
      lastFingerprint = fp;
      chrome.runtime.sendMessage({ type: "AUTO_PAGE_CHANGED" }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }

  function scheduleCheck(force = false) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => notifyAutoCaptureIfChanged(force), 1200);
  }

  // Hook history pushState / replaceState for SPA/React navigation
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function (...args) {
    const ret = origPush.apply(this, args);
    scheduleCheck(true);
    return ret;
  };
  history.replaceState = function (...args) {
    const ret = origReplace.apply(this, args);
    scheduleCheck(true);
    return ret;
  };

  window.addEventListener("popstate", () => scheduleCheck(true), { passive: true });
  window.addEventListener("hashchange", () => scheduleCheck(true), { passive: true });
  window.addEventListener("load", () => scheduleCheck(false), { passive: true });

  const observer = new MutationObserver(() => {
    scheduleCheck(false);
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  scheduleCheck(false);
})();
