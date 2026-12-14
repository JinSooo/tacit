"""Exploratory follow-up: choose between immutable, homophonous readings in both orders."""

import argparse
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from polish_inputs import corpus
from polish_run import VOCAB, infer, load_baseline, server, wave_content
from polish_score import keywords, reference, replay, score

INSTRUCTION = """你在核对中文录音的同音错字。两个版本读音相同。只依据语境和备选词表，选出最可能的原话。
注意普通名词、地名和日常用语也可能与术语同音。不能仅因为词表里出现就选它。
只输出一个字母，选第一句输出 A，第二句输出 B，无法确定输出 X。禁止改写。"""


def main(args):
    sources = corpus(args.root)
    drafts = [x["text"] for x in load_baseline(args.raw, sources)]
    variants = replay(drafts, {})["glossary"]
    pairs = [
        (i, reverse)
        for i, (a, b) in enumerate(zip(drafts, variants, strict=True))
        if a != b
        for reverse in (False, True)
    ]
    args.output.mkdir(parents=True, exist_ok=True)
    with server(args.binary, args.model, args.mmproj, args.output, args.parallel) as port:

        def choose(pair):
            i, reverse = pair
            a, b = (variants[i], drafts[i]) if reverse else (drafts[i], variants[i])
            msg = f"术语表：{VOCAB}\nA. {a}\nB. {b}"
            r = infer(port, [{"role": "system", "content": INSTRUCTION}, {"role": "user", "content": msg}])
            val = r["text"].upper() if r["stop"] == "stop" else ""
            return val if val in ("A", "B", "X") else "invalid"

        def listen(i):
            recording = wave_content(sources[i][0])
            instruction = {"type": "text", "text": "请逐字转写这段中文录音。只回答原话。"}
            return infer(port, [{"role": "user", "content": [recording, instruction]}])

        checks = [i for i, (_, r) in enumerate(sources) if r["split"] == "check"]
        with ThreadPoolExecutor(args.parallel) as pool:
            votes = dict(zip(pairs, pool.map(choose, pairs), strict=True))
            # Keep draft-free transcriptions apart from all the spellings and the primary four arms.
            audio = dict(zip(checks, pool.map(listen, checks), strict=True))
    with (args.output / "audio-only.jsonl").open("w") as f:
        for i, row in audio.items():
            f.write(json.dumps(dict(row, i=i), ensure_ascii=False) + "\n")
    result = list(drafts)
    decisions = {}
    for i, reverse in pairs:
        if reverse:
            continue
        both = [votes[(i, False)], votes[(i, True)]]
        decisions[i] = both
        if both == ["B", "A"]:
            result[i] = variants[i]
    print(
        json.dumps(
            {
                "decisions": decisions,
                "scores": score(sources, reference(sources), result, drafts),
                "missed_without_draft": [
                    j for j, i in enumerate(checks) if not keywords(audio[i]["text"], sources[i][1])
                ],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "raw", "output", "binary", "model", "mmproj"):
        p.add_argument(key, type=Path)
    p.add_argument("--parallel", type=int, default=4)
    main(p.parse_args())
