// Screenshot support. Loaded from background.js.
// No chrome.debugger (no "being debugged" banner). Scrolls smoothly through
// the whole page, then groups every 2 captured screens into ONE image, so a
// page 2 screens tall = 1 image, 4 screens tall = 2 images, 10 screens = 5.
const SHOT_RELAY = "http://127.0.0.1:8787";
const SHOT_KEY = "66bd6087";
const MAX_SEGMENTS = 12; // safety cap so an endless-scroll page can't run forever

const shotSleep = ms => new Promise(r => setTimeout(r, ms));

function shotMeasure() {
  const root = document.scrollingElement || document.documentElement;
  const moves = n => {
    if (n.scrollHeight - n.clientHeight < 40) return false;
    const old = n.scrollTop;
    n.scrollTo({ top: old > 0 ? 0 : 40, behavior: "instant" });
    const ok = n.scrollTop !== old;
    n.scrollTo({ top: old, behavior: "instant" });
    return ok;
  };
  let el = root;
  if (!moves(root)) {
    let best = innerWidth * innerHeight * 0.3;
    for (const n of document.querySelectorAll("body *")) {
      const area = n.clientWidth * n.clientHeight;
      if (area > best && /(auto|scroll)/.test(getComputedStyle(n).overflowY) && moves(n)) {
        el = n; best = area;
      }
    }
  }
  el.setAttribute("data-shot-scroller", "");
  return { top: el.scrollTop, left: el.scrollLeft, max: el.scrollHeight - el.clientHeight,
           height: el.clientHeight, view: innerHeight };
}

function shotScrollTo(top, left, done) {
  return new Promise(resolve => {
    const el = document.querySelector("[data-shot-scroller]");
    if (!el) { resolve(0); return; }
    const start = performance.now();
    let last = -1, stable = 0;
    el.scrollTo({ top, left, behavior: "smooth" });
    const check = () => {
      const now = el.scrollTop;
      const timedOut = performance.now() - start > 2500;
      if (now === last || timedOut) {
        stable++;
        if (stable >= 3 || timedOut) {
          if (done) el.removeAttribute("data-shot-scroller");
          resolve(now);
          return;
        }
      } else {
        stable = 0;
        last = now;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}

function shotRelease() {
  const el = document.querySelector("[data-shot-scroller]");
  if (el) el.removeAttribute("data-shot-scroller");
}

async function shotRun(tabId, func, args = []) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r.result;
}

async function shotGrab(tab) {
  const [now] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (now.id !== tab.id) throw new Error("tab changed during capture");
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 85 });
  return createImageBitmap(await (await fetch(url)).blob());
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return "data:" + (blob.type || "image/jpeg") + ";base64," + btoa(bin);
}

function shotStitchPair(a, posA, b, posB, view) {
  const w = a.width, fh = a.height;
  const scale = fh / view;
  const delta = b ? Math.max(0, Math.min(fh, Math.round((posB - posA) * scale))) : 0;
  const canvas = new OffscreenCanvas(w, fh + delta);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(a, 0, 0);
  if (b && delta > 0) ctx.drawImage(b, 0, fh - delta, w, delta, 0, fh, w, delta);
  return canvas;
}

async function captureShot() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("no active tab");
  const pos = await shotRun(tab.id, shotMeasure);
  const frames = [];
  const positions = [];
  try {
    let y = 0;
    for (let i = 0; i < MAX_SEGMENTS; i++) {
      const actual = await shotRun(tab.id, shotScrollTo, [y, pos.left, false]);
      await shotSleep(150);
      frames.push(await shotGrab(tab));
      positions.push(actual);
      if (actual >= pos.max - 1) break;
      y = Math.min(pos.max, actual + pos.height);
    }
  } finally {
    await shotRun(tab.id, shotRelease);
  }

  const images = [];
  for (let i = 0; i < frames.length; i += 2) {
    images.push(shotStitchPair(frames[i], positions[i], frames[i + 1], positions[i + 1], pos.view));
  }

  const dataUrls = [];
  for (const canvas of images) {
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    dataUrls.push(await blobToDataUrl(blob));
  }
  return dataUrls;
}

let shotBusy = false;
async function shotPoll() {
  if (shotBusy) return;
  shotBusy = true;
  const headers = { "X-Shot-Key": SHOT_KEY };
  try {
    const r = await fetch(SHOT_RELAY + "/shot/pending", { headers, cache: "no-store" });
    const { id } = await r.json();
    if (id) {
      let result;
      try { result = { id, images: await captureShot() }; }
      catch (e) { result = { id, error: e.message }; }
      await fetch(SHOT_RELAY + "/shot/upload", { method: "POST", headers, body: JSON.stringify(result) });
    }
  } catch { /* relay not running */ }
  finally { shotBusy = false; }
}

setInterval(() => { chrome.runtime.getPlatformInfo(); shotPoll(); }, 1000);
chrome.alarms.create("shot-wake", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => shotPoll());
