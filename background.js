const DEFAULT_LOCAL_RELAY_URL = "http://127.0.0.1:8787";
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

let activeRunToken = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getRelayConfig() {
  const data = await chrome.storage.local.get({
    localRelayUrl: DEFAULT_LOCAL_RELAY_URL,
    roomId: DEFAULT_ROOM_ID
  });
  return {
    localRelayUrl:
      (data.localRelayUrl && String(data.localRelayUrl).trim().replace(/\/+$/, "")) ||
      DEFAULT_LOCAL_RELAY_URL,
    roomId: (data.roomId || DEFAULT_ROOM_ID).trim() || DEFAULT_ROOM_ID
  };
}

async function pushCaptureToLocalRelay(localRelayUrl, roomId, extracted) {
  const response = await fetch(`${localRelayUrl}/capture`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

async function pullReplyPayloadFromLocalRelay(localRelayUrl, roomId) {
  const response = await fetch(
    `${localRelayUrl}/reply?room_id=${encodeURIComponent(roomId)}`,
    { method: "GET", headers: { Accept: "application/json" } }
  );
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Local relay HTTP ${response.status}: ${errText}`);
  }
  const data = await response.json();
  return {
    replyText: (data && (data.reply_text ?? data.replyText)) || "",
    mode: (data && data.mode) || "replace",
    repairNonce: (data && (data.repair_nonce ?? data.repairNonce)) || "",
    autoStartTyping: Boolean(data && (data.auto_start_typing ?? data.autoStartTyping ?? data.start_writing ?? data.startWriting))
  };
}

async function pullReplyFromLocalRelay(localRelayUrl, roomId) {
  const payload = await pullReplyPayloadFromLocalRelay(localRelayUrl, roomId);
  return payload.replyText || "";
}

async function upsertRelaySession(patchFields) {
  const { supabaseUrl, supabaseKey, roomId } = await getRelayConfig();
  if (!supabaseUrl || !supabaseKey) throw new Error("Missing Supabase URL or key");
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
  if (!supabaseUrl || !supabaseKey) throw new Error("Missing Supabase URL or key");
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
      const active = document.activeElement;
      let focusedText = "";
      if (active) {
        const tag = (active.tagName || "").toUpperCase();
        if (tag === "TEXTAREA" || (tag === "INPUT" && !/password|hidden|checkbox|radio|button|submit/i.test(active.type || ""))) {
          focusedText = String(active.value || "").trim();
        } else if (active.isContentEditable) {
          focusedText = String(active.innerText || active.textContent || "").trim();
        }
      }
      const clone = document.body ? document.body.cloneNode(true) : null;
      if (!clone && !focusedText) return { text: "", url: location.href };
      let bodyText = "";
      if (clone) {
        clone.querySelectorAll("script, style, noscript, iframe").forEach((el) => el.remove());
        bodyText = String(clone.innerText || clone.textContent || "")
          .replace(/\r\n/g, "\n")
          .replace(/[ \t]+/g, " ")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
      }
      const combined = focusedText && !bodyText.includes(focusedText)
        ? `${focusedText}\n\n${bodyText}`.trim()
        : (bodyText || focusedText);
      return { text: combined.slice(0, 12000), url: location.href };
    }
  });
  return result || { text: "", url: "" };
}

async function resetTypingStateForNewText(newSavedText = null) {
  activeRunToken += 1;
  const patch = {
    typeIndex: 0,
    isPaused: false,
    isStopped: false,
    isTyping: false
  };
  if (typeof newSavedText === "string") {
    patch.savedText = newSavedText;
  }
  await chrome.storage.local.set(patch);
}

async function handleStealthCapture() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !tab.id) throw new Error("No active tab found");

  const extracted = await extractPageTextInTab(tab.id);
  const prev = await chrome.storage.local.get({ lastCapturedText: "" });
  const textChanged = extracted.text !== (prev.lastCapturedText || "");

  await chrome.storage.local.set({
    lastCapturedText: extracted.text,
    lastCapturedUrl: extracted.url,
    lastCapturedAt: new Date().toISOString()
  });

  // Always reset typing progress on capture so new text starts fresh from 0
  await resetTypingStateForNewText();

  const { localRelayUrl, roomId } = await getRelayConfig();
  let source = "local-only";
  if (localRelayUrl) {
    try {
      await pushCaptureToLocalRelay(localRelayUrl, roomId, extracted);
      source = "local-wifi";
    } catch (relayErr) {
      throw new Error(`Relay push failed (${localRelayUrl}): ${relayErr.message || relayErr}`);
    }
  }

  return { ok: true, length: extracted.text.length, roomId, source, reset: textChanged };
}

async function handlePullReply() {
  const { localRelayUrl, roomId } = await getRelayConfig();
  let replyText = "";
  let source = "local";

  if (localRelayUrl) {
    try {
      replyText = await pullReplyFromLocalRelay(localRelayUrl, roomId);
      source = "local-wifi";
    } catch (localErr) {
      throw new Error(`Local relay failed: ${localErr.message || localErr}`);
    }
  } else {
    throw new Error("Local relay URL is not configured");
  }

  if (replyText) {
    const cur = await chrome.storage.local.get({ savedText: "" });
    if (replyText !== (cur.savedText || "")) {
      await resetTypingStateForNewText(replyText);
    }
  }
  return { ok: true, replyText, source };
}

async function injectCharIntoTab(tabId, charToInsert) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (ch) => {
      function getDeepActive(root) {
        let el = root.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
          el = el.shadowRoot.activeElement;
        }
        return el;
      }
      const active = getDeepActive(document);
      if (!active) return false;
      const tag = (active.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") {
        const cleanCh = ch === "\r" ? "\n" : ch;
        const s = active.selectionStart ?? active.value.length;
        const e = active.selectionEnd ?? active.value.length;
        const nextVal = active.value.slice(0, s) + cleanCh + active.value.slice(e);
        const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) {
          setter.call(active, nextVal);
        } else {
          active.value = nextVal;
        }
        active.selectionStart = active.selectionEnd = s + cleanCh.length;
        if (cleanCh === "\n") {
          active.dispatchEvent(new InputEvent("input", { bubbles: true, data: "\n", inputType: "insertText" }));
        } else {
          active.dispatchEvent(new InputEvent("input", { bubbles: true, data: cleanCh, inputType: "insertText" }));
        }
        return true;
      }
      if (active.isContentEditable) {
        if (ch === "\n" || ch === "\r") {
          const okBreak = document.execCommand("insertLineBreak", false, null);
          if (!okBreak) {
            document.execCommand("insertText", false, "\n");
          }
        } else {
          document.execCommand("insertText", false, ch);
        }
        return true;
      }
      return false;
    },
    args: [charToInsert]
  });
  return Array.isArray(results) && results.some((r) => r && r.result === true);
}

async function deleteCharInTab(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      function getDeepActive(root) {
        let el = root.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
          el = el.shadowRoot.activeElement;
        }
        return el;
      }
      const active = getDeepActive(document);
      if (!active) return false;
      const tag = (active.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") {
        const s = active.selectionStart ?? active.value.length;
        if (s > 0) {
          const nextVal = active.value.slice(0, s - 1) + active.value.slice(s);
          const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) {
            setter.call(active, nextVal);
          } else {
            active.value = nextVal;
          }
          active.selectionStart = active.selectionEnd = s - 1;
          active.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        }
        return true;
      }
      if (active.isContentEditable) {
        document.execCommand("delete", false, null);
        return true;
      }
      return false;
    }
  });
}

// --- Auto-indent alignment helper for code editors ---
async function alignAutoIndentAfterNewline(tabId, nextCharIsNewline) {
  if (nextCharIsNewline) return;
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      function getDeepActive(root) {
        let el = root.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
          el = el.shadowRoot.activeElement;
        }
        return el;
      }
      const active = getDeepActive(document);
      if (!active) return;
      const tag = (active.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") {
        const pos = active.selectionStart ?? active.value.length;
        const before = active.value.slice(0, pos);
        const lineStart = before.lastIndexOf("\n") + 1;
        const currentLinePrefix = before.slice(lineStart);
        // If editor auto-inserted leading spaces/tabs on the new line, clear them
        if (currentLinePrefix.length > 0 && /^[ \t]+$/.test(currentLinePrefix)) {
          const after = active.value.slice(pos);
          const nextVal = active.value.slice(0, lineStart) + after;
          const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) {
            setter.call(active, nextVal);
          } else {
            active.value = nextVal;
          }
          active.selectionStart = active.selectionEnd = lineStart;
          active.dispatchEvent(new InputEvent("input", { bubbles: true, data: null, inputType: "insertText" }));
        }
      }
    }
  });
}

async function sleepCancellable(totalMs, myToken) {
  let remaining = totalMs;
  while (remaining > 0) {
    if (activeRunToken !== myToken) return "superseded";
    const ctrl = await chrome.storage.local.get({ isPaused: false, isStopped: false });
    if (ctrl.isStopped) return "stopped";
    if (ctrl.isPaused) return "paused";
    const step = Math.min(120, remaining);
    await sleep(step);
    remaining -= step;
  }
  return "ok";
}

async function runCharacterTyping() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;

  const myToken = ++activeRunToken;

  let state = await chrome.storage.local.get({
    savedText: "",
    typeIndex: 0,
    isPaused: false,
    isStopped: false,
    typoEnabled: true,
    typoPercent: 4,
    speedMs: 60,
  });

  if (!state.savedText) {
    try {
      const pulled = await handlePullReply();
      if (pulled.replyText) {
        state = await chrome.storage.local.get({
          savedText: "",
          typeIndex: 0,
          typoEnabled: true,
          typoPercent: 4,
          speedMs: 60,
        });
      }
    } catch (_) {}
  }

  const text = state.savedText || "";
  if (!text) return;

  let idx = Number(state.typeIndex) || 0;
  if (idx < 0 || idx >= text.length) {
    idx = 0;
  }

  const typoEnabled = state.typoEnabled !== false;
  const rawPct = Number(state.typoPercent);
  const typoRate = typoEnabled
    ? Math.max(0, Math.min(1, (Number.isFinite(rawPct) ? rawPct : 4) / 100))
    : 0;
  const rawSpeed = Number(state.speedMs);
  const baseDelayMs = Number.isFinite(rawSpeed) ? Math.max(5, Math.min(1000, rawSpeed)) : 60;

  await chrome.storage.local.set({
    typeIndex: idx,
    isTyping: true,
    isPaused: false,
    isStopped: false
  });

  try {
    while (idx < text.length) {
      if (activeRunToken !== myToken) return;

      const ctrl = await chrome.storage.local.get({ isPaused: false, isStopped: false });
      if (ctrl.isStopped) {
        await chrome.storage.local.set({ typeIndex: 0, isTyping: false, isPaused: false, isStopped: true });
        return;
      }
      if (ctrl.isPaused) {
        await chrome.storage.local.set({ typeIndex: idx, isTyping: false, isPaused: true });
        return;
      }

      const ch = text[idx];
      const lower = ch.toLowerCase();
      const pool = QWERTY_NEIGHBORS[lower];

      if (pool && pool.length > 0 && typoRate > 0 && Math.random() < typoRate) {
        const typoRaw = pool[Math.floor(Math.random() * pool.length)];
        const typoChar = ch === ch.toUpperCase() ? typoRaw.toUpperCase() : typoRaw;
        const okTypo = await injectCharIntoTab(tab.id, typoChar);
        if (!okTypo) {
          await chrome.storage.local.set({ isTyping: false });
          return;
        }
        await sleep(Math.max(25, Math.round(baseDelayMs * 1.1)));
        await deleteCharInTab(tab.id);
        await sleep(Math.max(25, Math.round(baseDelayMs * 1.0)));
      }

      const ok = await injectCharIntoTab(tab.id, ch);
      if (!ok) {
        await chrome.storage.local.set({ isTyping: false });
        return;
      }

      idx += 1;
      await chrome.storage.local.set({ typeIndex: idx });

      const jitterSpan = Math.max(10, Math.round(baseDelayMs * 0.5));
      const minDelay = Math.max(5, Math.round(baseDelayMs * 0.75));
      const dStatus = await sleepCancellable(minDelay + Math.floor(Math.random() * jitterSpan), myToken);
      if (dStatus !== "ok") {
        if (dStatus === "paused") {
          await chrome.storage.local.set({ typeIndex: idx, isTyping: false, isPaused: true });
        } else if (dStatus === "stopped") {
          await chrome.storage.local.set({ typeIndex: 0, isTyping: false, isPaused: false, isStopped: true });
        }
        return;
      }
    }

    await chrome.storage.local.set({
      typeIndex: text.length,
      isTyping: false,
      isPaused: false,
      isStopped: false
    });
  } catch (_) {
    await chrome.storage.local.set({ isTyping: false });
  }
}

// --- Blank-line / newline spacing helper for code blocks ---
function getExtraNewlineDelayMs(text, idx) {
  const ch = text[idx] || "";
  if (ch === "\n" || ch === "\r") {
    const nextCh = text[idx + 1] || "";
    const prevCh = text[idx - 1] || "";
    // Double newline / blank line between code blocks or paragraphs
    if (nextCh === "\n" || prevCh === "\n") {
      return 110;
    }
    return 45;
  }
  return 0;
}

async function handlePasteStopContinueShortcut() {
  const st = await chrome.storage.local.get({
    isTyping: false,
    isPaused: false,
    isStopped: false,
    savedText: "",
    typeIndex: 0
  });

  // Action 2: STOP (when currently auto-typing)
  if (st.isTyping) {
    activeRunToken += 1;
    await chrome.storage.local.set({
      isTyping: false,
      isPaused: true,
      isStopped: false
    });
    return;
  }

  // Action 3: CONTINUE (when paused mid-text)
  if (st.isPaused) {
    await chrome.storage.local.set({
      isPaused: false,
      isStopped: false
    });
    runCharacterTyping();
    return;
  }

  // Action 1: PASTE (pull fresh reply if changed, or start from index 0 and auto-type to end)
  try {
    await handlePullReply();
  } catch (_) {}

  const latest = await chrome.storage.local.get({ savedText: "", typeIndex: 0 });
  if (latest.savedText && latest.typeIndex >= latest.savedText.length) {
    await chrome.storage.local.set({ typeIndex: 0 });
  }
  await chrome.storage.local.set({ isPaused: false, isStopped: false });
  runCharacterTyping();
}

async function pageRepairEdit({ mode, oldText, newText, pickIdx, charDelayMs = 60 }) {
  const NL = s => String(s ?? '').replace(/\r\n?/g, '\n');
  const norm = s => s.replace(/\u00a0/g, ' ').replace(/[ \t]+$/, '');
  const same = (a, b) => norm(a) === norm(b);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const delayMs = Number.isFinite(Number(charDelayMs)) && Number(charDelayMs) >= 0 ? Number(charDelayMs) : 60;
  const oldL = NL(oldText).split('\n');
  const newL = NL(newText).split('\n');

  let i = 0;
  while (i < oldL.length && i < newL.length && same(oldL[i], newL[i])) i++;
  let j = 0;
  while (j < oldL.length - i && j < newL.length - i &&
         same(oldL[oldL.length - 1 - j], newL[newL.length - 1 - j])) j++;
  const O = oldL.slice(i, oldL.length - j);
  const N = newL.slice(i, newL.length - j);
  const diff = { startLine: i, oldRegion: O, newRegion: N };
  if (!O.length && !N.length) return { noChange: true, diff };

  const ctxBefore = oldL.slice(Math.max(0, i - 2), i);
  const ctxAfter = oldL.slice(oldL.length - j, oldL.length - j + 2);

  // Returns the line index in L where the changed region starts, or null. Never guesses "the bottom".
  const locate = L => {
    const ok = p =>
      p - ctxBefore.length >= 0 &&
      ctxBefore.every((s, x) => L[p - ctxBefore.length + x] !== undefined && same(L[p - ctxBefore.length + x], s)) &&
      O.every((s, x) => L[p + x] !== undefined && same(L[p + x], s)) &&
      ctxAfter.every((s, x) => L[p + O.length + x] !== undefined && same(L[p + O.length + x], s));
    if (ok(i)) return i;
    const hits = [];
    for (let p = 0; p <= L.length; p++) if (ok(p)) hits.push(p);
    if (hits.length) {
      hits.sort((a, b) => Math.abs(a - i) - Math.abs(b - i));
      return hits[0];
    }

    if (O.length > 0) {
      const lineMatches = [];
      for (let p = 0; p <= L.length - O.length; p++) {
        if (O.every((s, x) => same(L[p + x], s))) lineMatches.push(p);
      }
      if (!lineMatches.length) return null;
      lineMatches.sort((a, b) => Math.abs(a - i) - Math.abs(b - i));
      return lineMatches[0];
    }

    // Pure insertion: anchor on a surviving neighbour line; otherwise refuse.
    const cands = [];
    if (ctxBefore.length) {
      const b = ctxBefore[ctxBefore.length - 1];
      for (let p = 1; p <= L.length; p++) if (same(L[p - 1], b)) cands.push(p);
    }
    if (ctxAfter.length) {
      for (let p = 0; p < L.length; p++) if (same(L[p], ctxAfter[0])) cands.push(p);
    }
    if (!cands.length) return null;
    cands.sort((a, b) => Math.abs(a - i) - Math.abs(b - i));
    return cands[0];
  };

  const computeSpan = (L, loc) => {
    const last = L.length - 1;
    const ls = n => ({ line: n, ch: 0 });
    const le = n => ({ line: n, ch: (L[n] || '').length });
    if (!O.length) {
      if (loc <= last) return { from: ls(loc), to: ls(loc), text: N.join('\n') + '\n' };
      return { from: le(last), to: le(last), text: '\n' + N.join('\n') };
    }
    const endLine = Math.min(last, loc + O.length - 1);
    if (N.length) return { from: ls(loc), to: le(endLine), text: N.join('\n') };
    if (endLine < last) return { from: ls(loc), to: ls(endLine + 1), text: '' };
    if (loc > 0) return { from: le(loc - 1), to: le(endLine), text: '' };
    return { from: ls(0), to: le(last), text: '' };
  };
  const toOffset = (L, p) => { let o = 0; for (let n = 0; n < p.line; n++) o += (L[n] || '').length + 1; return o + p.ch; };
  const offToPos = (T, off) => {
    let line = 0, start = 0;
    for (;;) {
      const nl = T.indexOf('\n', start);
      if (nl === -1 || nl >= off) return { line, ch: off - start };
      line++; start = nl + 1;
    }
  };

  const deepAll = (root, sel, acc = []) => {
    root.querySelectorAll(sel).forEach(e => acc.push(e));
    root.querySelectorAll('*').forEach(e => e.shadowRoot && deepAll(e.shadowRoot, sel, acc));
    return acc;
  };
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const adapters = [];

  // All adapters take offsets in the "\n"-normalised text, so CRLF models cannot shift the edit.
  try {
    (window.monaco?.editor?.getEditors?.() || []).forEach(ed => {
      const m = ed.getModel(); if (!m) return;
      adapters.push({ kind: 'monaco', el: ed.getDomNode(), text: () => m.getValue(),
        applyOffsets(from, to, ins) {
          const T = NL(m.getValue());
          const sp = offToPos(T, from), ep = offToPos(T, to);
          ed.executeEdits('relay', [{ range: new window.monaco.Range(sp.line + 1, sp.ch + 1, ep.line + 1, ep.ch + 1), text: ins, forceMoveMarkers: true }]);
          ed.revealLineInCenterIfOutsideViewport?.(sp.line + 1);
        } });
    });
  } catch (e) {}

  document.querySelectorAll('.CodeMirror').forEach(el => {
    const cm = el.CodeMirror; if (!cm) return;
    adapters.push({ kind: 'cm5', el, text: () => cm.getValue(),
      applyOffsets(from, to, ins) {
        const T = NL(cm.getValue());
        const sp = offToPos(T, from), ep = offToPos(T, to);
        cm.replaceRange(ins, { line: sp.line, ch: sp.ch }, { line: ep.line, ch: ep.ch });
        cm.scrollIntoView({ line: sp.line, ch: sp.ch }, 80);
      } });
  });

  document.querySelectorAll('.ace_editor').forEach(el => {
    const ed = el.env && el.env.editor; if (!ed) return;
    adapters.push({ kind: 'ace', el, text: () => ed.getValue(),
      applyOffsets(from, to, ins) {
        const T = NL(ed.getValue());
        const sp = offToPos(T, from), ep = offToPos(T, to);
        const R = window.ace.require('ace/range').Range;
        ed.session.replace(new R(sp.line, sp.ch, ep.line, ep.ch), ins);
        ed.scrollToLine(sp.line + 1, true, true);
      } });
  });

  const setNative = (el, v, ins) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ins }));
  };

  const flat = el => {
    const segs = []; let t = '';
    const w = n => {
      if (n.nodeType === 3) { segs.push({ n, s: t.length, e: t.length + n.data.length }); t += n.data; }
      else if (n.nodeName === 'BR') { segs.push({ br: n, s: t.length, e: t.length + 1 }); t += '\n'; }
      else n.childNodes.forEach(w);
    };
    w(el); return { segs, t };
  };

  const makeCE = el => {
    const view = (el.cmView && el.cmView.view) || (el.cmTile && el.cmTile.view);
    if (view) return { kind: 'cm6', el, text: () => view.state.doc.toString(),
      applyOffsets(from, to, ins) { view.dispatch({ changes: { from, to, insert: ins }, selection: { anchor: from + ins.length }, scrollIntoView: true }); } };

    // Re-assert focus + selection on EVERY edit so a re-render cannot leave the caret at the bottom.
    const setSel = (s, e) => {
      const r = document.createRange();
      r.setStart(s[0], s[1]); r.setEnd(e[0], e[1]);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      const n = r.startContainer;
      (n.nodeType === 1 ? n : n.parentElement)?.scrollIntoView?.({ block: 'nearest' });
    };
    const run = (ins, nlCmd) => {
      if (ins === '') return document.execCommand('delete');
      if (ins === '\n') return document.execCommand(nlCmd);
      return document.execCommand('insertText', false, ins);
    };

    const kids = [...el.children];
    if (kids.length && kids.every(c => /^(DIV|P|LI|PRE)$/.test(c.tagName))) {
      const inBlock = (blk, ch) => {
        const w = document.createTreeWalker(blk, NodeFilter.SHOW_TEXT);
        let acc = 0;
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          if (ch <= acc + n.data.length) return [n, ch - acc];
          acc += n.data.length;
        }
        return [blk, 0];
      };
      const blockPt = pos => {
        const b = [...el.children]; let off = 0;
        for (const blk of b) {
          const len = blk.textContent.length;
          if (pos <= off + len) return inBlock(blk, pos - off);
          off += len + 1;
        }
        const last = b[b.length - 1];
        return inBlock(last, last.textContent.length);
      };
      return { kind: 'ce-blocks', el, text: () => [...el.children].map(c => c.textContent).join('\n'),
        applyOffsets(from, to, ins) {
          el.focus({ preventScroll: true });
          setSel(blockPt(from), blockPt(to));
          run(ins, 'insertParagraph');
        } };
    }

    return { kind: 'ce-flat', el, text: () => flat(el).t,
      applyOffsets(from, to, ins) {
        const { segs } = flat(el);
        const at = pos => {
          for (const g of segs) if (pos >= g.s && pos <= g.e) {
            if (g.n) return [g.n, pos - g.s];
            const idx = [...g.br.parentNode.childNodes].indexOf(g.br);
            return [g.br.parentNode, pos === g.s ? idx : idx + 1];
          }
          return [el, el.childNodes.length];
        };
        el.focus({ preventScroll: true });
        setSel(at(from), at(to));
        run(ins, 'insertLineBreak');
      } };
  };

  const nativeSel = 'textarea, input:not([type]), input[type=text], input[type=search], [contenteditable]:not([contenteditable=false])';
  deepAll(document, nativeSel).forEach(el => {
    if (!visible(el)) return;
    if (el.closest('.monaco-editor, .CodeMirror, .ace_editor')) return;
    if ('value' in el) {
      adapters.push({ kind: 'textcontrol', el, text: () => el.value,
        applyOffsets(from, to, ins) {
          const top = el.scrollTop;
          el.focus({ preventScroll: true });
          const normRaw = NL(el.value);
          const safeFrom = Math.max(0, Math.min(from, normRaw.length));
          const safeTo = Math.max(safeFrom, Math.min(to, normRaw.length));
          const updated = normRaw.slice(0, safeFrom) + ins + normRaw.slice(safeTo);
          el.setSelectionRange(safeFrom, safeTo);
          let ok = false;
          try { ok = ins === '' ? document.execCommand('delete') : document.execCommand('insertText', false, ins); } catch (e) {}
          if (!ok || NL(el.value) !== updated) {
            setNative(el, updated, ins);
            const caret = Math.min(updated.length, safeFrom + ins.length);
            el.setSelectionRange(caret, caret);
          }
          el.scrollTop = top;
        } });
    } else adapters.push(makeCE(el));
  });

  const oldSet = new Set(oldL.map(norm).filter(Boolean));
  const active = a => a.el && (a.el === document.activeElement || a.el.contains(document.activeElement));
  const rank = a => {
    const L = NL(a.text()).split('\n');
    const have = new Set(L.map(norm)); let hit = 0;
    oldSet.forEach(l => have.has(l) && hit++);
    const overlap = oldSet.size ? hit / oldSet.size : 0;
    return { L, overlap, loc: locate(L), active: !!active(a) };
  };

  if (mode === 'probe') {
    return {
      frame: { url: location.href, top: window === window.top },
      diff,
      candidates: adapters.map((a, idx) => {
        const r = rank(a);
        return { idx, kind: a.kind, tag: a.el && a.el.tagName, id: a.el && a.el.id,
                 overlap: +r.overlap.toFixed(2), located: r.loc, active: r.active,
                 score: r.overlap + (r.active ? 0.2 : 0), lines: r.L.length,
                 preview: NL(a.text()).slice(0, 60) };
      })
    };
  }

  const a = adapters[pickIdx];
  if (!a) return { ok: false, reason: 'adapter_missing', diff };
  const { L, loc } = rank(a);
  if (loc === null) return { ok: false, reason: 'changed_region_not_found_or_ambiguous', diff };
  const before = L.join('\n');
  const lineOff = n => { let o = 0; for (let x = 0; x < n; x++) o += L[x].length + 1; return o; };

  // Smallest edit: common prefix/suffix trimmed (surrogate-pair safe), offsets in `before`.
  const trim = (o, n, base) => {
    let p = 0;
    while (p < o.length && p < n.length && o[p] === n[p]) p++;
    if (p && /[\ud800-\udbff]/.test(o[p - 1])) p--;
    let s = 0;
    while (s < o.length - p && s < n.length - p && o[o.length - 1 - s] === n[n.length - 1 - s]) s++;
    if (s && /[\udc00-\udfff]/.test(o[o.length - s])) s--;
    return { from: base + p, to: base + o.length - s, ins: n.slice(p, n.length - s) };
  };

  const segs = [];
  if (O.length && O.length === N.length) {
    // same line count: edit only the lines that differ, each in place
    for (let x = 0; x < N.length; x++) {
      const cur = L[loc + x] ?? '';
      if (same(cur, N[x])) continue;
      segs.push(trim(cur, N[x], lineOff(loc + x)));
    }
  } else {
    const span = computeSpan(L, loc);
    const fullFrom = toOffset(L, span.from), fullTo = toOffset(L, span.to);
    segs.push(trim(before.slice(fullFrom, fullTo), span.text, fullFrom));
  }
  const todo = segs.filter(g => g.to > g.from || g.ins !== '');

  // Execute: backspace the old characters one by one, then type the new ones one by one,
  // `delayMs` apart (the saved speedMs). Abort if the live text ever differs from what we expect.
  const sameDoc = (A, B) => A.length === B.length && A.every((s, x) => same(s, B[x]));
  let doc = before, shift = 0, ops = 0;
  const stamps = [];
  const step = async (from, to, ins) => {
    if (ops > 0 && delayMs > 0) await sleep(delayMs);
    if (!sameDoc(NL(a.text()).split('\n'), doc.split('\n'))) throw new Error('editor_changed_during_repair');
    a.applyOffsets(from, to, ins);
    stamps.push(performance.now()); ops++;
    doc = doc.slice(0, from) + ins + doc.slice(to);
  };
  const paceInfo = () => {
    const gaps = stamps.slice(1).map((t, x) => t - stamps[x]);
    return { speedMs: delayMs, ops,
             gapMs: gaps.length ? { min: +Math.min(...gaps).toFixed(1), avg: +(gaps.reduce((s, g) => s + g, 0) / gaps.length).toFixed(1), max: +Math.max(...gaps).toFixed(1) } : null };
  };
  try {
    for (const g of todo) {
      const from = g.from + shift, to = g.to + shift;
      const del = Array.from(before.slice(g.from, g.to));
      let end = to;
      for (let k = del.length - 1; k >= 0; k--) { await step(end - del[k].length, end, ''); end -= del[k].length; }
      let at = from;
      for (const ch of Array.from(g.ins)) { await step(at, at, ch); at += ch.length; }
      shift += g.ins.length - (g.to - g.from);
    }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e), kind: a.kind, line: loc, diff, pace: paceInfo(), backup: before };
  }

  const after = NL(a.text()).split('\n');
  const expected = L.slice(0, loc).concat(N, L.slice(loc + O.length));
  const verified = sameDoc(after, expected);
  return { ok: verified, verified, kind: a.kind, line: loc, diff, edits: todo, pace: paceInfo(),
           backup: verified ? undefined : before };
}

async function repairEdit(tabId, oldText, newText, { dryRun = false, charDelayMs = null, forceDelay = false } = {}) {
  // The saved speedMs (default 60) is authoritative; a caller value only wins with forceDelay: true.
  let effectiveDelayMs = 60;
  try {
    const cfg = await chrome.storage.local.get({ speedMs: 60 });
    const parsed = Number(cfg.speedMs);
    effectiveDelayMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : 60;
  } catch (_) {}
  if (forceDelay && typeof charDelayMs === 'number' && Number.isFinite(charDelayMs) && charDelayMs >= 0) effectiveDelayMs = charDelayMs;
  console.log('[repair] speedMs in use', effectiveDelayMs);
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tabId, { active: true });
  } catch (e) { console.warn('[repair] focus step failed', e); }

  let probes = [];
  try {
    probes = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, world: 'MAIN', func: pageRepairEdit,
      args: [{ mode: 'probe', oldText, newText, charDelayMs: effectiveDelayMs }]
    });
  } catch (e) { return { ok: false, reason: 'probe_failed', error: String(e) }; }

  const all = [];
  for (const p of probes) {
    if (!p.result || p.result.noChange) continue;
    for (const c of p.result.candidates) all.push({ frameId: p.frameId, frame: p.result.frame, ...c });
  }
  const located = all.filter(c => c.located !== null).sort((a, b) => b.score - a.score);
  const report = { diff: probes.find(p => p.result)?.result?.diff, candidates: all, picked: located[0] || null };
  console.log('[repair] probe', report);

  if (!located.length) return { ok: false, reason: 'no_editor_contains_old_text', ...report };
  if (located[1] && located[0].score - located[1].score < 0.05 && !located[0].active)
    return { ok: false, reason: 'ambiguous_targets', ...report };
  if (dryRun) return { ok: true, dryRun: true, ...report };

  const [res] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [located[0].frameId] }, world: 'MAIN', func: pageRepairEdit,
    args: [{ mode: 'apply', oldText, newText, pickIdx: located[0].idx, charDelayMs: effectiveDelayMs }]
  });
  console.log('[repair] apply', res.result);
  return { ...res.result, picked: located[0] };
}

async function applySmartRepairToActiveTab(tabId, oldText, newText, opts = {}) {
  return await repairEdit(tabId, oldText, newText, opts);
}

async function hasFocusedTypingTarget(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const deepActive = (root) => {
          let el = root.activeElement;
          while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
          }
          return el;
        };
        const el = deepActive(document);
        if (!el || el === document.body || el === document.documentElement) return false;
        const tag = (el.tagName || "").toUpperCase();
        if (tag === "TEXTAREA") return !el.readOnly && !el.disabled;
        if (tag === "INPUT") {
          const type = (el.type || "text").toLowerCase();
          const textTypes = ["text", "search", "url", "email", "tel", "password", "number"];
          return textTypes.includes(type) && !el.readOnly && !el.disabled;
        }
        if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") return true;
        if (el.closest?.(".monaco-editor, .CodeMirror, .ace_editor, .cm-editor, [role='textbox']")) return true;
        return false;
      }
    });
    return Array.isArray(results) && results.some((r) => Boolean(r && r.result));
  } catch (_) {
    return false;
  }
}

async function syncLatestReplyIfChanged() {
  try {
    const { localRelayUrl, roomId } = await getRelayConfig();
    if (!localRelayUrl) return;
    const payload = await pullReplyPayloadFromLocalRelay(localRelayUrl, roomId);
    const replyText = payload.replyText || "";
    if (!replyText) return;

    const state = await chrome.storage.local.get({
      savedText: "",
      lastRepairNonce: "",
      lastRepairText: ""
    });

    const nonceChanged =
      Boolean(payload.repairNonce) &&
      payload.repairNonce !== state.lastRepairNonce;
    const repairTextChanged = replyText !== (state.lastRepairText || "");
    const isRepair =
      payload.mode === "repair" &&
      (nonceChanged || repairTextChanged);

    if (isRepair) {
      await chrome.storage.local.set({
        lastRepairNonce: payload.repairNonce || state.lastRepairNonce || "",
        lastRepairText: replyText,
        isPaused: false,
        isStopped: true
      });
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!activeTab || !activeTab.id) {
          throw new Error("NO_ACTIVE_TAB");
        }
        const priorText = payload.oldText || state.savedText || replyText;
        const repRes = await applySmartRepairToActiveTab(activeTab.id, priorText, replyText);
        const appliedOk = Boolean(repRes && repRes.ok);
        if (appliedOk) {
          await chrome.storage.local.set({ savedText: replyText });
        }
        await chrome.storage.local.set({
          lastRepairStatus: {
            ok: appliedOk,
            at: new Date().toISOString(),
            nonce: payload.repairNonce || "",
            ...repRes
          }
        });
        console.log("[AHBY] Smart repair result:", repRes);
      } catch (repErr) {
        const msg = repErr && repErr.message ? repErr.message : String(repErr);
        await chrome.storage.local.set({
          lastRepairStatus: { ok: false, at: new Date().toISOString(), error: msg }
        });
        console.warn("[AHBY] Smart repair failed:", msg);
      }
      return;
    }

    if (payload.mode !== "repair" && replyText !== (state.savedText || "")) {
      await resetTypingStateForNewText(replyText);
      if (payload.autoStartTyping) {
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (activeTab && activeTab.id && await hasFocusedTypingTarget(activeTab.id)) {
          await chrome.storage.local.set({ isPaused: false, isStopped: false });
          runCharacterTyping();
        }
      }
    }
  } catch (err) {
    console.debug("[AHBY] syncLatestReplyIfChanged tick skipped:", err?.message || err);
  }
}

setInterval(() => {
  syncLatestReplyIfChanged();
}, 2000);

if (chrome.alarms && chrome.alarms.create && chrome.alarms.onAlarm) {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.alarms.create("ahby-relay-poll", { periodInMinutes: 1 });
  });
  chrome.runtime.onStartup.addListener(() => {
    chrome.alarms.create("ahby-relay-poll", { periodInMinutes: 1 });
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === "ahby-relay-poll") {
      syncLatestReplyIfChanged();
    }
  });
}


async function flashBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
    setTimeout(() => {
      chrome.action.setBadgeText({ text: "" }).catch(() => {});
    }, 2000);
  } catch (_) {}
}

chrome.commands.onCommand.addListener(async (command) => {
  try {
    if (command === "type-saved-text") {
      await handlePasteStopContinueShortcut();
    } else if (command === "push-page-capture") {
      const res = await handleStealthCapture();
      await chrome.storage.local.set({
        lastCaptureStatus: { ok: true, at: new Date().toISOString(), ...res }
      });
      console.log("[AHBY] Ctrl+Shift+U push-page-capture OK:", res);
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    await chrome.storage.local.set({
      lastCaptureStatus: { ok: false, at: new Date().toISOString(), error: msg }
    });
    console.warn("[AHBY] Ctrl+Shift+U push-page-capture failed:", msg);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === "POLL_RELAY_NOW") {
    syncLatestReplyIfChanged()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "AUTO_PAGE_CHANGED") {
    chrome.storage.local.get({ isTyping: false, lastCapturedText: "" }).then(async (st) => {
      if (st.isTyping) {
        sendResponse({ ok: true, skipped: "typing" });
        return;
      }
      try {
        const res = await handleStealthCapture();
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    });
    return true;
  }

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

  if (message.type === "START_OR_RESUME_TYPING") {
    chrome.storage.local.set({ isPaused: false, isStopped: false }).then(() => {
      runCharacterTyping();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === "RESET_FOR_NEW_TEXT") {
    resetTypingStateForNewText(typeof message.savedText === "string" ? message.savedText : null)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

// === AHBY_CTRL_A_ACTIVE_BOX ===
async function __ahbyGetRelayConfig() {
  const data = await chrome.storage.local.get({
    localRelayUrl: "http://127.0.0.1:8787",
    roomId: "ahby-room-1"
  });
  const url = (data.localRelayUrl && String(data.localRelayUrl).trim().replace(/\/+$/, "")) || "http://127.0.0.1:8787";
  const room = (data.roomId && String(data.roomId).trim()) || "ahby-room-1";
  return { localRelayUrl: url, roomId: room };
}
let __ahbyLastCtrlANonce = "";
let __ahbyCtrlABusy = false;

function __ahbyExtractFromFocusedOrSelected() {
  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") {
      const t = String(el.type || "text").toLowerCase();
      return !["button", "submit", "reset", "checkbox", "radio", "file", "hidden", "image", "range", "color"].includes(t);
    }
    return Boolean(el.isContentEditable);
  }

  function readEditable(el) {
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      return String(el.value || "");
    }
    return String(el.innerText || el.textContent || "");
  }

  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }

  if (isEditable(active)) {
    const txt = readEditable(active);
    if (txt.trim()) return { ok: true, text: txt, source: "activeElement:" + active.tagName.toLowerCase(), url: window.location.href };
  }

  const selText = window.getSelection ? String(window.getSelection()) : "";
  if (selText.trim()) {
    return { ok: true, text: selText, source: "selection", url: window.location.href };
  }

  const editables = Array.from(document.querySelectorAll("textarea, input, [contenteditable='true'], [contenteditable='']")).filter(isEditable);
  for (const cand of editables) {
    const val = (cand.tagName === "TEXTAREA" || cand.tagName === "INPUT") ? String(cand.value || "") : String(cand.innerText || cand.textContent || "");
    if (val.trim()) {
      const txt = readEditable(cand);
      return { ok: true, text: txt, source: "firstNonEmptyEditable:" + cand.tagName.toLowerCase(), url: window.location.href };
    }
  }

  return { ok: false, text: "", source: "none", url: window.location.href };
}

async function __ahbyCaptureActiveBoxOnPC(localRelayUrl, roomId) {
  const tabs = await chrome.tabs.query({ active: true });
  const candidates = (tabs || []).filter((t) => {
    if (!t || !t.id || !t.url) return false;
    if (t.url.startsWith("chrome://") || t.url.startsWith("brave://") || t.url.startsWith("edge://") || t.url.startsWith("about:")) return false;
    if (t.url.includes(":8787")) return false;
    return true;
  });

  candidates.sort((a, b) => Number(Boolean(b.lastFocusedWindow)) - Number(Boolean(a.lastFocusedWindow)));
  if (!candidates.length) throw new Error("No eligible browser tab found on PC");

  let chosen = null;
  for (const tab of candidates) {
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: __ahbyExtractFromFocusedOrSelected
      });
      const hits = (frames || []).map((f) => f && f.result).filter((r) => r && r.ok && r.text && r.text.trim());
      if (hits.length) {
        const activeHit = hits.find((h) => String(h.source || "").startsWith("activeElement:")) || hits[0];
        chosen = { text: activeHit.text, url: activeHit.url || tab.url, source: activeHit.source };
        break;
      }
    } catch (_) {}
  }

  if (!chosen || !chosen.text.trim()) {
    throw new Error("No text found in focused input/textarea or selection on PC");
  }

  await pushCaptureToLocalRelay(localRelayUrl, roomId, { text: chosen.text, url: chosen.url });
  return { chars: chosen.text.length, source: chosen.source };
}

async function __ahbyPollCtrlASignal() {
  if (__ahbyCtrlABusy) return;
  __ahbyCtrlABusy = true;
  try {
    const cfg = await __ahbyGetRelayConfig();
    const res = await fetch(`${cfg.localRelayUrl}/state?room_id=${encodeURIComponent(cfg.roomId)}`, { cache: "no-store" });
    if (!res.ok) return;
    const st = await res.json();
    const nonce = String((st && st.ctrl_a_nonce) || "");
    if (nonce && nonce !== __ahbyLastCtrlANonce) {
      __ahbyLastCtrlANonce = nonce;
      const info = await __ahbyCaptureActiveBoxOnPC(cfg.localRelayUrl, cfg.roomId);
      console.log("[AHBY] Ctrl+A captured active box:", info);
    }
  } catch (err) {
    console.warn("[AHBY] Ctrl+A active box note:", err && err.message ? err.message : err);
  } finally {
    __ahbyCtrlABusy = false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("ahby_ctrl_a_keepalive", { periodInMinutes: 0.25 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("ahby_ctrl_a_keepalive", { periodInMinutes: 0.25 });
  __ahbyPollCtrlASignal();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === "ahby_ctrl_a_keepalive") {
    __ahbyPollCtrlASignal();
  }
});

setInterval(__ahbyPollCtrlASignal, 800);
__ahbyPollCtrlASignal();

// === AHBY_PAGE_CAPTURE_SIGNAL ===
let __ahbyLastPageCaptureNonce = "";
let __ahbyPageCaptureBusy = false;

async function __ahbyCaptureFullPageOnPC(localRelayUrl, roomId) {
  const tabs = await chrome.tabs.query({ active: true });
  const candidates = (tabs || []).filter((t) => {
    if (!t || !t.id || !t.url) return false;
    if (t.url.startsWith("chrome://") || t.url.startsWith("brave://") || t.url.startsWith("edge://") || t.url.startsWith("about:")) return false;
    if (t.url.includes(":8787")) return false;
    return true;
  });

  candidates.sort((a, b) => Number(Boolean(b.lastFocusedWindow)) - Number(Boolean(a.lastFocusedWindow)));
  if (!candidates.length) throw new Error("No eligible browser tab found on PC");

  let best = null;
  for (const tab of candidates) {
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => {
          const raw = (document.body && (document.body.innerText || document.body.textContent)) || "";
          const cleaned = String(raw).replace(/\n{3,}/g, "\n\n").trim();
          return { text: cleaned, url: window.location.href };
        }
      });
      const pieces = (frames || [])
        .map((f) => f && f.result && f.result.text ? String(f.result.text).trim() : "")
        .filter(Boolean);
      const joined = pieces.join("\n\n").trim();
      if (joined) {
        best = { text: joined, url: (frames[0] && frames[0].result && frames[0].result.url) || tab.url };
        break;
      }
    } catch (_) {}
  }

  if (!best || !best.text.trim()) {
    throw new Error("No page text found on active PC tab");
  }

  await pushCaptureToLocalRelay(localRelayUrl, roomId, { text: best.text, url: best.url });
  return best.text.length;
}

async function __ahbyPollPageCaptureSignal() {
  if (__ahbyPageCaptureBusy) return;
  __ahbyPageCaptureBusy = true;
  try {
    const cfg = await __ahbyGetRelayConfig();
    const res = await fetch(`${cfg.localRelayUrl}/state?room_id=${encodeURIComponent(cfg.roomId)}`, { cache: "no-store" });
    if (!res.ok) return;
    const st = await res.json();
    const nonce = String((st && st.page_capture_nonce) || "");
    if (nonce && nonce !== __ahbyLastPageCaptureNonce) {
      __ahbyLastPageCaptureNonce = nonce;
      const chars = await __ahbyCaptureFullPageOnPC(cfg.localRelayUrl, cfg.roomId);
      console.log("[AHBY] Full page capture pushed via UI button, chars:", chars);
    }
  } catch (err) {
    console.warn("[AHBY] Page capture poll note:", err && err.message ? err.message : err);
  } finally {
    __ahbyPageCaptureBusy = false;
  }
}

setInterval(__ahbyPollPageCaptureSignal, 800);
__ahbyPollPageCaptureSignal();

// === AHBY_SCREENSHOT_2UP_SIGNAL ===
let __ahbyLastShotNonce = "";
let __ahbyShotBusy = false;

async function __ahbyDataUrlToBitmap(dataUrl) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return await createImageBitmap(blob);
}

async function __ahbyBuild2UpImage(topDataUrl, bottomDataUrl) {
  const topBmp = await __ahbyDataUrlToBitmap(topDataUrl);
  if (!bottomDataUrl || typeof OffscreenCanvas === "undefined") {
    if (typeof OffscreenCanvas === "undefined") return topDataUrl;
    const c = new OffscreenCanvas(topBmp.width, topBmp.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(topBmp, 0, 0);
    const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return "data:image/jpeg;base64," + btoa(bin);
  }

  const botBmp = await __ahbyDataUrlToBitmap(bottomDataUrl);
  const gap = 8;
  const w = topBmp.width + gap + botBmp.width;
  const h = Math.max(topBmp.height, botBmp.height);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(topBmp, 0, 0);
  ctx.drawImage(botBmp, topBmp.width + gap, 0);

  const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  const outBuf = await outBlob.arrayBuffer();
  const bytes = new Uint8Array(outBuf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return "data:image/jpeg;base64," + btoa(bin);
}

async function __ahbyCapture2UpOnPC(localRelayUrl, roomId, nonce) {
  const tabs = await chrome.tabs.query({ active: true });
  const candidates = (tabs || []).filter((t) => {
    if (!t || !t.id || !t.url) return false;
    if (t.url.startsWith("chrome://") || t.url.startsWith("brave://") || t.url.startsWith("edge://") || t.url.startsWith("about:")) return false;
    if (t.url.includes(":8787")) return false;
    return true;
  });

  candidates.sort((a, b) => Number(Boolean(b.lastFocusedWindow)) - Number(Boolean(a.lastFocusedWindow)));
  if (!candidates.length) throw new Error("No eligible browser tab found for screenshot");

  const tab = candidates[0];
  const metricsRes = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({
      scrollY: window.scrollY || window.pageYOffset || 0,
      scrollHeight: Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0),
      clientHeight: window.innerHeight || (document.documentElement ? document.documentElement.clientHeight : 0)
    })
  });
  const m = (metricsRes && metricsRes[0] && metricsRes[0].result) || { scrollY: 0, scrollHeight: 0, clientHeight: 0 };
  const isTall = m.scrollHeight > (m.clientHeight + 120);

  if (isTall) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.scrollTo(0, 0) });
    await new Promise((r) => setTimeout(r, 120));
  }
  const topShot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });

  let bottomShot = "";
  if (isTall) {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.scrollTo(0, Math.max(0, document.documentElement.scrollHeight - window.innerHeight))
    });
    await new Promise((r) => setTimeout(r, 140));
    bottomShot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (y) => window.scrollTo(0, y),
      args: [m.scrollY]
    });
  }

  const finalDataUrl = await __ahbyBuild2UpImage(topShot, bottomShot);
  const resp = await fetch(`${localRelayUrl}/screenshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room_id: roomId,
      screenshot_nonce: nonce,
      screenshot_data_url: finalDataUrl,
      screenshot_at: new Date().toISOString()
    })
  });
  if (!resp.ok) throw new Error("Screenshot upload HTTP " + resp.status);
  return { tall: isTall, bytes: finalDataUrl.length };
}

async function __ahbyPollScreenshotSignal() {
  if (__ahbyShotBusy) return;
  __ahbyShotBusy = true;
  try {
    const cfg = await __ahbyGetRelayConfig();
    const res = await fetch(`${cfg.localRelayUrl}/state?room_id=${encodeURIComponent(cfg.roomId)}`, { cache: "no-store" });
    if (!res.ok) return;
    const st = await res.json();
    const nonce = String((st && st.screenshot_nonce) || "");
    const hasImg = Boolean(st && st.screenshot_data_url);
    if (nonce && !hasImg && nonce !== __ahbyLastShotNonce) {
      __ahbyLastShotNonce = nonce;
      const info = await __ahbyCapture2UpOnPC(cfg.localRelayUrl, cfg.roomId, nonce);
      console.log("[AHBY] Screenshot captured & pushed:", info);
    }
  } catch (err) {
    console.warn("[AHBY] Screenshot poll note:", err && err.message ? err.message : err);
  } finally {
    __ahbyShotBusy = false;
  }
}

setInterval(__ahbyPollScreenshotSignal, 900);
__ahbyPollScreenshotSignal();

importScripts("shot.js");
