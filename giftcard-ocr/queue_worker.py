"""Optional worker loop: take gift-card OCR jobs from the job queue's OCR lane instead of (or beside) the HTTP server.

Off unless OCR_QUEUE_URL is set. A job is the caller's own request (same body, query and X-OCR-Deadline that
POST /ocr or /orient would have received), so it runs through the SAME Flask handlers as the HTTP path
(`post` below is a Flask test client) and the handler's status and body go back to the queue untouched.

Privacy: the photo and the codes read from it stay in this process's memory. Nothing here writes them to disk or
logs them; the log line has the job kind, status, size and time only.

  OCR_QUEUE_URL         base URL of the queue, e.g. http://queue:8765
  OCR_QUEUE_TOKEN_FILE  file holding the queue's OCR-lane token (read at every claim)
  OCR_QUEUE_TOKEN       the token itself, used when no file is named (the all-in-one container gets it from .env)
"""
from __future__ import annotations

import os
import sys
import threading
import time
import urllib.error
import urllib.request

CLAIM_TIMEOUT_S = 40        # the queue's long-poll holds 25 s


def _token(token_file):
    if not token_file:
        return os.environ.get("OCR_QUEUE_TOKEN", "").strip()
    try:
        with open(token_file, encoding="utf-8") as f:
            return f.readline().strip()
    except OSError:
        return ""


def _call(base, path, token, headers, body, timeout):
    if not base.startswith(("http://", "https://")):  # urllib would also open file:// and ftp://
        raise ValueError("OCR_QUEUE_URL must be http(s)")
    req = urllib.request.Request(base.rstrip("/") + path, data=body, method="POST")
    for k, v in headers.items():
        req.add_header(k, v)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    return urllib.request.urlopen(req, timeout=timeout)  # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected -- base comes from OCR_QUEUE_URL (operator config), scheme checked above


def work_one(base, token_file, post):
    """Claim one job and answer it. True when a job was handled, False when the lane had none.
    post(kind, query, content_type, body, deadline_ms) -> (status, response_bytes)."""
    token = _token(token_file)
    with _call(base, "/api/ocr/claim", token, {}, b"", CLAIM_TIMEOUT_S) as r:
        if r.status == 204:
            return False
        job, kind = r.headers["X-OCR-Job"], r.headers["X-OCR-Kind"]
        query, deadline = r.headers.get("X-OCR-Query", ""), r.headers.get("X-OCR-Deadline", "")
        ctype, body = r.headers.get("Content-Type", ""), r.read()
    t0 = time.monotonic()
    status, out = post(kind, query, ctype, body, deadline)
    print(f"[giftcard-ocr] queue job {kind} {status} {time.monotonic() - t0:.1f}s {len(body) // 1024}KB",
          file=sys.stderr, flush=True)
    del body
    try:
        _call(base, f"/api/ocr/{job}/result", token, {"X-OCR-Status": str(status), "Content-Type": "application/json"},
              out, 30).close()
    except urllib.error.HTTPError as e:       # 404 = the caller's deadline passed first: nothing to deliver
        e.close()
    return True


def run_forever(base, token_file, post, stop=threading.Event(), pause_s=5.0):
    while not stop.is_set():
        try:
            work_one(base, token_file, post)
        except Exception as e:  # noqa: BLE001 - queue down, draining (503), restarting: wait and ask again
            print(f"[giftcard-ocr] queue worker: {type(e).__name__}", file=sys.stderr, flush=True)
            stop.wait(pause_s)


def start(base, token_file, post, n):
    for _ in range(n):
        threading.Thread(target=run_forever, args=(base, token_file, post), daemon=True).start()
