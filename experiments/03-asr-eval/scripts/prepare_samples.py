"""Prepare a small, fixed slice of Google's FLEURS test set and paired noisy copies."""

import argparse
import array
import csv
import io
import json
import math
from pathlib import Path
import random
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import wave


REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
BASE = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}/data"
COUNT = 16

# Fictional work phrases. Exact identifiers also let us check whether literal search would hit.
TECH = [
    ("Atlas", "请把 Atlas 的预览保存到本地。"),
    ("Quartz", "明天再检查 Quartz 的日志。"),
    ("JSON", "导出 JSON 之前，先检查字段里的空格。"),
    ("Redis", "重启 Redis 后，缓存已经清空了。"),
    ("Docker", "这次升级只更新 Docker 镜像。"),
    ("HTTPS", "请先确认这个接口能通过 HTTPS 访问。"),
]


def prepare_technical(root):
    group = root / "zh-tech"
    for subdir in ("audio", "references"):
        (group / subdir).mkdir(parents=True)
    for number, (_, phrase) in enumerate(TECH, 1):
        stem = f"tech-{number:02d}"
        with tempfile.TemporaryDirectory() as directory:
            aiff = Path(directory) / "speech.aiff"
            subprocess.run(["say", "-v", "Tingting", "-o", aiff, phrase], check=True)
            subprocess.run(["ffmpeg", "-v", "error", "-i", aiff, "-ac", "1", "-ar", "16000",
                            "-c:a", "pcm_s16le", group / "audio" / f"{stem}.wav"], check=True)
        (group / "references" / f"{stem}.txt").write_text(phrase + "\n", encoding="utf-8")


def write_wave(path, samples):
    with wave.open(str(path), "wb") as output:
        output.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        output.writeframes(samples)


def noisy_pcm(pcm, seed):
    signal = array.array("h")
    signal.frombytes(pcm)
    if sys.byteorder != "little":
        signal.byteswap()
    rng = random.Random(seed)
    noise = [rng.gauss(0, 1) for _ in signal]
    # Scale the added white noise to 10 dB SNR over the whole clip, including pauses.
    gain = math.sqrt(sum(x*x for x in signal) / (10 * sum(x*x for x in noise)))
    mixed = [x + gain*y for x, y in zip(signal, noise)]
    headroom = min(1, 32767 / max(abs(x) for x in mixed))
    result = array.array("h", (round(x * headroom) for x in mixed))
    if sys.byteorder != "little":
        result.byteswap()
    return result.tobytes()


def competing_speech(root, ids, labels):
    """Pair different Mandarin sentences/voice labels. Score recovery of the louder sentence."""
    source = root / "zh-clean"
    target = root / "zh-competing6"
    for subdir in ("audio", "references"):
        (target / subdir).mkdir(parents=True)

    def read_pcm(sample):
        with wave.open(str(source / "audio" / f"{sample}.wav")) as reader:
            values = array.array("h", reader.readframes(reader.getnframes()))
        if sys.byteorder != "little":
            values.byteswap()
        return values

    for i, sample in enumerate(ids):
        group = labels[sample + ".wav"][-1]
        other = next(x for x in ids[i+1:] + ids[:i] if labels[x + ".wav"][-1] != group)
        foreground, background = read_pcm(sample), read_pcm(other)
        overlap = min(len(foreground), len(background))
        start = (len(foreground) - overlap) // 2
        offset = (len(background) - overlap) // 2
        interference = background[offset:offset+overlap]
        gain = math.sqrt(sum(x*x for x in foreground[start:start+overlap]) /
                         (10**0.6 * sum(x*x for x in interference)))
        mixed = list(foreground)
        for j, x in enumerate(interference, start):
            mixed[j] += gain*x
        headroom = min(1, 32767 / max(abs(x) for x in mixed))
        result = array.array("h", (round(x*headroom) for x in mixed))
        if sys.byteorder != "little":
            result.byteswap()
        write_wave(target / "audio" / f"{sample}.wav", result)
        (target / "references" / f"{sample}.txt").write_bytes((source / "references" / f"{sample}.txt").read_bytes())


def prepare(root, locale, language):
    base = f"{BASE}/{locale}"
    with urllib.request.urlopen(f"{base}/test.tsv", timeout=60) as response:
        labels = {row[1]: row for row in csv.reader(io.TextIOWrapper(response, encoding="utf-8"), delimiter="\t", quoting=csv.QUOTE_NONE)}
    # Only the beginning of each archive is needed. Close the stream as soon as we have 16 sentences.
    request = urllib.request.Request(f"{base}/audio/test.tar.gz", headers={"Range": "bytes=0-33554431"})
    for condition in ("clean", "noise10"):
        group = root / f"{language}-{condition}"
        (group / "audio").mkdir(parents=True)
        (group / "references").mkdir()
    seen = set()
    ids = []
    with urllib.request.urlopen(request, timeout=90) as response, tarfile.open(fileobj=response, mode="r|gz") as archive:
        for entry in archive:
            name = Path(entry.name).name
            if not entry.isfile() or name not in labels:
                continue
            sentence, _, reference, *_ = labels[name]
            if sentence in seen:
                continue
            seen.add(sentence)
            sample = Path(name).stem
            # Convert the same source bytes once for all recognizers.
            wav = archive.extractfile(entry).read()
            pcm = subprocess.run(
                ["ffmpeg", "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
                input=wav, stdout=subprocess.PIPE, check=True,
            ).stdout
            for condition, audio in (("clean", pcm), ("noise10", noisy_pcm(pcm, int(sample)))):
                group = root / f"{language}-{condition}"
                write_wave(group / "audio" / f"{sample}.wav", audio)
                (group / "references" / f"{sample}.txt").write_text(reference + "\n", encoding="utf-8")
            ids.append(sample)
            if len(ids) == COUNT:
                if language == "zh":
                    competing_speech(root, ids, labels)
                return ids
    raise RuntimeError(f"{locale}: only {len(ids)} distinct sentences in the archive prefix")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new directory for the local corpus")
    output = parser.parse_args().output.resolve()
    if output.exists():
        parser.error(f"output already exists: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        corpus = Path(directory) / "fleurs"
        languages = (("zh", "cmn_hans_cn"), ("en", "en_us"), ("yue", "yue_hant_hk"))
        samples = {code: prepare(corpus, locale, code) for code, locale in languages}
        prepare_technical(corpus)
        (corpus / "sources.json").write_text(json.dumps({"revision": REVISION, "samples": samples}, indent=2) + "\n")
        corpus.rename(output)
    print(f"{len(samples)*COUNT} recordings with noisy variants in {output}")
