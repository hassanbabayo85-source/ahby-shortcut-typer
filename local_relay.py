import json
import threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

STATE_LOCK = threading.Lock()
STATE = {
    "room_id": "ahby-room-1",
    "captured_text": "",
    "captured_url": "",
    "captured_at": "",
    "reply_text": "",
    "reply_at": "",
}

HTML_PAGE = """<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AHBY Phone Relay (Local Wi-Fi)</title>
  <style>
    body { font-family: Arial, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 16px; }
    .card { max-width: 640px; margin: auto; background: #1e293b; padding: 16px; border-radius: 10px; }
    h2 { margin-top: 0; color: #38bdf8; }
    label { display: block; margin: 10px 0 4px; font-size: 14px; color: #cbd5e1; }
    input, textarea { width: 100%; box-sizing: border-box; padding: 10px; border-radius: 6px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; font-size: 14px; }
    textarea { min-height: 120px; resize: vertical; }
    .row { display: flex; gap: 10px; margin-top: 12px; }
    button { flex: 1; padding: 11px; border: none; border-radius: 6px; font-weight: bold; cursor: pointer; font-size: 14px; }
    .btn-blue { background: #2563eb; color: #fff; }
    .btn-green { background: #16a34a; color: #fff; width: 100%; margin-top: 12px; }
    .status { margin-top: 12px; padding: 10px; border-radius: 6px; background: #0f172a; border: 1px solid #334155; font-size: 13px; color: #93c5fd; word-break: break-word; }
  </style>
</head>
<body>
  <div class="card">
    <h2>AHBY Phone Relay (Local Wi-Fi)</h2>
    <label>Room ID</label>
    <input id="roomId" value="ahby-room-1" />
    <div class="row">
      <button class="btn-blue" onclick="refreshText()">Refresh Captured Text</button>
    </div>
    <label>Captured Page Text (From PC)</label>
    <textarea id="capturedText" placeholder="Captured page text will appear here..."></textarea>
    <label>Your Answer / Reply (To PC)</label>
    <textarea id="replyText" placeholder="Write your answer here and push to PC..."></textarea>
    <button class="btn-green" onclick="pushReply()">Push Reply to PC</button>
    <div id="statusBox" class="status">Ready on local Wi-Fi.</div>
  </div>
  <script>
    const statusBox = document.getElementById("statusBox");
    function setStatus(msg) { statusBox.textContent = msg; }
    async function refreshText() {
      const room = document.getElementById("roomId").value.trim() || "ahby-room-1";
      setStatus("Fetching captured text...");
      try {
        const res = await fetch(`/state?room_id=${encodeURIComponent(room)}`);
        const data = await res.json();
        document.getElementById("capturedText").value = data.captured_text || "";
        if (data.reply_text && !document.getElementById("replyText").value) {
          document.getElementById("replyText").value = data.reply_text;
        }
        setStatus(`Loaded ${(data.captured_text || "").length} chars from room "${room}".`);
      } catch (err) {
        setStatus("Error: " + err.message);
      }
    }
    async function pushReply() {
      const room = document.getElementById("roomId").value.trim() || "ahby-room-1";
      const reply = document.getElementById("replyText").value;
      setStatus("Pushing reply to PC...");
      try {
        const res = await fetch("/reply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room_id: room, reply_text: reply })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed");
        setStatus(`Reply pushed (${reply.length} chars) to room "${room}".`);
      } catch (err) {
        setStatus("Error: " + err.message);
      }
    }
    refreshText();
  </script>
</body>
</html>
"""

class RelayHandler(BaseHTTPRequestHandler):
    def _set_headers(self, code=200, content_type="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, apikey")
        self.end_headers()

    def do_OPTIONS(self):
        self._set_headers(204)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in ("/", "/phone-relay.html"):
            self._set_headers(200, "text/html; charset=utf-8")
            self.wfile.write(HTML_PAGE.encode("utf-8"))
            return
        if parsed.path in ("/state", "/reply"):
            self._set_headers(200, "application/json")
            with STATE_LOCK:
                snapshot = dict(STATE)
            self.wfile.write(json.dumps(snapshot).encode("utf-8"))
            return
        self._set_headers(404, "application/json")
        self.wfile.write(json.dumps({"error": "Not found"}).encode("utf-8"))

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("JSON body must be an object")
        except Exception:
            self._set_headers(400, "application/json")
            self.wfile.write(json.dumps({"error": "Invalid JSON body"}).encode("utf-8"))
            return

        parsed = urlparse(self.path)
        if parsed.path == "/capture":
            with STATE_LOCK:
                STATE["room_id"] = payload.get("room_id") or STATE["room_id"]
                STATE["captured_text"] = payload.get("captured_text", "")
                STATE["captured_url"] = payload.get("captured_url", "")
                STATE["captured_at"] = payload.get("captured_at", "")
                STATE["reply_text"] = ""
                STATE["reply_at"] = ""
            self._set_headers(200, "application/json")
            self.wfile.write(json.dumps({"ok": True, "chars": len(STATE["captured_text"])}).encode("utf-8"))
            return

        if parsed.path == "/reply":
            with STATE_LOCK:
                STATE["room_id"] = payload.get("room_id") or STATE["room_id"]
                STATE["reply_text"] = payload.get("reply_text", "")
                STATE["reply_at"] = payload.get("reply_at", "")
            self._set_headers(200, "application/json")
            self.wfile.write(json.dumps({"ok": True, "chars": len(STATE["reply_text"])}).encode("utf-8"))
            return

        self._set_headers(404, "application/json")
        self.wfile.write(json.dumps({"error": "Not found"}).encode("utf-8"))

    def log_message(self, format, *args):
        print("[LOCAL-RELAY]", format % args)

if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", 8787), RelayHandler)
    print("Local relay running on http://0.0.0.0:8787")
    server.serve_forever()
