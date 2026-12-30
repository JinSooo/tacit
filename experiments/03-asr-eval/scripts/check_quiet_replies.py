"""Offline smoke check for the native watch-audio worker, using prepare.sh's synthetic 好。"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import random
import struct
import subprocess
import wave


RATE = 16_000


def cases(reply):
    with wave.open(str(reply), "rb") as wav:
        if (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) != (RATE, 2, 1):
            raise ValueError("expected a mono PCM16 16 kHz reply")
        if not 0 < wav.getnframes() <= 2 * RATE:
            raise ValueError("expected the short test-reply.wav fixture")
        samples = struct.unpack(f"<{wav.getnframes()}h", wav.readframes(wav.getnframes()))
    peak = max(map(abs, samples))
    if not peak:
        raise ValueError("test-reply.wav is silent")
    for db in (-42, -50, -58, -66):
        gain = 32768 * 10 ** (db / 20) / peak
        quiet = [round(x * gain) for x in samples]
        reply = struct.pack(f"<{len(samples)}h", *quiet)
        for before, after in [(0, 0), (0, RATE), (2 * RATE + 123, RATE + 811)]:
            yield f"reply{db}/{before}/{after}", b"\0\0" * before + reply + b"\0\0" * after, "好", None
        # Centre the audible syllable, not the file, on the 20s decode boundary.
        active = [i for i, value in enumerate(quiet) if value]
        for offset in (0, 640):
            before = 20 * RATE - (active[0] + active[-1]) // 2 + offset
            pcm = bytes(2 * before) + reply + bytes(4 * RATE)
            bounds = (before + active[0], before + active[-1] + 1)
            yield f"boundary{db}/{offset}", pcm, "好", bounds
            # Stop just after the last audible sample, well before a
            # full second of post-cut context, on a partial audio frame.
            yield f"stop{db}/{offset}", pcm[:2 * (bounds[1] + 53)], "好", bounds
    yield "silence", bytes(2 * RATE), "", None
    # Stuck PCM values can reach the recognizer below the 250 ms VAD
    # minimum. Neither DC nor a two-sample loop contains a spoken word.
    for level in (1, 12000):
        short = RATE // 4 - 1
        yield f"stuck/{level}", struct.pack("<h", level) * short, "", None
        pair = struct.pack("<hh", level, -level)
        yield f"loop/{level}", pair * (short // 2) + pair[:2], "", None
        block = struct.pack("<h", level) * (RATE // 2 + 1)
        yield f"plateau/{level}", bytes(22402) + block + bytes(11566), "", None
    # Keep the same whole playback range when a soft word is surrounded
    # by a stalled input. Both retries must hear the actual word.
    answer = struct.pack(f"<{len(samples)}h", *(round(x * 0.001) for x in samples))
    for mode, pair in [("fixed", (1, 1)), ("alternating", (1, -1))]:
        border = (struct.pack("<hh", *pair) * 2000)[:7998]
        pcm = border + answer + border
        yield f"answer/{mode}", pcm, "好", (0, len(pcm) // 2)
    generator = random.Random(780501)
    for count in [RATE // 2, 3 * RATE]:
        hiss = struct.pack(f"<{count}h", *(generator.randrange(-40, 41) for _ in range(count)))
        yield f"hiss/{count}", hiss, "", None
    for hz in (50, 60, 400):
        rng = random.Random(71)
        tone = (round(84 * math.sin(2 * math.pi * hz * i / RATE)) + rng.randrange(-3, 4)
                for i in range(4 * RATE))
        yield f"steady/{hz}", struct.pack(f"<{4 * RATE}h", *tone), "", None


def recognize(worker, models, pcm, manual):
    count = len(pcm) // 2
    header = json.dumps(dict(v=1, frames=count, manual=manual, owner=None)).encode()
    packet = struct.pack(">I", len(header)) + header + pcm
    process = subprocess.run([worker, "watch-audio", "--models", models], input=packet,
                             capture_output=True, timeout=60)
    if process.returncode or process.stderr or not 0 < len(process.stdout) <= 2 ** 21:
        raise RuntimeError(f"unexpected worker response, exit {process.returncode}")
    result = json.loads(process.stdout)
    if result["v"] != 1 or result["matched_frames"] != 0:
        raise RuntimeError("a test without an owner must never establish a speaker match")
    lines = result["lines"]
    expected = ("ready" if lines else "empty") if manual else "needs_consent"
    if result["state"] != expected or (not manual and lines):
        raise RuntimeError("unexpected admission or result state")
    end = 0
    for line in lines:
        if not end <= line["start"] < line["end"] <= count or not line["text"].strip():
            raise RuntimeError("invalid transcript interval")
        end = line["end"]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("worker", type=Path)
    parser.add_argument("models", type=Path)
    parser.add_argument("test_reply", type=Path)
    args = parser.parse_args()
    digest = hashlib.sha256()
    total = 0
    missed, unexpected = [], []
    for name, pcm, expected, bounds in cases(args.test_reply):
        digest.update(pcm)
        for manual in [False, True]:
            result = recognize(args.worker.resolve(), args.models.resolve(), pcm, manual)
            digest.update(json.dumps(result, sort_keys=True, separators=(",", ":")).encode())
            if manual:
                text = "".join(line["text"] for line in result["lines"])
                if not expected and result["lines"]:
                    unexpected.append(name)
                elif "".join(c for c in text if c.isalnum()) != expected:
                    (missed if expected else unexpected).append(name)
                elif bounds is not None:
                    lines = result["lines"]
                    if len(lines) != 1 or lines[0]["start"] > bounds[0] or lines[0]["end"] < bounds[1]:
                        raise RuntimeError(f"{name} does not contain the whole reply in one playback interval")
            total += 1
    print(json.dumps(dict(requests=total, digest=digest.hexdigest(), missed=missed, unexpected=unexpected)))
    return int(bool(missed or unexpected))


if __name__ == "__main__":
    raise SystemExit(main())
