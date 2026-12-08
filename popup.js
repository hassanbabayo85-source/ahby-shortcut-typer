const DEFAULT_LOCAL_RELAY_URL = "http://192.168.0.5:8787";
const DEFAULT_SUPABASE_URL = "https://nfbeanlpcuvlqxvtkpcy.supabase.co";
const DEFAULT_SUPABASE_KEY = "sb_publishable_d6O6EsNwjkbULUjFXUROsQ_pp8sXBsM";
const DEFAULT_ROOM_ID = "ahby-room-1";

const textInput = document.getElementById("textInput");
const localRelayUrlInput = document.getElementById("localRelayUrlInput");
const supabaseUrlInput = document.getElementById("supabaseUrlInput");
const supabaseKeyInput = document.getElementById("supabaseKeyInput");
const roomIdInput = document.getElementById("roomIdInput");
const statusBox = document.getElementById("statusBox");

function setStatus(msg) {
  statusBox.textContent = msg;
}

async function loadState() {
  const data = await chrome.storage.local.get({
    savedText: "",
    typeIndex: 0,
    isPaused: false,
    isStopped: false,
    localRelayUrl: DEFAULT_LOCAL_RELAY_URL,
    supabaseUrl: DEFAULT_SUPABASE_URL,
    supabaseKey: DEFAULT_SUPABASE_KEY,
    roomId: DEFAULT_ROOM_ID
  });

  textInput.value = data.savedText || "";
  localRelayUrlInput.value =
    data.localRelayUrl !== undefined ? data.localRelayUrl : DEFAULT_LOCAL_RELAY_URL;
  supabaseUrlInput.value = data.supabaseUrl || DEFAULT_SUPABASE_URL;
  supabaseKeyInput.value = data.supabaseKey || DEFAULT_SUPABASE_KEY;
  roomIdInput.value = data.roomId || DEFAULT_ROOM_ID;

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

document.getElementById("saveRelayBtn").addEventListener("click", async () => {
  const localRelayUrl = (localRelayUrlInput.value || "").trim().replace(/\/+$/, "");
  const supabaseUrl = (supabaseUrlInput.value || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, "");
  const supabaseKey = (supabaseKeyInput.value || DEFAULT_SUPABASE_KEY).trim();
  const roomId = (roomIdInput.value || DEFAULT_ROOM_ID).trim() || DEFAULT_ROOM_ID;

  await chrome.storage.local.set({ localRelayUrl, supabaseUrl, supabaseKey, roomId });
  setStatus(`Relay config saved for room "${roomId}".`);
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
  setStatus("Capturing active tab & pushing...");
  const res = await chrome.runtime.sendMessage({ type: "CAPTURE_AND_PUSH_SUPABASE" });
  if (res && res.ok) {
    setStatus(`Captured & pushed ${res.length} chars via ${res.source || "relay"} to room "${res.roomId}".`);
  } else {
    setStatus(`Capture/push failed: ${(res && res.error) || "Unknown error"}`);
  }
});

loadState();
