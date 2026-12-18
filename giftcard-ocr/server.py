"""HTTP front end for the gift-card OCR service.

Deliberately tiny and standalone: no database, no knowledge of resell-tracker's
schema, no callbacks into the app. Image bytes in, PIN candidates out. That
keeps the service boundary at "OCR", so whatever user flow eventually consumes
it can decide matching/confirmation policy on the app side where the data is.

Endpoints
  POST /orient   which way to turn the photo to read it (same image formats)
  GET  /health   liveness + which model set and variants are configured
  POST /ocr      one image -> per-variant candidates + merged agreement

`POST /ocr` accepts, in order of preference:
  * multipart/form-data with a `file` (or `image`) part
  * application/json  {"image_base64": "..."}
  * a raw image body (any other content type)

With OCR_QUEUE_URL set it also works jobs from the job queue (queue_worker.py); the HTTP side is unchanged.

Optional per-request overrides: `variants` (comma-separated), `include_windows`.
"""

from __future__ import annotations

import base64
import binascii
import hmac
import os
import sys
import time
import traceback

from flask import Flask, jsonify, request

import engine as engine_mod
import variants as variants_mod

MAX_BYTES = int(os.environ.get("OCR_MAX_BYTES", str(32 * 1024 * 1024)))

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_BYTES

ENGINE = engine_mod.EnginePool(
    size=engine_mod.POOL_SIZE,
    cpu_threads=engine_mod.THREADS,
    model_set=os.environ.get("OCR_MODEL_SET", "medium"),
    long_edge=int(os.environ.get("OCR_LONG_EDGE", str(variants_mod.DEFAULT_LONG_EDGE))),
)

CONFIGURED_VARIANTS = [
    v.strip() for v in
    os.environ.get("OCR_VARIANTS", ",".join(engine_mod.DEFAULT_VARIANTS)).split(",")
    if v.strip()
]

SECRET = os.environ.get("GIFTCARD_OCR_SECRET", "")


def _throttled_s() -> float | None:
    # Time the container's CPU cap held this process back (cgroup v2); None where the file is missing.
    try:
        with open("/sys/fs/cgroup/cpu.stat") as f:
            for line in f:
                key, _, value = line.partition(" ")
                if key == "throttled_usec":
                    return int(value) / 1e6
    except (OSError, ValueError):
        pass
    return None


@app.before_request
def _start_timer():
    request.environ["ocr.t0"] = time.monotonic()
    request.environ["ocr.cpu0"] = time.process_time()
    request.environ["ocr.thr0"] = _throttled_s()


@app.after_request
def _log_request(resp):
    # One line per read so a slow or hung photo shows in `docker logs`.
    # Sizes and timings only: never the text read from the photo.
    if request.path in ("/ocr", "/orient"):
        took = time.monotonic() - request.environ.get("ocr.t0", time.monotonic())
        size = request.content_length or 0
        variants = request.args.get("variants") or request.form.get("variants") or "default"
        # cpu = this process's CPU over the read (all threads). Near pool x wall = it got its cores, so the
        # read itself is slow; well under = starved, by the container cap (throttled) or busier neighbours.
        cpu = time.process_time() - request.environ.get("ocr.cpu0", time.process_time())
        thr0, thr1 = request.environ.get("ocr.thr0"), _throttled_s()
        throttled = f" throttled={thr1 - thr0:.1f}s" if thr0 is not None and thr1 is not None else ""
        print(f"[giftcard-ocr] {request.path} {resp.status_code} {took:.1f}s "
              f"{size // 1024}KB variants={variants} cpu={cpu:.1f}s{throttled}", file=sys.stderr, flush=True)
    return resp


def _authorised() -> bool:
    """Optional shared secret. Unset = open on the LAN, matching the main app's
    own "LAN-only default, opt into hardening" convention for SESSION_SECRET
    and friends."""
    if not SECRET:
        return True
    return hmac.compare_digest(request.headers.get("X-OCR-Secret", ""), SECRET)


def _truthy(v) -> bool:
    return str(v).lower() in ("1", "true", "yes", "on")


def _image_bytes():
    """Returns (data, error_message)."""
    f = request.files.get("file") or request.files.get("image")
    if f is not None:
        return f.read(), None
    if request.is_json:
        body = request.get_json(silent=True) or {}
        b64 = body.get("image_base64") or body.get("imageBase64")
        if not b64:
            return None, "json body needs image_base64"
        if "," in b64[:64] and b64.lstrip().startswith("data:"):
            b64 = b64.split(",", 1)[1]  # tolerate a data: URL
        try:
            return base64.b64decode(b64, validate=False), None
        except (binascii.Error, ValueError):
            return None, "image_base64 is not valid base64"
    data = request.get_data(cache=False)
    if data:
        return data, None
    return None, "no image in request"


@app.get("/health")
def health():
    return jsonify({
        "ok": True,
        "service": "giftcard-ocr",
        "model_set": ENGINE.model_set,
        "long_edge": ENGINE.long_edge,
        "variants": CONFIGURED_VARIANTS,
        "model_loaded": ENGINE.loaded,
        "pool_size": ENGINE.size,
        "cpu_threads": ENGINE.cpu_threads,
        "heif_support": variants_mod.HEIF_OK,
        "max_bytes": MAX_BYTES,
    })


def _deadline():
    """X-OCR-Deadline: epoch ms when the app stops waiting (None if absent or bad)."""
    try:
        return int(request.headers["X-OCR-Deadline"]) / 1000
    except (KeyError, ValueError):
        return None


@app.post("/ocr")
def ocr():
    if not _authorised():
        return jsonify({"ok": False, "error": "unauthorised"}), 401

    data, err = _image_bytes()
    if err:
        return jsonify({"ok": False, "error": err}), 400

    names = request.args.get("variants") or request.form.get("variants")
    if not names and request.is_json:
        names = (request.get_json(silent=True) or {}).get("variants")
    if isinstance(names, str):
        names = [v.strip() for v in names.split(",") if v.strip()]
    names = names or CONFIGURED_VARIANTS

    unknown = [n for n in names for op in n.split("+") if op not in variants_mod.OPS]
    if unknown:
        return jsonify({"ok": False, "error": f"unknown variant op in: {unknown[0]}"}), 400

    try:
        result = ENGINE.read(
            data,
            variant_names=names,
            include_windows=_truthy(request.args.get("include_windows")),
            deadline=_deadline(),
        )
    except TimeoutError as exc:
        return jsonify({"ok": False, "error": f"TimeoutError: {exc}"}), 504
    except Exception as exc:  # noqa: BLE001 - surface the failure to the caller
        traceback.print_exc()
        return jsonify({"ok": False, "error": f"{type(exc).__name__}: {exc}"}), 500

    return jsonify(result)


@app.post("/orient")
def orient():
    if not _authorised():
        return jsonify({"ok": False, "error": "unauthorised"}), 401
    data, err = _image_bytes()
    if err:
        return jsonify({"ok": False, "error": err}), 400
    try:
        return jsonify(ENGINE.orientation(data, deadline=_deadline()))
    except TimeoutError as exc:
        return jsonify({"ok": False, "error": f"TimeoutError: {exc}"}), 504
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        return jsonify({"ok": False, "error": f"{type(exc).__name__}: {exc}"}), 500


def _local_post(kind, query, content_type, body, deadline_ms):
    """Run a queued job through this app's own /ocr or /orient handler (so there is one copy of the logic)."""
    headers = {"X-OCR-Deadline": deadline_ms}
    if SECRET:
        headers["X-OCR-Secret"] = SECRET
    r = app.test_client().post("/" + kind, query_string=query, data=body, content_type=content_type or None,
                               headers=headers)
    return r.status_code, r.get_data()


if __name__ == "__main__":
    from waitress import serve

    port = int(os.environ.get("PORT", "8080"))
    if _truthy(os.environ.get("OCR_PRELOAD", "true")):
        ENGINE.load(len(CONFIGURED_VARIANTS))  # one read's engines at boot; the rest when reads overlap
    if os.environ.get("OCR_QUEUE_URL"):  # optional: also take jobs from the job queue's OCR lane (queue_worker.py)
        import queue_worker
        queue_worker.start(os.environ["OCR_QUEUE_URL"], os.environ.get("OCR_QUEUE_TOKEN_FILE", ""), _local_post,
                           max(1, ENGINE.size // len(CONFIGURED_VARIANTS)))
    print(f"[giftcard-ocr] listening on 0.0.0.0:{port} "
          f"model_set={ENGINE.model_set} variants={CONFIGURED_VARIANTS} "
          f"pool={ENGINE.size} threads={ENGINE.cpu_threads}", flush=True)
    # One request thread per pool instance, plus one so /orient is never stuck
    # behind reads. Each predictor is still used by one thread at a time (the
    # pool hands out engines, each behind its own lock); extra requests just
    # wait for a free engine.
    serve(app, host="0.0.0.0", port=port, threads=ENGINE.size + 1)
