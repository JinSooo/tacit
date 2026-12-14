"""Local, paired readability experiment. Start llama-server on loopback only."""

from __future__ import annotations

import argparse
import base64
import http.client
import json
import os
import socket
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

from lora_samples import PROMPT
from polish_inputs import corpus

SYSTEM = """你是中文录音的校对员。只输出目标句的可读稿，不要解释、总结、加标题或回答问题。
保持原话和语气。仅删除无意义的语气词、口吃、起句重复，补标点。只纠正有依据的听错词，拿不准时保留原字。
不改动数字、单位、时间、否定、程度、疑问、改口经过、短答和英文标识。不得把建议写成决定。
参考材料仅供核对同音的专名，不代表本句出现这些词，禁止抄入其他内容。若附原声，结合它核对目标句。"""
# A single fixed list for all clips, identical to the prior ASR prompt. No row-specific targets.
VOCAB = PROMPT.removeprefix("Preserve spelling: ")
ARMS = ("text", "context", "audio", "both")


def load_baseline(path, sources):
    raw = [json.loads(line) for line in path.read_text().splitlines()]
    if len(raw) != len(sources) or any(
        x["i"] != i or x["source"] != row["split"] + "/" + wav.stem
        for i, (x, (wav, row)) in enumerate(zip(raw, sources))
    ):
        raise ValueError("Missing or out-of-order baseline")
    return raw


def request_data(arm, i, raw, paths, sessions):
    # No reference, speaker name, transcript from another model, target or expected edit enters the prompt.
    context = ""
    if arm in ("context", "both"):
        context = "可能无关的术语表（可以全部不用）：" + VOCAB + "\n"
        if sessions[i]:
            nearby = [
                raw[j]["text"] for j in (i - 1, i + 1) if 0 <= j < len(raw) and sessions[j] == sessions[i]
            ]
            context += (
                "同场其他片段的自动转写（不一定连续）：" + json.dumps(nearby, ensure_ascii=False) + "\n"
            )
    content = []
    if arm in ("audio", "both"):
        content.append(wave_content(paths[i]))
    content.append({"type": "text", "text": context + "目标句：" + raw[i]["text"]})
    return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": content}]


def wave_content(wav):
    return {
        "type": "input_audio",
        "input_audio": {"format": "wav", "data": base64.b64encode(wav.read_bytes()).decode()},
    }


@contextmanager
def server(binary, model, projector, directory, parallel):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    args = [
        binary,
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "-m",
        model,
        "--mmproj",
        projector,
        "--no-webui",
        "--no-slots",
        "--offline",
        "--parallel",
        str(parallel),
        "-c",
        str(3072 * parallel),
        "--no-warmup",
        "--cache-ram",
        "0",
        "--reasoning",
        "off",
        "--jinja",
    ]
    with (directory / "server.log").open("ab") as log:
        proc = subprocess.Popen(args, stdout=log, stderr=log)
        try:
            for _ in range(300):
                if proc.poll() is not None:
                    raise RuntimeError(f"Model load failed, exit {proc.returncode}")
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                try:
                    c.request("GET", "/health")
                    if c.getresponse().status == 200:
                        break
                except (OSError, http.client.HTTPException):
                    pass
                finally:
                    c.close()
                time.sleep(0.3)
            else:
                raise TimeoutError("Local model failed to load")
            yield port
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def infer(port, messages):
    body = json.dumps(
        {
            "messages": messages,
            "temperature": 0,
            "seed": 1214,
            "max_tokens": 144,
            "stream": False,
            "cache_prompt": False,
        },
        ensure_ascii=False,
    ).encode()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=150)
    start = time.monotonic()
    try:
        conn.request("POST", "/v1/chat/completions", body, headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        data = json.loads(response.read())
        if response.status != 200:
            raise RuntimeError(f"Local inference failed, HTTP {response.status}")
    finally:
        conn.close()
    choice = data["choices"][0]
    return {
        "text": (choice["message"]["content"] or "").strip(),
        "stop": choice["finish_reason"],
        "seconds": round(time.monotonic() - start, 3),
        "tokens": data["usage"]["prompt_tokens"],
    }


def probe(port, root):
    # Standalone audio-only checks from the fictional training pool, outside the test.
    trains = json.loads((root / "train.json").read_text())
    for row in (trains[-24], trains[-10]):
        item = infer(
            port,
            [
                {
                    "role": "user",
                    "content": [
                        wave_content(root / row["file"]),
                        {"type": "text", "text": "请逐字转写这段中文录音。只回答原话。"},
                    ],
                }
            ],
        )
        print("audio check", row["ref"], item["text"][:100], item["tokens"], flush=True)
    print(
        "text check",
        infer(
            port,
            [
                {"role": "system", "content": SYSTEM},
                {"role": "user", "content": "目标句：呃，我们我们先别走。"},
            ],
        )["text"][:100],
        flush=True,
    )


def intact(port, sources, output, pool):
    # Isolate damage done to already correct scripts, separately from the ASR comparison.
    cases = [(i, row["ref"]) for i, (_, row) in enumerate(sources) if row["split"] == "check"]

    def check(case):
        i, draft = case
        item = infer(
            port,
            [
                {"role": "system", "content": SYSTEM},
                {"role": "user", "content": [{"type": "text", "text": "目标句：" + draft}]},
            ],
        )
        return dict(item, i=i)

    with (output / "intact.jsonl").open("w") as f:
        for item in pool.map(check, cases):
            f.write(json.dumps(item, ensure_ascii=False) + "\n")


def run(args):
    sources = corpus(args.root)
    paths = [wav for wav, _ in sources]
    sessions = [r["group"] if r["split"] == "meeting" else None for _, r in sources]
    raw = load_baseline(args.raw, sources)
    args.output.mkdir(parents=True, exist_ok=True)
    with server(args.binary, args.model, args.mmproj, args.output, args.parallel) as port:
        if args.probe:
            probe(port, args.root)
            return

        def process(t):
            i, arm = t
            result = infer(port, request_data(arm, i, raw, paths, sessions))
            result.update(arm=arm, i=i, source=raw[i]["source"])
            return result

        with ThreadPoolExecutor(args.parallel) as pool:
            for arm in ARMS:
                path = args.output / (arm + ".jsonl")
                done = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
                if any(
                    r["i"] != i or r["arm"] != arm or r["source"] != raw[i]["source"]
                    for i, r in enumerate(done)
                ):
                    raise ValueError("Invalid checkpoint")
                start = time.monotonic()
                with path.open("a", encoding="utf8") as out:
                    for r in pool.map(process, [(i, arm) for i in range(len(done), len(raw))]):
                        out.write(json.dumps(r, ensure_ascii=False) + "\n")
                        out.flush()
                        if r["i"] % 25 == 0 or r["i"] + 1 == len(raw):
                            print(arm, r["i"] + 1, round(time.monotonic() - start, 2), flush=True)
            intact(port, sources, args.output, pool)


if __name__ == "__main__":
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "raw", "output", "binary", "model", "mmproj"):
        p.add_argument(key, type=Path)
    p.add_argument("--probe", action="store_true")
    p.add_argument("--parallel", type=int, default=4)
    run(p.parse_args())
