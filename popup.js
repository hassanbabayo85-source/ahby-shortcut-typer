const DEFAULT_LOCAL_RELAY_URL = "http://192.168.0.5:8787";
const DEFAULT_ROOM_ID = "ahby-room-1";

const textInput = document.getElementById("textInput");
const localRelayUrlInput = document.getElementById("localRelayUrlInput");
const roomIdInput = document.getElementById("roomIdInput");
const typoEnabledInput = document.getElementById("typoEnabledInput");
const typoPercentInput = document.getElementById("typoPercentInput");
const speedMsInput = document.getElementById("speedMsInput");
const capturedPreviewInput = document.getElementById("capturedPreviewInput");
const statusBox = document.getElementById("statusBox");

function clampTypoPercent(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 4;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function clampSpeedMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 60;
  return Math.max(5, Math.min(1000, Math.round(num)));
}

function setStatus(msg) {
  statusBox.textContent = msg;
}

async function loadState() {
  const data = await chrome.storage.local.get({
    savedText: "",
    typeIndex: 0,
    isPaused: false,
    isStopped: false,
    typoEnabled: true,
    typoPercent: 4,
    speedMs: 60,
    localRelayUrl: DEFAULT_LOCAL_RELAY_URL,
    roomId: DEFAULT_ROOM_ID,
    lastCapturedText: ""
  });

  textInput.value = data.savedText || "";
  if (capturedPreviewInput) {
    capturedPreviewInput.value = data.lastCapturedText || "";
  }
  localRelayUrlInput.value =
    data.localRelayUrl !== undefined ? data.localRelayUrl : DEFAULT_LOCAL_RELAY_URL;
  roomIdInput.value = data.roomId || DEFAULT_ROOM_ID;
  typoEnabledInput.checked = data.typoEnabled !== false;
  typoPercentInput.value = String(clampTypoPercent(data.typoPercent));
  speedMsInput.value = String(clampSpeedMs(data.speedMs));

  setStatus(
    `Index: ${data.typeIndex}/${(data.savedText || "").length} | ` +
    `Paused: ${data.isPaused} | Stopped: ${data.isStopped}\n` +
    `Room: ${data.roomId} | Local: ${localRelayUrlInput.value || "off"}`
  );
}

document.getElementById("saveTextBtn").addEventListener("click", async () => {
  const savedText = textInput.value;
  await chrome.storage.local.set({
    savedText,
    typeIndex: 0,
    isPaused: false,
    isStopped: false
  });
  setStatus(`Saved ${savedText.length} chars (index reset to 0).`);
});

document.getElementById("pauseBtn").addEventListener("click", async () => {
  await chrome.storage.local.set({ isPaused: true, isStopped: false });
  setStatus("Typing PAUSED.");
});

document.getElementById("continueBtn").addEventListener("click", async () => {
  await chrome.storage.local.set({ isPaused: false, isStopped: false });
  setStatus("Typing RESUMED (will continue from saved index).");
});

document.getElementById("stopBtn").addEventListener("click", async () => {
  await chrome.storage.local.set({ isPaused: false, isStopped: true, typeIndex: 0 });
  setStatus("Typing STOPPED TOTALLY and index reset to 0.");
});

async function persistTypingAndTypoSettings() {
  const typoEnabled = Boolean(typoEnabledInput.checked);
  const typoPercent = clampTypoPercent(typoPercentInput.value);
  const speedMs = clampSpeedMs(speedMsInput.value);

  typoPercentInput.value = String(typoPercent);
  speedMsInput.value = String(speedMs);

  await chrome.storage.local.set({
    typoEnabled,
    typoPercent,
    speedMs
  });
  return { typoEnabled, typoPercent, speedMs };
}

typoEnabledInput.addEventListener("change", async () => {
  const t = await persistTypingAndTypoSettings();
  setStatus(`Typo error ${t.typoEnabled ? "ENABLED" : "DISABLED"} (${t.typoPercent}%).`);
});

typoPercentInput.addEventListener("change", async () => {
  const t = await persistTypingAndTypoSettings();
  setStatus(`Typo error set to ${t.typoPercent}% (${t.typoEnabled ? "enabled" : "disabled"}).`);
});

speedMsInput.addEventListener("change", async () => {
  const t = await persistTypingAndTypoSettings();
  setStatus(`Typing speed set to ${t.speedMs}ms.`);
});

document.getElementById("saveRelayBtn").addEventListener("click", async () => {
  const localRelayUrl = (localRelayUrlInput.value || "").trim().replace(/\/+$/, "");
  const roomId = (roomIdInput.value || DEFAULT_ROOM_ID).trim() || DEFAULT_ROOM_ID;
  const t = await persistTypingAndTypoSettings();

  await chrome.storage.local.set({ localRelayUrl, roomId });
  setStatus(
    `Config saved for room "${roomId}" | Speed: ${t.speedMs}ms | ` +
    `Typo: ${t.typoEnabled ? t.typoPercent + "%" : "off"}.`
  );
});

document.getElementById("pullReplyBtn").addEventListener("click", async () => {
  setStatus("Pulling phone reply...");
  const res = await chrome.runtime.sendMessage({ type: "PULL_SUPABASE_REPLY" });
  if (res && res.ok) {
    textInput.value = res.replyText || "";
    setStatus(`Pulled reply via ${res.source || "relay"} (${(res.replyText || "").length} chars). Ready to type.`);
  } else {
    setStatus(`Pull failed: ${(res && res.error) || "Unknown error"}`);
  }
});

document.getElementById("pushCaptureBtn").addEventListener("click", async () => {
  const localRelayUrl = (localRelayUrlInput.value || "").trim().replace(/\/+$/, "");
  const roomId = (roomIdInput.value || DEFAULT_ROOM_ID).trim() || DEFAULT_ROOM_ID;
  await chrome.storage.local.set({ localRelayUrl, roomId });
  setStatus(`Capturing active tab & pushing to "${roomId}"...`);
  const res = await chrome.runtime.sendMessage({ type: "CAPTURE_AND_PUSH_SUPABASE" });
  if (res && res.ok) {
    const latest = await chrome.storage.local.get({ lastCapturedText: "" });
    if (capturedPreviewInput && typeof latest.lastCapturedText === "string") {
      capturedPreviewInput.value = latest.lastCapturedText;
    }
    setStatus(`Captured & pushed ${res.length} chars via ${res.source || "relay"} to room "${res.roomId}".`);
  } else {
    setStatus(`Capture/push failed: ${(res && res.error) || "Unknown error"}`);
  }
});

document.getElementById("loadCapturedToTypeBtn").addEventListener("click", async () => {
  const val = (capturedPreviewInput && capturedPreviewInput.value) || "";
  textInput.value = val;
  await chrome.storage.local.set({
    savedText: val,
    typeIndex: 0,
    isPaused: false,
    isStopped: false
  });
  setStatus(`Loaded ${val.length} captured chars into Text to Type (index reset to 0).`);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.savedText) {
    textInput.value = changes.savedText.newValue || "";
    setStatus(`Auto-synced reply (${textInput.value.length} chars). Ready to type.`);
  }
  if (changes.lastCapturedText && capturedPreviewInput) {
    capturedPreviewInput.value = changes.lastCapturedText.newValue || "";
  }
});

(async () => {
  await loadState();
  try {
    const res = await chrome.runtime.sendMessage({ type: "PULL_SUPABASE_REPLY" });
    if (res && res.ok && res.replyText) {
      textInput.value = res.replyText;
      setStatus(`Synced reply via ${res.source || "relay"} (${res.replyText.length} chars). Ready to type.`);
    }
  } catch (_) {}
})();
