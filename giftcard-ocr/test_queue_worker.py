"""Queue worker loop with a fake queue and a fake engine path. Synthetic data only; no paddle needed.
Run on claude-sandbox:  python3 -m unittest test_queue_worker -v"""
import http.server
import json
import os
import socketserver
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import queue_worker  # noqa: E402

PHOTO = b"SYNTHETIC-PHOTO-BYTES"
ANSWER = b'{"ok": true, "candidates": [{"pin": "TESTCODE0000FAKE"}]}'


class FakeQueue(http.server.BaseHTTPRequestHandler):
    jobs, results, auth = [], [], []

    def log_message(self, *a):
        pass

    def do_POST(self):
        FakeQueue.auth.append(self.headers.get("Authorization"))
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        if self.path == "/api/ocr/claim":
            if not FakeQueue.jobs:
                self.send_response(204)
                self.send_header("Content-Length", "0")
                return self.end_headers()
            kind, query = FakeQueue.jobs.pop(0)
            self.send_response(200)
            for k, v in (("X-OCR-Job", "j1"), ("X-OCR-Kind", kind), ("X-OCR-Query", query),
                         ("X-OCR-Deadline", "1999999999999"), ("Content-Type", "multipart/form-data; boundary=zz"),
                         ("Content-Length", str(len(PHOTO)))):
                self.send_header(k, v)
            self.end_headers()
            return self.wfile.write(PHOTO)
        FakeQueue.results.append((self.path, self.headers.get("X-OCR-Status"), body))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")


class Srv(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


class WorkerTests(unittest.TestCase):
    def setUp(self):
        FakeQueue.jobs, FakeQueue.results, FakeQueue.auth = [], [], []
        self.srv = Srv(("127.0.0.1", 0), FakeQueue)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:%d" % self.srv.server_address[1]
        self.tok = tempfile.NamedTemporaryFile("w", suffix=".tok", delete=False)
        self.tok.write("test-token-not-real\n")
        self.tok.close()

    def tearDown(self):
        self.srv.shutdown()
        os.unlink(self.tok.name)

    def test_claim_run_post_result(self):
        seen = []

        def fake_post(kind, query, ctype, body, deadline):   # stands in for the Flask handler + fake engine
            seen.append((kind, query, ctype, body, deadline))
            return 200, ANSWER

        FakeQueue.jobs.append(("ocr", "variants=a"))
        self.assertTrue(queue_worker.work_one(self.base, self.tok.name, fake_post))
        self.assertEqual(seen, [("ocr", "variants=a", "multipart/form-data; boundary=zz", PHOTO, "1999999999999")])
        self.assertEqual(FakeQueue.results, [("/api/ocr/j1/result", "200", ANSWER)])
        self.assertEqual(set(FakeQueue.auth), {"Bearer test-token-not-real"})

    def test_no_work(self):
        os.environ.pop("OCR_QUEUE_TOKEN", None)
        self.assertFalse(queue_worker.work_one(self.base, "", lambda *a: (200, b"")))
        self.assertEqual(FakeQueue.auth, [None])

    def test_token_from_env_when_no_file(self):
        os.environ["OCR_QUEUE_TOKEN"] = "test-env-token-not-real"
        try:
            self.assertFalse(queue_worker.work_one(self.base, "", lambda *a: (200, b"")))
        finally:
            os.environ.pop("OCR_QUEUE_TOKEN", None)
        self.assertEqual(FakeQueue.auth, ["Bearer test-env-token-not-real"])

    def test_handler_error_status_is_relayed(self):
        FakeQueue.jobs.append(("orient", ""))
        queue_worker.work_one(self.base, "", lambda *a: (504, b'{"ok": false}'))
        self.assertEqual(FakeQueue.results[0][1], "504")

    def test_loop_survives_a_dead_queue_and_stops(self):
        stop = threading.Event()
        t = threading.Thread(target=queue_worker.run_forever,
                             args=("http://127.0.0.1:9", "", lambda *a: (200, b""), stop, 0.05))
        t.start()
        stop.wait(0.3)
        stop.set()
        t.join(3)
        self.assertFalse(t.is_alive())


class SchemeTests(unittest.TestCase):
    def test_a_non_http_queue_url_is_refused(self):
        with self.assertRaises(ValueError):
            queue_worker._call("file:///etc", "/passwd", "", {}, b"", 1)


class FakeEngine:
    size = 1
    seen = []

    def read(self, data, variant_names=None, include_windows=False, deadline=None):
        FakeEngine.seen.append((data, variant_names, deadline))
        return {"ok": True, "candidates": [{"pin": "TESTCODE0000FAKE"}]}

    def orientation(self, data, deadline=None):
        return {"ok": True, "rotation": 90, "score": 0.9}


class ThroughTheRealHandlers(unittest.TestCase):
    """server._local_post runs a job through the same Flask /ocr and /orient handlers (fake engine, no paddle)."""

    @classmethod
    def setUpClass(cls):
        try:
            import server
        except ImportError as e:
            raise unittest.SkipTest("server deps missing: %s" % e)
        cls.server = server
        server.ENGINE = FakeEngine()

    def test_ocr_and_orient_and_bad_image(self):
        body = (b"--zz\r\nContent-Disposition: form-data; name=\"file\"; filename=\"c.jpg\"\r\n"
                b"Content-Type: image/jpeg\r\n\r\n" + PHOTO + b"\r\n--zz--\r\n")
        ct = "multipart/form-data; boundary=zz"
        st, out = self.server._local_post("ocr", "variants=normal", ct, body, "1999999999999")
        self.assertEqual((st, json.loads(out)["candidates"][0]["pin"]), (200, "TESTCODE0000FAKE"))
        self.assertEqual(FakeEngine.seen[-1], (PHOTO, ["normal"], 1999999999.999))
        st, out = self.server._local_post("orient", "", ct, body, "1999999999999")
        self.assertEqual((st, json.loads(out)["rotation"]), (200, 90))
        st, out = self.server._local_post("ocr", "", "multipart/form-data; boundary=zz", b"", "")
        self.assertEqual(st, 400)


if __name__ == "__main__":
    unittest.main()
