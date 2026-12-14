#!/usr/bin/env python3
"""Score the Mac app's ASR library against the fixed Mandarin experiment. Print only aggregates."""
from __future__ import annotations

import argparse
import array
import ctypes as c
import json
from pathlib import Path
import re
import time
import wave

from evaluate import chinese_spelling_fold, distance, normalize

ROOT = Path(__file__).resolve().parents[1]
PROMPT = b"Preserve spelling: Atlas, CPU, CUDA, Docker, HTTP, HTTPS, JSON, MySQL, PostgreSQL, Quartz, Redis, XML"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("models", type=Path)
    parser.add_argument("--library", type=Path, default=ROOT.parents[1] / "collector/vendor/qwen/libtacit_qwen.dylib")
    args = parser.parse_args()
    fold = chinese_spelling_fold()
    lib = c.CDLL(str(args.library.resolve()))
    lib.tacit_qwen_open.argtypes = [c.c_char_p, c.c_char_p]
    lib.tacit_qwen_open.restype = c.c_void_p
    lib.tacit_qwen_decode.argtypes = [c.c_void_p, c.POINTER(c.c_float), c.c_int]
    lib.tacit_qwen_decode.restype = c.c_void_p
    lib.tacit_qwen_close.argtypes = [c.c_void_p]
    lib.tacit_qwen_close.restype = None
    free = c.CDLL(None).free
    free.argtypes, free.restype = [c.c_void_p], None
    for name in ["qwen3-asr-0.6b", "qwen3-asr-1.7b"]:
        for prompt in (b"", PROMPT):
            ctx = lib.tacit_qwen_open(bytes(args.models / name), prompt)
            if not ctx:
                raise RuntimeError(f"Cannot load {name}")
            try:
                for group in ("zh-clean", "zh-noise10", "zh-competing6", "zh-tech"):
                    source = ROOT / "data/fleurs" / group
                    paths = sorted((source / "audio").glob("*.wav"))
                    if len(paths) != (6 if group == "zh-tech" else 16):
                        raise ValueError(f"Missing samples in {source}")
                    edits = units = hits = 0
                    elapsed = 0.0
                    for path in paths:
                        ref = (source / "references" / f"{path.stem}.txt").read_text().strip()
                        with wave.open(str(path), "rb") as audio:
                            if (audio.getframerate(), audio.getsampwidth(), audio.getnchannels()) != (16000, 2, 1):
                                raise ValueError(f"Wrong PCM format in {path}")
                            pcm = array.array("h", audio.readframes(audio.getnframes()))
                        samples = (c.c_float * len(pcm))(*(x / 32768.0 for x in pcm))
                        start = time.monotonic()
                        result = lib.tacit_qwen_decode(ctx, samples, len(pcm))
                        elapsed += time.monotonic() - start
                        if not result:
                            raise RuntimeError(f"Failed sample {path.name}")
                        try:
                            text = c.string_at(result).decode("utf-8")
                        finally:
                            free(result)
                        if group == "zh-tech":
                            term = re.search("[A-Za-z]+", ref).group()
                            hits += bool(re.search(rf"(?i)(?<![a-z]){term}(?![a-z])", text))
                        target = normalize(fold(ref))
                        edits += distance(target, normalize(fold(text)))
                        units += len(target)
                    print(json.dumps(dict(model=name, hints=bool(prompt), sample=group, edits=edits, units=units,
                                          terms=hits if group == "zh-tech" else None, seconds=round(elapsed, 2))), flush=True)
            finally:
                lib.tacit_qwen_close(ctx)


if __name__ == "__main__":
    main()
