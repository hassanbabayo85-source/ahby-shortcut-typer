import json
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

import local_relay


def call(base, path, method="GET", body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as r:
        raw = r.read()
        return r.status, dict(r.headers), (json.loads(raw) if raw else None)


class RelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), local_relay.RelayHandler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def test_capture_then_state(self):
        s, _, d = call(self.base, "/capture", "POST",
                       {"room_id": "r1", "captured_text": "hello", "captured_url": "http://x"})
        self.assertEqual((s, d["chars"]), (200, 5))
        _, _, st = call(self.base, "/state")
        self.assertEqual(st["captured_text"], "hello")

    def test_reply_roundtrip_and_reset_on_new_capture(self):
        call(self.base, "/reply", "POST", {"room_id": "r1", "reply_text": "answer"})
        _, _, d = call(self.base, "/reply")
        self.assertEqual(d["reply_text"], "answer")
        call(self.base, "/capture", "POST", {"room_id": "r1", "captured_text": "new"})
        _, _, d = call(self.base, "/reply")
        self.assertEqual(d["reply_text"], "")

    def test_options_has_cors(self):
        s, h, _ = call(self.base, "/capture", "OPTIONS")
        self.assertEqual(s, 204)
        self.assertEqual(h.get("Access-Control-Allow-Origin"), "*")

    def test_unknown_path_404(self):
        with self.assertRaises(urllib.error.HTTPError) as cm:
            call(self.base, "/nope")
        self.assertEqual(cm.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
