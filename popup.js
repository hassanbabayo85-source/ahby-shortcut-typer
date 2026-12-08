const snippetEl = document.getElementById("snippet");
const delayEl = document.getElementById("delaySec");
const saveBtn = document.getElementById("saveBtn");
const statusEl = document.getElementById("status");

chrome.storage.local.get(["savedText", "delaySec"], (res) => {
  if (typeof res.savedText === "string") {
    snippetEl.value = res.savedText;
  }
  delayEl.value = typeof res.delaySec === "number" && res.delaySec >= 0 ? res.delaySec : 0.1;
});

saveBtn.addEventListener("click", () => {
  let delay = parseFloat(delayEl.value);
  if (Number.isNaN(delay) || delay < 0) {
    delay = 0.1;
  }

  chrome.storage.local.set(
    {
      savedText: snippetEl.value,
      delaySec: delay
    },
    () => {
      statusEl.textContent = `Saved (${delay}s)`;
      setTimeout(() => {
        statusEl.textContent = "";
      }, 1500);
    }
  );
});
