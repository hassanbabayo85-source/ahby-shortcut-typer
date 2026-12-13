// Screenshot support. Loaded from background.js.
const SHOT_RELAY = "http://127.0.0.1:8787";
const SHOT_KEY = "PASTE_KEY_HERE";

const shotSleep = ms => new Promise(r => setTimeout(r, ms));

function shotMeasure() {
  let el = document.scrollingElement || document.documentElement;
  if (el.scrollHeight - el.clientHeight < 40) {
    let best = 0;
    for (const n of document.querySelectorAll("body *")) {
      const area = n.clientWidth * n.clientHeight;
      if (n.scrollHeight - n.clientHeight >= 40 && area > best &&
          area > innerWidth * innerHeight * 0.3 &&
          /(auto|scroll)/.test(getComputedStyle(n).overflowY)) {
        el = n; best = area;
      }
    }
  }
  el.setAttribute("data-shot-scroller", "");
  return { top: el.scrollTop, left: el.scrollLeft, max: el.scrollHeight - el.clientHeight };
}

function shotScroll(top, left, done) {
  const el = document.querySelector("[data-shot-scroller]");
  if (!el) return;
  el.scrollTo({ top, left, behavior: "instant" });
  if (done) el.removeAttribute("data-shot-scroller");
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

async function captureShot() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("no active tab");
  const pos = await shotRun(tab.id, shotMeasure);
  const frames = [];
  try {
    if (pos.max >= 40) {
      for (const top of [0, pos.max]) {
        await shotRun(tab.id, shotScroll, [top, pos.left, false]);
        await shotSleep(650);
        frames.push(await shotGrab(tab));
      }
    } else {
      frames.push(await shotGrab(tab));
    }
  } finally {
    await shotRun(tab.id, shotScroll, [pos.top, pos.left, true]);
  }
  const gap = 12;
  const canvas = new OffscreenCanvas(
    frames[0].width,
    frames.reduce((h, f) => h + f.height, gap * (frames.length - 1)));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#e11";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  let y = 0;
  for (const f of frames) { ctx.drawImage(f, 0, y); y += f.height + gap; }
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  return blobToDataUrl(blob);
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
      try { result = { id, image: await captureShot() }; }
      catch (e) { result = { id, error: e.message }; }
      await fetch(SHOT_RELAY + "/shot/upload", { method: "POST", headers, body: JSON.stringify(result) });
    }
  } catch { /* relay not running */ }
  finally { shotBusy = false; }
}

setInterval(() => { chrome.runtime.getPlatformInfo(); shotPoll(); }, 1000);
chrome.alarms.create("shot-wake", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => shotPoll());
