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

# Admission for reads beyond the first, the way the CI runner admits VMs: one more starts only while the
# container has the cores for it and the host is calm. The first worker always takes work.
NEED_CORES = 3.0            # one read: two passes at ~1.5 cores each (measured cpu/wall)
CPU_PSI_MAX = 20.0          # host CPU pressure (some avg10, %) above which nothing extra starts (CI's cpu_psi_max)
MEM_PSI_MAX = 5.0           # same for memory (CI's mem_psi_max)
MIN_FREE_GB = 4             # host memory left for an extra read's two engines (built on first use)
SETTLE_S = 10               # a read that just started does not show in the CPU numbers yet


def _read(path):
    try:
        with open(path, encoding="ascii") as f:
            return f.read()
    except OSError:
        return None


class Admission:
    """may_start(rank): may worker `rank` (1 = the second) take a job now? Inputs injected for tests
    (read(path) -> text or None). started()/finished() count the reads running in this process."""

    def __init__(self, read=_read, clock=time.monotonic):
        self._read, self._clock = read, clock
        self._last = None           # (time, container CPU usage in s) at the previous check
        self._last_start = float("-inf")
        self.running = 0
        self._lock = threading.Lock()

    def started(self):
        with self._lock:
            self.running += 1
            self._last_start = self._clock()

    def finished(self):
        with self._lock:
            self.running -= 1

    def _field(self, path, key, scale=1.0):
        for line in (self._read(path) or "").splitlines():
            parts = line.replace("=", " ").split()
            if key in parts[:-1]:
                try:
                    return float(parts[parts.index(key) + 1]) * scale
                except ValueError:
                    return None
        return None

    def _quota_cores(self):
        q = (self._read("/sys/fs/cgroup/cpu.max") or "").split()
        if len(q) == 2 and q[0].isdigit() and q[1].isdigit() and int(q[1]):
            return int(q[0]) / int(q[1])
        return float(os.cpu_count() or 1)

    def may_start(self, rank: int) -> bool:
        with self._lock:
            # Only while every lower-ranked worker is busy, so an idle host does not park three claims at once.
            if self.running < rank:
                return False
            now, used = self._clock(), self._field("/sys/fs/cgroup/cpu.stat", "usage_usec", 1e-6)
            prev, self._last = self._last, (now, used)
            if prev is None or used is None or prev[1] is None or now <= prev[0] or now - self._last_start < SETTLE_S:
                return False
            if self._quota_cores() - (used - prev[1]) / (now - prev[0]) < NEED_CORES:
                return False
            cpu_psi = self._field("/proc/pressure/cpu", "avg10")       # first line is "some"
            mem_psi = self._field("/proc/pressure/memory", "avg10")
            if (cpu_psi or 0) > CPU_PSI_MAX or (mem_psi or 0) > MEM_PSI_MAX:
                return False
            # shortcut: no meminfo (not Linux) reads as no memory, so nothing extra starts; fine for the container.
            return (self._field("/proc/meminfo", "MemAvailable:", 1 / 2**20) or 0) >= MIN_FREE_GB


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


def run_forever(base, token_file, post, stop=threading.Event(), pause_s=5.0, admit=None):
    while not stop.is_set():
        if admit is not None and not admit():
            stop.wait(pause_s)
            continue
        try:
            work_one(base, token_file, post)
        except Exception as e:  # noqa: BLE001 - queue down, draining (503), restarting: wait and ask again
            print(f"[giftcard-ocr] queue worker: {type(e).__name__}", file=sys.stderr, flush=True)
            stop.wait(pause_s)


def start(base, token_file, post, n, admission=None):
    """n workers: the first always takes work, the others only when `admission` (default Admission()) lets them."""
    admission = admission or Admission()

    def counted(*a):
        admission.started()
        try:
            return post(*a)
        finally:
            admission.finished()

    for i in range(n):
        threading.Thread(target=run_forever, args=(base, token_file, counted),
                         kwargs={"admit": None if i == 0 else (lambda i=i: admission.may_start(i))}, daemon=True).start()
