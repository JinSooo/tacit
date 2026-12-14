"""Fictional terminology challenge and a separate real meeting check for the ASR pilot."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# Fixed before decoding. Each group holds out both sentences for every term.
GROUPS = {
    "english": (
        "Atlas Quartz JSON Redis Docker HTTPS Nginx Kafka",
        [
            "关于 {} 的问题，我们下午再聊。",
            "我准备把 {} 写进文档里。",
            "麻烦先确认一下 {} 的版本。",
            "上次说的 {} 有什么新进展？",
            "大家都用过 {} 吗？",
            "需要补一份 {} 的说明。",
            "会议结束后，我会检查 {} 的配置。",
            "这个模块好像跟 {} 有关。",
        ],
        ["换了服务器以后，{} 还能正常用吗？", "日志里怎么又出现了 {} 这个词？"],
    ),
    "engineering": (
        "挠度 桩基 墩台 斜拉索",
        [
            "施工时需要留意{}的变化。",
            "技术部提交了{}的检测资料。",
            "昨天开会讨论了{}的问题。",
            "你们什么时候复核{}的数据？",
            "这份材料里有{}的记录吗？",
            "需要安排专人检查{}。",
            "请在图纸上标出{}的位置。",
            "工程师介绍了{}的测量方法。",
        ],
        ["上个月那张表，漏填的是{}这一栏。", "现场照片传过来了，先看{}那一组吧。"],
    ),
    "name": (
        "星澜 云砾 知屿 青禾",
        [
            "这套产品的名字叫{}。",
            "我们明天介绍{}平台。",
            "{}团队安排了周五的演示。",
            "请把{}的合同发给采购。",
            "公司的新项目叫{}。",
            "你试过{}的测试版吗？",
            "下午要参加{}的发布会。",
            "我在整理{}项目的需求。",
        ],
        ["登录不了{}，换个账号试试。", "客户想知道，{}明年还会继续更新吗？"],
    ),
}
# Same list for all examples. No test label or test transcription is used to select hints.
TERMS = [word for words, _, _ in GROUPS.values() for word in words.split()]
PROMPT = "Preserve spelling: " + ", ".join(TERMS + ["MySQL", "CPU", "XML", "CUDA", "Rust", "API"])
FILLERS = [
    "不行，这份合同先别签。",
    "我觉得现在还没有到发布的时候。",
    "明天下午方便一起开会吗？",
    "他们说月底之前能把东西送过来。",
    "新的测试结果已经收到了。",
    "好的，那就按你说的办吧。",
    "没有，这个功能还没有做完。",
    "这次的安排和之前差别挺大。",
    "我记得当时说的是星期三。",
    "能不能麻烦你再说一遍？",
    "不用了，大家都看过了。",
    "请把刚才那个页面重新打开。",
    "我现在听不到你的声音。",
    "这个我还得再想一下。",
    "我们约好十点出门。",
    "那边有点儿吵，你稍等一下。",
    "不要动，等系统恢复以后再看。",
    "按照新的要求，我们还得改一版。",
    "为什么最后的数据差这么多？",
    "你方便的时候给我回个电话吧。",
    "昨天说的事情现在怎么样了？",
    "这段时间大家都比较忙。",
    "目前没有发现别的问题。",
    "我估计还得等一会儿。",
]
NEGATIVES = [
    "小船开到了白云里。",
    "工作之余他最喜欢散步。",
    "我们现在到了清河站。",
    "每天早上都要清灰。",
    "那是他的一片心意。",
    "先把窗台上的花搬下来。",
    "小孩喜欢在公园里堆沙子。",
    "桌上的那台相机是新的。",
    "请问这个网址还支持 HTTP 吗？",
    "日志格式改成了 XML。",
    "这台服务器上装的是 MySQL。",
    "今天讲一下消息队列和数据库。",
    "暗号是红色，不是蓝色。",
    "不要，取消刚才的操作。",
    "不行，那个接口还没有测试完。",
    "这次只改了两处，另外三处都保留。",
]
VOICES = ["Tingting", "Reed (Chinese (China mainland))", "Meijia"]
SESSIONS = ["L_R003S01C02", "L_R004S02C01", "M_R003S01C01", "M_R003S05C01", "S_R003S01C01", "S_R004S04C01"]
TRAIN_SESSIONS = [
    "20200706_L_R001S01C01",
    "20200707_L_R001S05C01",
    "20200708_L_R002S01C01",
    "20200709_L_R002S03C01",
    "20200616_M_R001S01C01",
    "20200621_M_R002S02C01",
    "20200703_M_R002S01C01",
    "20200710_M_R002S08C01",
    "20200623_S_R001S01C01",
    "20200624_S_R001S07C01",
    "20200701_S_R001S05C01",
    "20200702_S_R001S04C01",
]
MIRROR = (
    "https://huggingface.co/datasets/shenyunhang/AISHELL-4/resolve/df062e4993eeb9873605f8c74d6fac1db0560799"
)


def synthetic():
    for group, (words, train, test) in GROUPS.items():
        for word in words.split():
            for index, template in enumerate(train):
                yield "train", group, word, template.format(word), index % 2
            for template in test:
                for voice, split in [(0, "seen"), (2, "new")]:
                    yield split, group, word, template.format(word), voice
    for index, text in enumerate(FILLERS):
        yield "train", "general", "", text, index % 2
    for index, text in enumerate(NEGATIVES):
        yield "negative", "general", "", text, 0 if index % 2 == 0 else 2


def write_manifest(root, name, rows):
    audio = []
    for row in rows:
        path = root / row["file"]
        row["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
        with wave.open(str(path), "rb") as src:
            assert (src.getnchannels(), src.getsampwidth(), src.getframerate()) == (1, 2, 16000)
            row["frames"] = src.getnframes()
        audio.append(row["sha256"])
    assert len(set(audio)) == len(rows)
    (root / (name + ".json")).write_text(json.dumps(rows, ensure_ascii=False, indent=2))
    print(
        name, len(rows), "utterances,", round(sum(r["frames"] for r in rows) / 16000, 2), "seconds", flush=True
    )


def synthesize(root):
    def make(args):
        i, (split, group, word, ref, voice) = args
        stem = f"{split}-{i:03d}"
        wav, temp = root / (stem + ".wav"), root / (stem + ".aiff")
        subprocess.run(["say", "-v", VOICES[voice], "-o", temp, ref], check=True)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", temp, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav],
            check=True,
        )
        temp.unlink()
        return {
            "file": wav.name,
            "split": split,
            "group": group,
            "target": word,
            "ref": ref,
            "voice": VOICES[voice],
        }

    with ThreadPoolExecutor(3) as pool:
        rows = list(pool.map(make, enumerate(synthetic())))
    assert {r["ref"] for r in rows if r["split"] == "train"}.isdisjoint(
        {r["ref"] for r in rows if r["split"] != "train"}
    )
    write_manifest(root, "train", [r for r in rows if r["split"] == "train"])
    write_manifest(root, "test", [r for r in rows if r["split"] != "train"])


def meetings(root, cache, training):
    """Use channel 1, with the first eligible turns from each meeting. Split by session."""
    cache.mkdir(exist_ok=True, parents=True)
    rows = []
    duration_min, duration_max, text_min = (1.2, 11, 5) if training else (2, 16, 7)
    for session in TRAIN_SESSIONS if training else SESSIONS:
        part = "train_" + session.split("_")[1] if training else "test"
        for directory, extension in (("TextGrid", "TextGrid"), ("wav", "flac")):
            path = cache / (session + "." + extension)
            if not path.exists():
                limit = ["--range", "0-20971519"] if extension == "flac" else []
                subprocess.run(
                    [
                        "curl",
                        "-fsSL",
                        "--retry",
                        "3",
                        *limit,
                        f"{MIRROR}/{part}/{directory}/{path.name}",
                        "-o",
                        path.with_suffix(".part"),
                    ],
                    check=True,
                )
                path.with_suffix(".part").replace(path)
        labels = (cache / (session + ".TextGrid")).read_text()
        matches = re.findall(r'intervals \[\d+\]:\s+xmin = (\S+)\s+xmax = (\S+)\s+text = "(.*?)"', labels)
        intervals = sorted(
            (float(x), float(y), t.replace("<sil>", "").strip()) for x, y, t in matches if t.strip()
        )
        # Only fetch a prefix of each eight-channel FLAC. Suppress the expected incomplete final frame.
        assert path.stat().st_size == 20971520
        audio = subprocess.run(
            ["ffmpeg", "-v", "quiet", "-i", path, "-af", "pan=mono|c0=c0", "-ar", "16000", "-f", "s16le", "-"],
            stdout=subprocess.PIPE,
            check=False,
        ).stdout
        selected = []
        for a, b, ref in intervals:
            if not (
                duration_min <= b - a <= duration_max and len(ref) >= text_min and b + 0.1 < len(audio) / 32000
            ):
                continue
            if re.search(r"[<>{}#*]", ref) or sum(a < end and b > start for start, end, _ in intervals) != 1:
                continue
            file = f"{session}-{len(selected)}.wav"
            with wave.open(str(root / file), "wb") as dest:
                dest.setparams((1, 2, 16000, 0, "NONE", ""))
                dest.writeframes(audio[round(a * 16000) * 2 : round(b * 16000) * 2])
            selected.append(
                {
                    "file": file,
                    "split": "human" if training else "meeting",
                    "group": session,
                    "ref": ref,
                    "target": "",
                    "start": a,
                    "end": b,
                }
            )
            if not training and len(selected) == 6:
                break
        if not training:
            assert len(selected) == 6, session
        rows.append(selected)
    if training:
        # Balance the rooms by drawing one turn per session at a time.
        turns = [session[i] for i in range(max(map(len, rows))) for session in rows if i < len(session)][:96]
        assert len(turns) == 96 and len({r["group"] for r in turns}) == len(TRAIN_SESSIONS)
        write_manifest(root, "human", turns)
        write_manifest(root, "mixed", json.loads((root / "train.json").read_text()) + turns)
    else:
        write_manifest(root, "meeting", [row for session in rows for row in session])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument(
        "--meeting-cache", type=Path, help="Prepare real held-out turns instead of the synthetic corpus"
    )
    parser.add_argument(
        "--training", action="store_true", help="Use only the disjoint AISHELL-4 training sessions"
    )
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=True)
    if args.meeting_cache:
        meetings(args.root, args.meeting_cache, args.training)
    else:
        synthesize(args.root)
