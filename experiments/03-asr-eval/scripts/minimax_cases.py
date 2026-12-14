"""Prepare only the fixed public/fictional corpus for the text-only MiniMax replay."""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

from polish_inputs import corpus
from polish_run import SYSTEM, VOCAB, load_baseline, request_data
from run_model import command

AUDIO = "588ee41ea042c904aabfc7521c6574205f1fe349a566ec84be311fd6a9f574a3"
RAW = "d5a81a0544a5f9e441c69e0718d4b37832b0bd0eab42c22f27bbc85c41766a0b"


def prepare(folder):
    sources = corpus(folder / "speech")
    fingerprints = "".join(hashlib.sha256(f.read_bytes()).hexdigest() for f, _ in sources)
    if hashlib.sha256(fingerprints.encode()).hexdigest() != AUDIO:
        raise ValueError("Expected the exact 194 test recordings from the local pilot")
    fast = folder / "fast.jsonl"
    if not fast.exists():
        with fast.open("x") as out:
            for i, (wav, row) in enumerate(sources):
                text = subprocess.check_output(command("sensevoice", "zh_CN", wav)).decode().strip()
                item = {"i": i, "source": row["split"] + "/" + wav.stem, "text": text}
                out.write(json.dumps(item, ensure_ascii=False) + "\n")
    load_baseline(fast, sources)
    print("SenseVoice", len(sources), flush=True)
    path = folder / "raw.jsonl"
    if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != RAW:
        raise ValueError("Expected the unchanged ASR drafts from the local pilot")
    raw = load_baseline(path, sources)
    sessions = [row["group"] if row["split"] == "meeting" else None for _, row in sources]
    # Only allow the text prompts from the previous pilot. Do not include labels or reference texts.
    prompts = {
        arm: [request_data(arm, i, raw, [], sessions)[1]["content"][0]["text"] for i in range(len(sources))]
        for arm in ("text", "context")
    }
    data = {
        "system": SYSTEM,
        "terms": VOCAB.split(", "),
        "prompts": prompts,
        "drafts": [x["text"] for x in raw],
        "fast": [x["text"] for x in load_baseline(fast, sources)],
    }
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    (folder / "test-cases.json").write_bytes(blob)
    print("Payload SHA-256", hashlib.sha256(blob).hexdigest())


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
