"""An explicit, bounded comparison on the public/synthetic holdout. No client configuration changes."""

from __future__ import annotations

import argparse
import hashlib
import http.client
import io
import json
import math
import statistics
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from evaluate import chinese_spelling_fold
from lora_score import holdout, score_row, summary

BOUNDARY = "tacit-asr-1214-0b760e598fd94df5"
HEADER = (
    f'--{BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\n'
    "Content-Type: audio/wav\r\n\r\n"
).encode()
FOOTER = f"\r\n--{BOUNDARY}--\r\n".encode()


def pack(file):
    # Drop any container metadata, filenames and paths. Send the original PCM frames only.
    buffer = io.BytesIO()
    with wave.open(str(file), "rb") as src, wave.open(buffer, "wb") as dest:
        n = src.getnframes()
        if (src.getframerate(), src.getnchannels(), src.getsampwidth()) != (
            16000,
            1,
            2,
        ) or not 0 < n <= 30 * 16000:
            raise ValueError("Unexpected holdout format")
        data = src.readframes(n)
        if len(data) != 2 * n:
            raise ValueError("Truncated holdout file")
        dest.setparams((1, 2, 16000, 0, "NONE", ""))
        dest.writeframes(data)
    return n, HEADER + buffer.getvalue() + FOOTER


CONNECTIONS = threading.local()


def recognize(body, key):
    if not hasattr(CONNECTIONS, "api"):
        CONNECTIONS.api = http.client.HTTPSConnection("api.deepseek.com", timeout=65)
    conn = CONNECTIONS.api
    start = time.monotonic()
    try:
        conn.request(
            "POST",
            "/v1/tools/asr",
            body,
            headers={
                "Authorization": "Bearer " + key,
                "Content-Type": "multipart/form-data; boundary=" + BOUNDARY,
            },
        )
        response = conn.getresponse()
        status = response.status
        if status != 200:
            conn.close()
            return {"status": status}
        doc = json.loads(response.read(1024 * 1024))
        if not isinstance(doc, dict):
            return {"status": "invalid response"}
        ms = doc.get("duration_ms")
        if not isinstance(doc.get("text"), str) or not isinstance(ms, (float, int)):
            return {"status": "invalid response"}
        return {"status": 200, "seconds": time.monotonic() - start, "text": doc["text"], "ms": ms}
    except (http.client.HTTPException, OSError, ValueError) as err:
        # Never echo exception details, request headers, or service payloads.
        conn.close()
        return {"status": type(err).__name__}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--key-file", type=Path, help="Omit for a local dry run with no API traffic")
    p.add_argument("--confirm-sha256", help="The exact corpus hash reported by the dry run")
    p.add_argument(
        "--resume",
        action="store_true",
        help="Explicitly run missing items only. Timeouts may be billed twice.",
    )
    args = p.parse_args()
    calls = [(path, row, *pack(path)) for path, row in holdout(args.root)]
    digest = hashlib.sha256()
    for _, _, frames, body in calls:
        digest.update(body)
    total = sum(c[2] for c in calls) / 16000
    billed = sum(math.ceil(c[2] / 16000) for c in calls)
    print(
        "files",
        len(calls),
        "seconds",
        total,
        "rounded seconds",
        billed,
        "hash",
        digest.hexdigest(),
        flush=True,
    )
    if len(calls) != 170 or billed > 1200:
        p.error("Unexpected holdout size")
    if not args.key_file:
        return
    if args.confirm_sha256 != digest.hexdigest():
        p.error("Run without a key first. Only approve the exact public/synthetic set.")
    if args.output.exists() != args.resume:
        p.error("Use a fresh output file, or --resume with existing results")
    previous = json.loads(args.output.read_text()) if args.resume else {}
    if args.resume and previous.get("sha256") != digest.hexdigest():
        p.error("Corpus mismatch")
    fold = chinese_spelling_fold()
    try:
        key = args.key_file.read_text().strip()
    except (OSError, UnicodeError):
        p.error("Could not read the temporary key file")
    if not key or not key.isascii() or any(c.isspace() for c in key):
        p.error("Invalid key format")
    started = time.monotonic()

    def identity(item):
        return item[1]["split"], item[0].stem

    recorded = {(r["split"], r["id"]): r for r in previous.get("rows", [])}
    calls_left = [c for c in calls if identity(c) not in recorded]
    if len(calls_left) + len(recorded) != len(calls):
        p.error("Unexpected items in previous results")
    if not calls_left:
        return
    print("resuming with", len(calls_left), "remaining", flush=True)
    with ThreadPoolExecutor(max_workers=4) as pool:
        # Check one file before a fresh run. Never retry, redirect, or re-send completed items.
        i = 0
        failures = 0
        while i < len(calls_left):
            batch = calls_left[i : i + (1 if not recorded else 4)]
            responses = pool.map(lambda item: recognize(item[3], key), batch)
            for (file, row, frames, _), result in zip(batch, responses):
                if result["status"] != 200:
                    print("ASR request failed", row["split"], file.stem, result["status"], flush=True)
                    failures += 1
                else:
                    scored = score_row(file, row, result["text"], fold, result["seconds"])
                    scored.update(duration_ms=result["ms"], frames=frames)
                    recorded[(row["split"], file.stem)] = scored
                i += 1
            results = [recorded[identity(c)] for c in calls if identity(c) in recorded]
            elapsed = previous.get("elapsed", 0) + time.monotonic() - started
            args.output.write_text(
                json.dumps(
                    {
                        "rows": results,
                        "scores": summary(results),
                        "sha256": digest.hexdigest(),
                        "elapsed": elapsed,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            if not results or failures >= 2:
                raise SystemExit("Stopped after errors. No automatic retry.")
            if i % 20 < 2 or i == len(calls_left):
                print("completed", len(results), "of", len(calls), flush=True)
    if failures:
        raise SystemExit("Missing results. No automatic retry.")
    print(
        "median seconds",
        round(statistics.median(r["seconds"] for r in results), 3),
        "reported ms",
        sum(r["duration_ms"] for r in results),
    )


if __name__ == "__main__":
    main()
