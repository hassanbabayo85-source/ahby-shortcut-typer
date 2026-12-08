const snippetEl = document.getElementById("snippet");
const delayEl = document.getElementById("delaySec");
const typoEl = document.getElementById("typoRate");
const saveBtn = document.getElementById("saveBtn");
const stopBtn = document.getElementById("stopBtn");
const statusEl = document.getElementById("status");

chrome.storage.local.get(["savedText", "delaySec", "typoRate"], (res) => {
  if (typeof res.savedText === "string") {
    snippetEl.value = res.savedText;
  }
  delayEl.value = typeof res.delaySec === "number" && res.delaySec >= 0 ? res.delaySec : 0.1;
  typoEl.value = typeof res.typoRate === "number" && res.typoRate >= 0 ? res.typoRate : 5;
});

saveBtn.addEventListener("click", () => {
  let delay = parseFloat(delayEl.value);
  if (Number.isNaN(delay) || delay < 0) {
    delay = 0.1;
  }

  let typo = parseFloat(typoEl.value);
  if (Number.isNaN(typo) || typo < 0) {
    typo = 5;
  }
  if (typo > 50) {
    typo = 50;
  }

  chrome.storage.local.set(
    {
      savedText: snippetEl.value,
      delaySec: delay,
      typoRate: typo,
      stopRequested: false
    },
    () => {
      statusEl.style.color = "#15803d";
      statusEl.textContent = `Saved (${delay}s, ${typo}% typo)`;
      setTimeout(() => {
        statusEl.textContent = "";
      }, 1500);
    }
  );
});

stopBtn.addEventListener("click", () => {
  chrome.storage.local.set({ stopRequested: true }, () => {
    statusEl.style.color = "#dc2626";
    statusEl.textContent = "Stopping...";
    setTimeout(() => {
      statusEl.textContent = "";
    }, 1500);
  });
});
