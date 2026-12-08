import json
import threading
import unittest
import urllib.error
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
        cls.server.server_close()

    def test_capture_then_state(self):
        s, _, d = call(self.base, "/capture", "POST",
                       {"room_id": "r1", "captured_text": "hello", "captured_url": "http://x"})
        self.assertEqual((s, d["chars"]), (200, 5))
        _, _, st = call(self.base, "/state?room_id=r1")
        self.assertEqual(st["captured_text"], "hello")

    def test_reply_roundtrip_and_reset_on_new_capture(self):
        call(self.base, "/reply", "POST", {"room_id": "r1", "reply_text": "answer"})
        _, _, d = call(self.base, "/reply?room_id=r1")
        self.assertEqual(d["reply_text"], "answer")
        call(self.base, "/capture", "POST", {"room_id": "r1", "captured_text": "new"})
        _, _, d = call(self.base, "/reply?room_id=r1")
        self.assertEqual(d["reply_text"], "")

    def test_options_has_cors(self):
        s, h, _ = call(self.base, "/capture", "OPTIONS")
        self.assertEqual(s, 204)
        self.assertEqual(h.get("Access-Control-Allow-Origin"), "*")

    def test_rooms_are_isolated(self):
        call(self.base, "/capture", "POST", {"room_id": "rA", "captured_text": "from A"})
        call(self.base, "/capture", "POST", {"room_id": "rB", "captured_text": "from B"})
        call(self.base, "/reply", "POST", {"room_id": "rA", "reply_text": "reply A"})
        _, _, a = call(self.base, "/state?room_id=rA")
        _, _, b = call(self.base, "/state?room_id=rB")
        self.assertEqual((a["captured_text"], a["reply_text"]), ("from A", "reply A"))
        self.assertEqual((b["captured_text"], b["reply_text"]), ("from B", ""))

    def test_unknown_room_is_empty_and_not_created(self):
        _, _, d = call(self.base, "/state?room_id=never-used")
        self.assertEqual(d["captured_text"], "")
        self.assertNotIn("never-used", local_relay.ROOMS)

    def test_oversize_body_returns_413(self):
        big = b'{"captured_text": "' + b"x" * (local_relay.MAX_BODY + 10) + b'"}'
        req = urllib.request.Request(self.base + "/capture", data=big, method="POST",
                                     headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=5)
        cm.exception.close()
        self.assertEqual(cm.exception.code, 413)

    def _status(self, path, method="GET", headers=None, body=None):
        h = {"Content-Type": "application/json"}
        h.update(headers or {})
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status
        except urllib.error.HTTPError as e:
            e.close()
            return e.code

    def test_token_enforced_when_set(self):
        old = local_relay.TOKEN
        local_relay.TOKEN = "s3cret"
        try:
            self.assertEqual(self._status("/state?room_id=r1"), 401)
            self.assertEqual(self._status("/capture", "POST", body={"captured_text": "x"}), 401)
            self.assertEqual(self._status("/state?room_id=r1", headers={"X-Relay-Token": "wrong"}), 401)
            self.assertEqual(self._status("/state?room_id=r1", headers={"X-Relay-Token": "s3cret"}), 200)
            self.assertEqual(self._status("/state?room_id=r1", headers={"Authorization": "Bearer s3cret"}), 200)
            self.assertEqual(self._status("/capture", "POST", headers={"X-Relay-Token": "s3cret"},
                                          body={"room_id": "r1", "captured_text": "x"}), 200)
            self.assertEqual(self._status("/capture", "OPTIONS"), 204)
            self.assertEqual(self._status("/"), 200)
        finally:
            local_relay.TOKEN = old

    def test_no_token_means_open(self):
        self.assertEqual(local_relay.TOKEN, "")
        self.assertEqual(self._status("/state?room_id=r1"), 200)

    def test_unknown_path_404(self):
        with self.assertRaises(urllib.error.HTTPError) as cm:
            call(self.base, "/nope")
        cm.exception.close()
        self.assertEqual(cm.exception.code, 404)

    def test_malformed_json_returns_400(self):
        req = urllib.request.Request(self.base + "/capture", data=b"{not json",
                                     method="POST",
                                     headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=5)
        cm.exception.close()
        self.assertEqual(cm.exception.code, 400)

    def test_non_object_json_returns_400(self):
        req = urllib.request.Request(self.base + "/reply", data=b"[1,2]",
                                     method="POST",
                                     headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=5)
        cm.exception.close()
        self.assertEqual(cm.exception.code, 400)


if __name__ == "__main__":
    unittest.main()
