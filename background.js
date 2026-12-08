const DEFAULT_LOCAL_RELAY_URL = "http://192.168.0.5:8787";
const DEFAULT_SUPABASE_URL = "https://nfbeanlpcuvlqxvtkpcy.supabase.co";
const DEFAULT_SUPABASE_KEY = "sb_publishable_d6O6EsNwjkbULUjFXUROsQ_pp8sXBsM";
const DEFAULT_ROOM_ID = "ahby-room-1";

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getRelayConfig() {
  const data = await chrome.storage.local.get({
    localRelayUrl: DEFAULT_LOCAL_RELAY_URL,
    supabaseUrl: DEFAULT_SUPABASE_URL,
    supabaseKey: DEFAULT_SUPABASE_KEY,
    roomId: DEFAULT_ROOM_ID
  });
  return {
    localRelayUrl:
      data.localRelayUrl !== undefined
        ? String(data.localRelayUrl).trim().replace(/\/+$/, "")
        : DEFAULT_LOCAL_RELAY_URL,
    supabaseUrl: (data.supabaseUrl || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, ""),
    supabaseKey: (data.supabaseKey || DEFAULT_SUPABASE_KEY).trim(),
    roomId: (data.roomId || DEFAULT_ROOM_ID).trim() || DEFAULT_ROOM_ID
  };
}

async function pushCaptureToLocalRelay(localRelayUrl, roomId, extracted) {
  const response = await fetch(`${localRelayUrl}/capture`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      room_id: roomId,
      captured_text: extracted.text,
      captured_url: extracted.url,
      captured_at: new Date().toISOString()
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Local relay HTTP ${response.status}: ${errText}`);
  }
}

async function pullReplyFromLocalRelay(localRelayUrl, roomId) {
  const response = await fetch(
    `${localRelayUrl}/reply?room_id=${encodeURIComponent(roomId)}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json"
      }
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Local relay HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  return (data && (data.reply_text ?? data.replyText)) || "";
}

async function upsertRelaySession(patchFields) {
  const { supabaseUrl, supabaseKey, roomId } = await getRelayConfig();
  if (!supabaseUrl || !supabaseKey) {
    throw new Error("Missing Supabase URL or key");
  }

  const url = `${supabaseUrl}/rest/v1/relay_sessions?on_conflict=room_id`;
  const payload = Object.assign({ room_id: roomId }, patchFields);

  const response = await fetch(url, {
    method: "POST",
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation"
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Supabase HTTP ${response.status}: ${errText}`);
  }

  const rows = await response.json();
  return rows[0] || payload;
}

async function fetchRelaySession() {
  const { supabaseUrl, supabaseKey, roomId } = await getRelayConfig();
  if (!supabaseUrl || !supabaseKey) {
    throw new Error("Missing Supabase URL or key");
  }

  const url = `${supabaseUrl}/rest/v1/relay_sessions?room_id=eq.${encodeURIComponent(roomId)}&select=*`;
  const response = await fetch(url, {
    method: "GET",
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Supabase HTTP ${response.status}: ${errText}`);
  }

  const rows = await response.json();
  return rows[0] || null;
}

async function extractPageTextInTab(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const clone = document.body ? document.body.cloneNode(true) : null;
      if (!clone) return { text: "", url: location.href };
      clone.querySelectorAll("script, style, noscript, iframe").forEach((el) => el.remove());
      const raw = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
      return { text: raw.slice(0, 12000), url: location.href };
    }
  });
  return result || { text: "", url: "" };
}

async function handleStealthCapture() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    throw new Error("No active tab found");
  }
  const extracted = await extractPageTextInTab(tab.id);
  const { localRelayUrl, roomId } = await getRelayConfig();

  await chrome.storage.local.set({
    lastCapturedText: extracted.text,
    lastCapturedUrl: extracted.url,
    lastCapturedAt: new Date().toISOString()
  });

  let source = "supabase";
  if (localRelayUrl) {
    try {
      await pushCaptureToLocalRelay(localRelayUrl, roomId, extracted);
      source = "local-wifi";
    } catch (localErr) {
      await upsertRelaySession({
        captured_page_text: extracted.text,
        captured_page_url: extracted.url,
        captured_at: new Date().toISOString()
      });
      source = "supabase-fallback";
    }
  } else {
    await upsertRelaySession({
      captured_page_text: extracted.text,
      captured_page_url: extracted.url,
      captured_at: new Date().toISOString()
    });
    source = "supabase";
  }

  return { ok: true, length: extracted.text.length, roomId, source };
}

async function handlePullReply() {
  const { localRelayUrl, roomId } = await getRelayConfig();
  let replyText = "";
  let source = "supabase";

  if (localRelayUrl) {
    try {
      replyText = await pullReplyFromLocalRelay(localRelayUrl, roomId);
      source = "local-wifi";
    } catch (_) {
      const row = await fetchRelaySession();
      replyText = (row && row.reply_text) || "";
      source = "supabase-fallback";
    }
  } else {
    const row = await fetchRelaySession();
    replyText = (row && row.reply_text) || "";
    source = "supabase";
  }

  if (replyText) {
    await chrome.storage.local.set({
      savedText: replyText,
      typeIndex: 0,
      isPaused: false,
      isStopped: false
    });
  }
  return { ok: true, replyText, source };
}

async function runCharacterTyping() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;

  let state = await chrome.storage.local.get({
    savedText: "",
    typeIndex: 0,
    isPaused: false,
    isStopped: false
  });

  if (!state.savedText) {
    const pulled = await handlePullReply();
    if (pulled.replyText) {
      state.savedText = pulled.replyText;
      state.typeIndex = 0;
    }
  }

  const text = state.savedText || "";
  if (!text) return;

  await chrome.storage.local.set({ isPaused: false, isStopped: false });

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (fullText, startIdx, neighborsMap) => {
      const active = document.activeElement;
      const isInput = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA");
      const isEditable = active && active.isContentEditable;
      if (!isInput && !isEditable) return { typedTo: startIdx, stopped: false };

      const wait = (ms) => new Promise((r) => setTimeout(r, ms));

      function insertChar(ch) {
        if (isInput) {
          const s = active.selectionStart ?? active.value.length;
          const e = active.selectionEnd ?? active.value.length;
          active.value = active.value.slice(0, s) + ch + active.value.slice(e);
          active.selectionStart = active.selectionEnd = s + ch.length;
          active.dispatchEvent(new Event("input", { bubbles: true }));
        } else if (isEditable) {
          document.execCommand("insertText", false, ch);
        }
      }

      function deleteLastChar() {
        if (isInput) {
          const s = active.selectionStart ?? active.value.length;
          if (s > 0) {
            active.value = active.value.slice(0, s - 1) + active.value.slice(s);
            active.selectionStart = active.selectionEnd = s - 1;
            active.dispatchEvent(new Event("input", { bubbles: true }));
          }
        } else if (isEditable) {
          document.execCommand("delete", false, null);
        }
      }

      let idx = startIdx;
      while (idx < fullText.length) {
        const ctrl = await chrome.storage.local.get({ isPaused: false, isStopped: false });
        if (ctrl.isStopped) {
          return { typedTo: 0, stopped: true };
        }
        if (ctrl.isPaused) {
          return { typedTo: idx, stopped: false };
        }

        const ch = fullText[idx];
        const lower = ch.toLowerCase();
        const pool = neighborsMap[lower];

        if (pool && pool.length > 0 && Math.random() < 0.04) {
          const typoRaw = pool[Math.floor(Math.random() * pool.length)];
          const typoChar = ch === ch.toUpperCase() ? typoRaw.toUpperCase() : typoRaw;
          insertChar(typoChar);
          await wait(70 + Math.floor(Math.random() * 80));
          deleteLastChar();
          await wait(65 + Math.floor(Math.random() * 70));
        }

        insertChar(ch);
        idx += 1;
        await chrome.storage.local.set({ typeIndex: idx });
        await wait(35 + Math.floor(Math.random() * 65));
      }

      return { typedTo: fullText.length, stopped: false };
    },
    args: [text, state.typeIndex || 0, QWERTY_NEIGHBORS]
  }).then(async (results) => {
    const res = results && results[0] && results[0].result;
    if (res) {
      if (res.stopped) {
        await chrome.storage.local.set({ typeIndex: 0, isStopped: true, isPaused: false });
      } else {
        await chrome.storage.local.set({ typeIndex: res.typedTo });
      }
    }
  }).catch(() => {});
}

chrome.commands.onCommand.addListener(async (command) => {
  try {
    if (command === "type-saved-text") {
      await runCharacterTyping();
    } else if (command === "stealth-capture-page") {
      await handleStealthCapture();
    }
  } catch (_) {}
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === "CAPTURE_AND_PUSH_SUPABASE") {
    handleStealthCapture()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "PULL_SUPABASE_REPLY") {
    handlePullReply()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});
