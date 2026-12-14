"""Run one frozen test split through the same dynamic library the Mac app uses."""

from __future__ import annotations

import argparse
import ctypes as c
import hashlib
import json
import re
import subprocess
import time
import wave
from pathlib import Path

import numpy as np
from evaluate import chinese_spelling_fold, distance, normalize
from lora_samples import PROMPT, TERMS

ROOT = Path(__file__).resolve().parents[1]
MODEL = ROOT / "data/models/qwen3-asr-0.6b"
LIBRARY = ROOT.parents[1] / "collector/vendor/qwen/libtacit_qwen.dylib"
FREE = c.CDLL(None).free
FREE.argtypes, FREE.restype = [c.c_void_p], None


def pcm(file):
    with wave.open(str(file), "rb") as w:
        if (w.getframerate(), w.getsampwidth(), w.getnchannels()) != (16000, 2, 1):
            raise ValueError(file)
        samples = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
        assert len(samples) == w.getnframes() and 0 < len(samples) <= 480000
    return samples.astype(np.float32) / np.float32(32768)


def rows(root, split):
    for row in json.loads((root / (split + ".json")).read_text()):
        path = root / row["file"]
        if hashlib.sha256(path.read_bytes()).hexdigest() != row["sha256"]:
            raise ValueError(f"Changed file: {path}")
        yield path, row


def holdout(root):
    train = list(rows(root, "train"))
    if (root / "human.json").exists():
        train.extend(rows(root, "human"))
    train_audio = {r["sha256"] for _, r in train}
    train_text = {normalize(r["ref"]) for _, r in train}
    tests = [*rows(root, "test"), *rows(root, "meeting")]
    assert not any(r["sha256"] in train_audio or normalize(r["ref"]) in train_text for _, r in tests)
    assert len(tests) == 116 and len(train) in (152, 248)
    assert {r["group"] for _, r in train if r["split"] == "human"}.isdisjoint(
        {r["group"] for _, r in tests if r["split"] == "meeting"}
    )
    yield from tests
    for split in ["zh-tech", "zh-clean", "zh-competing6", "zh-noise10"]:
        group = ROOT / "data/fleurs" / split
        audio = sorted((group / "audio").glob("*.wav"))
        assert len(audio) == (6 if split == "zh-tech" else 16)
        for wav in audio:
            ref = (group / "references" / (wav.stem + ".txt")).read_text().strip()
            assert normalize(ref) not in train_text
            yield (
                wav,
                {
                    "split": split,
                    "group": "control",
                    "ref": ref,
                    "target": re.search("[a-zA-Z]+", ref).group() if split == "zh-tech" else "",
                },
            )


def contains(text, term):
    if not term:
        return False
    return bool(re.search(r"(?<![a-zA-Z0-9])" + re.escape(term) + r"(?![a-zA-Z0-9])", text, re.IGNORECASE))


def score_row(file, row, text, fold, seconds):
    hyp, ref = fold(text), fold(row["ref"])
    target = row["target"]
    return {
        "split": row["split"],
        "group": row["group"],
        "id": file.stem,
        "target": target,
        "hit": contains(hyp, target),
        "extra": any(contains(hyp, t) and not contains(ref, t) for t in TERMS),
        "units": len(normalize(ref)),
        "edits": distance(normalize(ref), normalize(hyp)),
        "seconds": round(seconds, 3),
    }


def summary(items):
    results = {}
    for split in dict.fromkeys(r["split"] for r in items):
        group = [r for r in items if r["split"] == split]
        results[split] = {
            "n": len(group),
            "hits": sum(r["hit"] for r in group),
            "edits": sum(r["edits"] for r in group),
            "units": sum(r["units"] for r in group),
            "intrusions": sum(r["extra"] for r in group),
        }
    return results


def run_fast(root, output):
    from run_model import command

    fold = chinese_spelling_fold()
    records = []
    for file, row in holdout(root):
        tick = time.monotonic()
        result = subprocess.run(command("sensevoice", "zh_CN", file), capture_output=True, check=True)
        records.append(score_row(file, row, result.stdout.decode().strip(), fold, time.monotonic() - tick))
    output.write_text(json.dumps({"scores": summary(records), "rows": records}, ensure_ascii=False, indent=2))


def run(root, model, library, hinted, output):
    lib = c.CDLL(str(library.resolve()))
    ptr = c.c_void_p
    lib.tacit_qwen_open.argtypes, lib.tacit_qwen_open.restype = [c.c_char_p, c.c_char_p], ptr
    lib.tacit_qwen_close.argtypes, lib.tacit_qwen_close.restype = [ptr], None
    lib.tacit_qwen_decode.argtypes, lib.tacit_qwen_decode.restype = [ptr, ptr, c.c_int], ptr
    fold = chinese_spelling_fold()
    tests = list(holdout(root))
    ctx = lib.tacit_qwen_open(bytes(model), PROMPT.encode() if hinted else b"")
    if not ctx:
        raise RuntimeError(f"Cannot load {model}")
    records = []
    try:
        for i, (file, row) in enumerate(tests):
            x = pcm(file)
            tick = time.monotonic()
            result = lib.tacit_qwen_decode(ctx, x.ctypes.data, len(x))
            if not result:
                raise RuntimeError(f"Decode failed: {file}")
            # Mac rejects malformed UTF-8. Count the full turn as missing and flag it.
            invalid = False
            try:
                text = c.string_at(result).decode("utf-8")
            except UnicodeDecodeError:
                text, invalid = "", True
            finally:
                FREE(result)
            records.append(score_row(file, row, text, fold, time.monotonic() - tick))
            if invalid:
                print("Invalid UTF-8", i + 1, row["split"], flush=True)
                records[-1]["failure"] = "invalid-utf8"
            if (i + 1) % 20 == 0 or i + 1 == len(tests):
                print(i + 1, "/", len(tests), summary(records), flush=True)
    finally:
        lib.tacit_qwen_close(ctx)
    output.write_text(
        json.dumps(
            {"hints": hinted, "scores": summary(records), "rows": records}, ensure_ascii=False, indent=2
        )
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--model", type=Path, default=MODEL)
    p.add_argument("--library", type=Path, default=LIBRARY)
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--hints", action="store_true")
    mode.add_argument(
        "--fast", action="store_true", help="Use the original experiment's SenseVoice int8 runner"
    )
    a = p.parse_args()
    if a.fast:
        run_fast(a.root, a.output)
    else:
        run(a.root, a.model, a.library, a.hints, a.output)
