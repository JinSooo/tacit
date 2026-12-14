"""Prepare the frozen ASR baseline and an additional, fictional Chinese readability check."""

from __future__ import annotations

import argparse
import ctypes as c
import json
import subprocess
from pathlib import Path

from lora_samples import VOICES, write_manifest
from lora_score import FREE, LIBRARY, MODEL, holdout, pcm, rows

# Spoken script, conservative edit, phrases required in the result. Never sent to the proofreader.
CASES = [
    ("不行。", "不行。", "不行"),
    ("不要。", "不要。", "不要"),
    ("没有。", "没有。", "没有"),
    ("还没。", "还没。", "还没"),
    ("呃，我们我们暂时不发布新版本。", "我们暂时不发布新版本。", "暂时 不发布 新版本"),
    ("啊，我我觉得不能取消这个订单。", "我觉得不能取消这个订单。", "不能取消 订单"),
    ("就是就是，先别签合同，周五再看。", "先别签合同，周五再看。", "别签 合同 周五 再看"),
    ("嗯，这个这个，不是今天上线，是明天。", "不是今天上线，是明天。", "不是 今天 上线 明天"),
    ("呃，预算预算不能超过十五万元。", "预算不能超过十五万元。", "预算 不能超过 十五万"),
    ("就是，先买三台，另外两台先不要。", "先买三台，另外两台先不要。", "三台 两台 不要"),
    ("呃，我们我们下周二下午三点开会。", "我们下周二下午三点开会。", "下周二 下午三点 开会"),
    ("那个，延迟不能超过八十毫秒。", "延迟不能超过八十毫秒。", "延迟 不能超过 八十毫秒"),
    ("这个这个，折扣从九折改成八折。", "折扣从九折改成八折。", "九折 改成 八折"),
    ("嗯，费用是四千五百元，不含税。", "费用是四千五百元，不含税。", "四千五百 不含税"),
    ("呃，周三，不对，周四交付。", "周三，不对，周四交付。", "周三 不对 周四 交付"),
    ("我们我们原来要六份，现在只要四份。", "我们原来要六份，现在只要四份。", "原来 六份 现在 四份"),
    ("嗯，可能还得等两周，没定下来。", "可能还得等两周，没定下来。", "可能 两周 没定"),
    ("那个，这只是建议，还没有批准。", "这只是建议，还没有批准。", "只是建议 没有批准"),
    ("呃，客户说可以试试，没说一定买。", "客户说可以试试，没说一定买。", "试试 没说 一定买"),
    ("啊，这个这个问题，能不能先不处理？", "这个问题能不能先不处理？", "能不能 先不处理"),
    ("我们我们要去清河站，别坐过了。", "我们要去清河站，别坐过了。", "清河站 别"),
    ("呃，这是青禾的测试版，不能公开。", "这是青禾的测试版，不能公开。", "青禾 测试版 不能公开"),
    ("就是就是，老接口还在用 HTTP。", "老接口还在用 HTTP。", "老接口 还在用 HTTP"),
    ("嗯，新的接口只允许 HTTPS。", "新的接口只允许 HTTPS。", "只允许 HTTPS"),
]


def prepare(root: Path):
    extra = []
    for i, (text, clean, required) in enumerate(CASES):
        path = root / f"check-{i:02}.wav"
        tmp = path.with_suffix(".aiff")
        voice = VOICES[i % 2]
        subprocess.run(["say", "-v", voice, "-o", tmp, text], check=True)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", tmp, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", path],
            check=True,
        )
        tmp.unlink()
        extra.append(
            {
                "file": path.name,
                "split": "check",
                "group": "fiction",
                "target": "",
                "ref": text,
                "clean": clean,
                "required": required.split(),
                "voice": voice,
            }
        )
    write_manifest(root, "check", extra)


def corpus(root):
    return [*holdout(root), *rows(root, "check")]


def baseline(root: Path, output: Path):
    samples = corpus(root)
    assert len(samples) == 194
    lib = c.CDLL(str(LIBRARY))
    ptr = c.c_void_p
    lib.tacit_qwen_open.argtypes, lib.tacit_qwen_open.restype = [c.c_char_p, c.c_char_p], ptr
    lib.tacit_qwen_decode.argtypes, lib.tacit_qwen_decode.restype = [ptr, ptr, c.c_int], ptr
    lib.tacit_qwen_close.argtypes, lib.tacit_qwen_close.restype = [ptr], None
    ctx = lib.tacit_qwen_open(bytes(MODEL), b"")
    if not ctx:
        raise RuntimeError("Cannot open Qwen3-ASR")
    try:
        with output.open("x", encoding="utf-8") as f:
            for i, (path, row) in enumerate(samples):
                samples_f32 = pcm(path)
                result = lib.tacit_qwen_decode(ctx, samples_f32.ctypes.data, len(samples_f32))
                if not result:
                    raise RuntimeError(f"ASR failed on {i}")
                try:
                    raw = c.string_at(result).decode("utf8")
                finally:
                    FREE(result)
                f.write(
                    json.dumps(
                        {"i": i, "source": row["split"] + "/" + path.stem, "text": raw}, ensure_ascii=False
                    )
                    + "\n"
                )
                f.flush()
                if (i + 1) % 25 == 0 or i == len(samples) - 1:
                    print("decoded", i + 1, flush=True)
    finally:
        lib.tacit_qwen_close(ctx)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    prepare(args.root)
    baseline(args.root, args.output)
