"""Run one offline recognizer on one group of WAVs and score against its references on macOS."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import tempfile
import time
import wave

from evaluate import evaluate


ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "out/bin"
MODELS = ROOT / "data/models"
SENSEVOICE = MODELS / "sense-voice"
if not SENSEVOICE.is_dir():
    SENSEVOICE = ROOT.parent / "02-audio/vendor/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
ENGINE = {
    "sensevoice": "SenseVoice int8 (sherpa-onnx)",
    "qwen": "Qwen3-ASR-0.6B (BF16, qwen-asr.c)",
    "whisper": "Whisper large-v3-turbo (Q5_0, whisper.cpp)",
    "apple": "SpeechAnalyzer / SpeechTranscriber",
}


def command(candidate, locale, wav):
    if candidate == "sensevoice":
        return [BIN / "sensevoice-int8", SENSEVOICE / "model.int8.onnx", SENSEVOICE / "tokens.txt", wav]
    if candidate == "qwen":
        return [BIN / "qwen-asr", "-d", MODELS / "qwen3-asr-0.6b", "-t", "4", "--silent", "-i", wav]
    if candidate == "whisper":
        return [BIN / "whisper-cli", "-m", MODELS / "whisper/ggml-large-v3-turbo-q5_0.bin",
                "-t", "4", "-l", "auto", "-nt", "-np", "-f", wav]
    return [BIN / "apple", locale, wav]


def run(candidate, group, locale, unit, output):
    wavs = sorted((group / "audio").glob("*.wav"))
    if not wavs or {w.stem for w in wavs} != {p.stem for p in (group / "references").glob("*.txt")}:
        raise ValueError("expected a matching reference for every WAV")
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists():
        raise FileExistsError(f"choose a new output directory: {output}")
    with tempfile.TemporaryDirectory(dir=output.parent) as staging:
        stage = Path(staging)
        hypotheses = stage / "hypotheses"
        hypotheses.mkdir()
        timing = {}
        for wav in wavs:
            with wave.open(str(wav)) as reader:
                duration = reader.getnframes() / reader.getframerate()
            stats = stage / "time.txt"
            args = ["/usr/bin/time", "-lp", "-o", stats, *command(candidate, locale, wav)]
            start = time.perf_counter()
            proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
            elapsed = time.perf_counter() - start
            if proc.returncode:
                raise RuntimeError(f"{candidate} failed for {wav.stem} (exit {proc.returncode})")
            match = re.search(r"(\d+)\s+maximum resident set size", stats.read_text())
            if not match:
                raise ValueError("macOS time did not report peak RSS")
            text = proc.stdout.decode("utf-8").strip()
            (hypotheses / f"{wav.stem}.txt").write_text(text + "\n", encoding="utf-8")
            timing[wav.stem] = {"audio_seconds": duration, "processing_seconds": elapsed,
                                "peak_rss_bytes": int(match[1]), "wav_sha256": hashlib.sha256(wav.read_bytes()).hexdigest()}
        stats.unlink()
        timing_path = stage / "timing.json"
        timing_path.write_text(json.dumps(timing, indent=2) + "\n")
        result = evaluate(group / "references", hypotheses, candidate=candidate, engine=ENGINE[candidate],
                          model=ENGINE[candidate], platform=f"macOS {platform.mac_ver()[0]} {platform.machine()}",
                          unit=unit, case_sensitive=False, timing_path=timing_path)
        (stage / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
        os.rename(stage, output)
    aggregate = result["aggregate"]
    print(f"{candidate} {group.name}: {len(wavs)} clips, {unit.upper()} {aggregate['error_rate']:.2%}, RTF {aggregate['rtf']:.3f}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", choices=ENGINE)
    parser.add_argument("group", type=Path)
    parser.add_argument("--locale", required=True, help="locale for Apple (e.g. zh_CN)")
    parser.add_argument("--unit", required=True, choices=["wer", "cer"])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    run(args.candidate, args.group, args.locale, args.unit, args.output)
