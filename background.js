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
      const clone = document.body ? document.body.cloneNode(true) : null;
      if (!clone) return { text: "", url: location.href };
      clone.querySelectorAll("script, style, noscript, iframe").forEach((el) => el.remove());
      const raw = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
      return { text: raw.slice(0, 12000), url: location.href };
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
    } catch (_) {
      const cfg = await getRelayConfig();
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

async function pageRepairEdit({ mode, oldText, newText, pickIdx, charDelayMs = 35 }) {
  const NL = s => String(s ?? '').replace(/\r\n?/g, '\n');
  const norm = s => s.replace(/\u00a0/g, ' ').replace(/[ \t]+$/, '');
  const same = (a, b) => norm(a) === norm(b);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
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

  const locate = L => {
    const ok = p =>
      p - ctxBefore.length >= 0 &&
      ctxBefore.every((s, x) => L[p - ctxBefore.length + x] !== undefined && same(L[p - ctxBefore.length + x], s)) &&
      O.every((s, x) => L[p + x] !== undefined && same(L[p + x], s)) &&
      ctxAfter.every((s, x) => L[p + O.length + x] !== undefined && same(L[p + O.length + x], s));
    if (ok(i)) return i;
    const hits = [];
    for (let p = 0; p <= L.length; p++) if (ok(p)) hits.push(p);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      hits.sort((a, b) => Math.abs(a - i) - Math.abs(b - i));
      return hits[0];
    }

    // Exact/normalized line match for old region O (single-line or multi-line)
    if (O.length > 0) {
      if (i < L.length && same(L[i], O[0])) {
        if (O.length === 1 || (i + O.length <= L.length && O.every((s, x) => same(L[i + x], s)))) {
          return i;
        }
      }
      const lineMatches = [];
      for (let p = 0; p <= L.length - O.length; p++) {
        if (O.every((s, x) => same(L[p + x], s))) {
          lineMatches.push({ p, dist: Math.abs(p - i) });
        }
      }
      if (lineMatches.length) {
        lineMatches.sort((a, b) => a.dist - b.dist);
        return lineMatches[0].p;
      }
      // Never jump to bottom/random line if old line isn't present in L
      return null;
    }

    // Pure insertion (O.length === 0): clamp strictly to valid line index [0, L.length - 1]
    if (L.length > 0 && N.length > 0) {
      return Math.max(0, Math.min(i, L.length - 1));
    }
    return null;
  };

  const computeSpan = (L, loc, k) => {
    if (!L.length) {
      return { from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 }, text: N.join('\n') };
    }
    const last = L.length - 1;
    const safeLoc = Math.max(0, Math.min(loc, last));
    const ls = n => ({ line: n, ch: 0 });
    const le = n => ({ line: n, ch: (L[n] || '').length });
    const effK = Math.max(1, k || 1);
    const endLine = Math.min(last, safeLoc + effK - 1);
    if (N.length > 0) {
      return { from: ls(safeLoc), to: le(endLine), text: N.join('\n') };
    }
    if (safeLoc + effK <= last) {
      return { from: ls(safeLoc), to: ls(safeLoc + effK), text: '' };
    }
    if (safeLoc > 0) {
      return { from: le(safeLoc - 1), to: le(endLine), text: '' };
    }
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

  try {
    (window.monaco?.editor?.getEditors?.() || []).forEach(ed => {
      const m = ed.getModel(); if (!m) return;
      adapters.push({ kind: 'monaco', el: ed.getDomNode(), text: () => m.getValue(),
        applyOffsets(from, to, ins, _expected, line) {
          const sp = m.getPositionAt(from);
          const ep = m.getPositionAt(to);
          ed.executeEdits('relay', [{ range: new window.monaco.Range(sp.lineNumber, sp.column, ep.lineNumber, ep.column), text: ins, forceMoveMarkers: true }]);
          ed.revealLineInCenter((line ?? (sp.lineNumber - 1)) + 1);
        } });
    });
  } catch (e) {}

  document.querySelectorAll('.CodeMirror').forEach(el => {
    const cm = el.CodeMirror; if (!cm) return;
    adapters.push({ kind: 'cm5', el, text: () => cm.getValue(),
      applyOffsets(from, to, ins, _expected, line) {
        const sp = cm.posFromIndex(from);
        const ep = cm.posFromIndex(to);
        cm.replaceRange(ins, sp, ep);
        cm.scrollIntoView({ line: line ?? sp.line, ch: 0 }, 200);
      } });
  });

  document.querySelectorAll('.ace_editor').forEach(el => {
    const ed = el.env && el.env.editor; if (!ed) return;
    adapters.push({ kind: 'ace', el, text: () => ed.getValue(),
      applyOffsets(from, to, ins, _expected, line) {
        const T = NL(ed.getValue());
        const sp = offToPos(T, from);
        const ep = offToPos(T, to);
        const R = window.ace.require('ace/range').Range;
        ed.session.replace(new R(sp.line, sp.ch, ep.line, ep.ch), ins);
        ed.scrollToLine((line ?? sp.line) + 1, true, true);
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

    const kids = [...el.children];
    if (kids.length && kids.every(c => /^(DIV|P|LI|PRE)$/.test(c.tagName)))
      return { kind: 'ce-blocks', el, text: () => [...el.children].map(c => c.textContent).join('\n'),
        async applyBlocks(loc, lines) {
          const b = [...el.children]; el.focus({ preventScroll: true });
          b[loc].scrollIntoView({ block: 'center' });
          for (let x = 0; x < lines.length; x++) {
            const block = b[loc + x];
            const oldLine = block.textContent;
            const newLine = lines[x];
            if (same(oldLine, newLine)) continue;
            let p = 0;
            while (p < oldLine.length && p < newLine.length && oldLine[p] === newLine[p]) p++;
            let s = 0;
            while (s < (oldLine.length - p) && s < (newLine.length - p) &&
                   oldLine[oldLine.length - 1 - s] === newLine[newLine.length - 1 - s]) s++;
            const { segs } = flat(block);
            const at = pos => {
              for (const g of segs) if (pos >= g.s && pos <= g.e) {
                if (g.n) return [g.n, pos - g.s];
              }
              return [block, block.childNodes.length];
            };
            const r = document.createRange();
            if (segs.length && segs.every(g => g.n)) {
              r.setStart(...at(p));
              r.setEnd(...at(oldLine.length - s));
            } else {
              r.selectNodeContents(block);
            }
            const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
            const delta = (segs.length && segs.every(g => g.n)) ? newLine.slice(p, newLine.length - s) : newLine;
            if (delta === '') {
              document.execCommand('delete');
            } else if (charDelayMs <= 0) {
              document.execCommand('insertText', false, delta);
            } else {
              for (const ch of Array.from(delta)) {
                document.execCommand('insertText', false, ch);
                await sleep(charDelayMs);
              }
            }
          }
        } };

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
        const r = document.createRange(); r.setStart(...at(from)); r.setEnd(...at(to));
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
        if (ins === '') document.execCommand('delete');
        else document.execCommand('insertText', false, ins);
      } };
  };

  const nativeSel = 'textarea, input:not([type]), input[type=text], input[type=search], [contenteditable]:not([contenteditable=false])';
  deepAll(document, nativeSel).forEach(el => {
    if (!visible(el)) return;
    if (el.closest('.monaco-editor, .CodeMirror, .ace_editor')) return;
    if ('value' in el) {
      adapters.push({ kind: 'textcontrol', el, text: () => el.value,
        applyOffsets(from, to, ins, expected, line) {
          const top = el.scrollTop;
          el.focus({ preventScroll: true });
          const raw = el.value;
          const normRaw = NL(raw);
          const safeFrom = Math.max(0, Math.min(from, normRaw.length));
          const safeTo = Math.max(safeFrom, Math.min(to, normRaw.length));
          const updated = expected ?? (normRaw.slice(0, safeFrom) + ins + normRaw.slice(safeTo));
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

  if (a.applyBlocks) {
    const blocks = [...a.el.children];
    const targetCount = N.length;
    const oldCount = Math.min(O.length, Math.max(0, blocks.length - loc));
    if (targetCount > oldCount && blocks.length > 0) {
      const template = blocks[Math.min(loc, blocks.length - 1)] || blocks[blocks.length - 1];
      const insertRef = blocks[loc + oldCount] || null;
      for (let extra = 0; extra < targetCount - oldCount; extra++) {
        const clone = template.cloneNode(false);
        a.el.insertBefore(clone, insertRef);
      }
    } else if (targetCount < oldCount) {
      for (let rem = oldCount - 1; rem >= targetCount; rem--) {
        const nodeToRemove = blocks[loc + rem];
        if (nodeToRemove && nodeToRemove.parentNode === a.el) {
          a.el.removeChild(nodeToRemove);
        }
      }
    }
    await a.applyBlocks(loc, N);
  } else {
    const span = computeSpan(L, loc, O.length);
    const fullFrom = toOffset(L, span.from);
    const fullTo = toOffset(L, span.to);
    const oldSpan = before.slice(fullFrom, fullTo);
    const newSpan = span.text;

    // Trim unchanged prefix/suffix so only the changed characters/numbers are typed
    let p = 0;
    while (p < oldSpan.length && p < newSpan.length && oldSpan[p] === newSpan[p]) p++;
    let s = 0;
    while (s < (oldSpan.length - p) && s < (newSpan.length - p) &&
           oldSpan[oldSpan.length - 1 - s] === newSpan[newSpan.length - 1 - s]) s++;

    const editFrom = fullFrom + p;
    const editTo = fullTo - s;
    const delta = newSpan.slice(p, newSpan.length - s);
    const chars = Array.from(delta);

    if (chars.length === 0) {
      // Pure deletion: remove characters one by one from the end so it looks natural
      const delChars = Array.from(oldSpan.slice(p, oldSpan.length - s));
      if (charDelayMs <= 0 || delChars.length <= 1) {
        const live = NL(a.text());
        a.applyOffsets(editFrom, editTo, '', live.slice(0, editFrom) + live.slice(editTo), loc);
      } else {
        let endPos = editTo;
        for (let k = delChars.length - 1; k >= 0; k--) {
          const cLen = delChars[k].length;
          const stepFrom = endPos - cLen;
          const live = NL(a.text());
          a.applyOffsets(stepFrom, endPos, '', live.slice(0, stepFrom) + live.slice(endPos), loc);
          endPos = stepFrom;
          if (k > 0) await sleep(charDelayMs);
        }
      }
    } else if (charDelayMs <= 0) {
      a.applyOffsets(editFrom, editTo, delta, before.slice(0, editFrom) + delta + before.slice(editTo), loc);
    } else {
      const lineStartOffset = (txt, lineIdx) => {
        const lines = NL(txt).split('\n');
        let off = 0;
        const clamped = Math.max(0, Math.min(lineIdx, Math.max(0, lines.length - 1)));
        for (let ln = 0; ln < clamped; ln++) off += (lines[ln] || '').length + 1;
        return { off, lineText: lines[clamped] || '' };
      };
      const oldLineText = L[loc] ?? oldSpan;
      const newLineText = N[0] ?? newSpan;
      let lp = 0;
      while (lp < oldLineText.length && lp < newLineText.length && oldLineText[lp] === newLineText[lp]) lp++;
      let lsuf = 0;
      while (lsuf < (oldLineText.length - lp) && lsuf < (newLineText.length - lp) &&
             oldLineText[oldLineText.length - 1 - lsuf] === newLineText[newLineText.length - 1 - lsuf]) lsuf++;

      let typedSoFar = '';
      for (let k = 0; k < chars.length; k++) {
        const ch = chars[k];
        const live = NL(a.text());
        const { off: lStart, lineText: curLine } = lineStartOffset(live, loc);
        const insStart = lStart + Math.min(lp, curLine.length) + typedSoFar.length;
        const insEnd = (k === 0)
          ? Math.max(insStart, lStart + Math.max(insStart - lStart, curLine.length - lsuf))
          : insStart;
        const nextExpected = live.slice(0, insStart) + ch + live.slice(insEnd);
        a.applyOffsets(insStart, insEnd, ch, nextExpected, loc);
        typedSoFar += ch;
        if (k < chars.length - 1) await sleep(charDelayMs);
      }
    }
  }

  const after = NL(a.text()).split('\n');
  const expected = L.slice(0, loc).concat(N, L.slice(loc + O.length));
  const verified = after.length === expected.length && expected.every((s, x) => same(s, after[x]));
  return { ok: verified, verified, kind: a.kind, line: loc, diff, backup: verified ? undefined : before };
}

async function repairEdit(tabId, oldText, newText, { dryRun = false, charDelayMs = null } = {}) {
  let effectiveDelayMs = charDelayMs;
  if (typeof effectiveDelayMs !== 'number' || Number.isNaN(effectiveDelayMs)) {
    try {
      const cfg = await chrome.storage.local.get({ speedMs: 60 });
      const parsed = Number(cfg.speedMs);
      effectiveDelayMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : 60;
    } catch (_) {
      effectiveDelayMs = 60;
    }
  }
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
