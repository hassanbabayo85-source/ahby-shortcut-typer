const snippetEl = document.getElementById("snippet");
const delayEl = document.getElementById("delaySec");
const typoEl = document.getElementById("typoRate");
const relayUrlEl = document.getElementById("relayUrl");
const relayRoomIdEl = document.getElementById("relayRoomId");
const syncFromCloudEl = document.getElementById("syncFromCloud");
const saveBtn = document.getElementById("saveBtn");
const pauseBtn = document.getElementById("pauseBtn");
const continueBtn = document.getElementById("continueBtn");
const stopTotalBtn = document.getElementById("stopTotalBtn");
const statusEl = document.getElementById("status");

function setStatus(msg, color = "#15803d") {
  statusEl.style.color = color;
  statusEl.textContent = msg;
  setTimeout(() => {
    if (statusEl.textContent === msg) {
      statusEl.textContent = "";
    }
  }, 2000);
}

chrome.storage.local.get(
  [
    "savedText",
    "delaySec",
    "typoRate",
    "nextIndex",
    "paused",
    "relayUrl",
    "relayRoomId",
    "syncFromCloud"
  ],
  (res) => {
    if (typeof res.savedText === "string") {
      snippetEl.value = res.savedText;
    }
    delayEl.value = typeof res.delaySec === "number" && res.delaySec >= 0 ? res.delaySec : 0.1;
    typoEl.value = typeof res.typoRate === "number" && res.typoRate >= 0 ? res.typoRate : 5;
    if (typeof res.relayUrl === "string") relayUrlEl.value = res.relayUrl;
    if (typeof res.relayRoomId === "string") relayRoomIdEl.value = res.relayRoomId;
    syncFromCloudEl.checked = typeof res.syncFromCloud === "boolean" ? res.syncFromCloud : true;

    if (res.paused && typeof res.nextIndex === "number" && res.nextIndex > 0) {
      setStatus(`Paused at char ${res.nextIndex}`, "#d97706");
    }
  }
);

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

  const cleanUrl = relayUrlEl.value.trim().replace(/\/+$/, "");
  const cleanRoom = relayRoomIdEl.value.trim();

  chrome.storage.local.set(
    {
      savedText: snippetEl.value,
      delaySec: delay,
      typoRate: typo,
      relayUrl: cleanUrl,
      relayRoomId: cleanRoom,
      syncFromCloud: syncFromCloudEl.checked,
      paused: false,
      stopTotalRequested: false,
      continueRequested: false,
      nextIndex: 0
    },
    () => {
      setStatus(`Saved (${delay}s, ${typo}% typo)`, "#15803d");
    }
  );
});

pauseBtn.addEventListener("click", () => {
  chrome.storage.local.set(
    {
      paused: true,
      continueRequested: false,
      stopTotalRequested: false
    },
    () => {
      setStatus("Paused (can Continue)", "#d97706");
    }
  );
});

continueBtn.addEventListener("click", () => {
  const contId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  chrome.storage.local.set(
    {
      paused: false,
      stopTotalRequested: false,
      continueRequested: true,
      continueTriggerId: contId
    },
    () => {
      setStatus("Continuing...", "#15803d");
    }
  );
});

stopTotalBtn.addEventListener("click", () => {
  const stopId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  chrome.storage.local.set(
    {
      paused: false,
      continueRequested: false,
      stopTotalRequested: true,
      stopTotalTriggerId: stopId,
      nextIndex: 0
    },
    () => {
      setStatus("Stopped totally (reset)", "#dc2626");
    }
  );
});
