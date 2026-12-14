"""Offline MLX LoRA pilot. Read only the training manifest. Keep the production model immutable."""

from __future__ import annotations

import argparse
import ctypes as c
import hashlib
import math
import subprocess
import time
from pathlib import Path

import mlx.core as mx
import mlx.optimizers as optim
import numpy as np
from lora_score import FREE, MODEL, ROOT, pcm, rows
from mlx import nn

REV = "924694251d9e0f18e5d86bbd06aa3ab5f870002d"
BASE_SHA256 = "79d6cbd4c98c7bbffe9db2edac07f56cd6637d0d5944b27f6c2b8353840323ea"
# Empty system message, original C decoder's prompt, language Chinese, <asr_text>, transcript, <|im_end|>.
PREFIX = [151644, 8948, 198, 151645, 198, 151644, 872, 198, 151669]
SUFFIX = [151670, 151645, 198, 151644, 77091, 198]
FIRST, DEPTH, RANK, SCALE = 16, 28, 8, 2.0
BATCH, SEED = 8, 1214


def make_encoder(out):
    # Compile a temporary copy with encoder functions visible. No changes to the bundled library.
    root = ROOT.parents[1]
    src = root / "node_modules/.cache/tacit-qwen" / ("qwen-" + REV)
    if not (src / "qwen_asr.c").is_file():
        raise RuntimeError("Build the Mac inference library with sh scripts/build-qwen.sh first")
    objects = [
        "",
        "_kernels",
        "_kernels_generic",
        "_kernels_neon",
        "_kernels_avx",
        "_audio",
        "_encoder",
        "_decoder",
        "_tokenizer",
        "_safetensors",
    ]
    target = out / "encoder.dylib"
    subprocess.run(
        [
            "clang",
            "-O3",
            "-ffast-math",
            "-DNDEBUG",
            "-dynamiclib",
            "-DUSE_BLAS",
            "-DACCELERATE_NEW_LAPACK",
            "-I",
            src,
            *(src / ("qwen_asr" + f + ".c") for f in objects),
            root / "native/qwen/binding.c",
            "-framework",
            "Accelerate",
            "-o",
            target,
        ],
        check=True,
    )
    return target


def extract(root, work, split):
    """Run the exact native audio frontend once, independently of all adapters."""
    lib = c.CDLL(str(make_encoder(work).resolve()))
    ptr, num, string = c.c_void_p, c.c_int, c.c_char_p
    length = c.POINTER(num)
    for name, args, ret in [
        ("tacit_qwen_open", [string, string], ptr),
        ("tacit_qwen_close", [ptr], None),
        ("qwen_mel_spectrogram", [ptr, num, length], ptr),
        ("qwen_encoder_forward", [ptr, ptr, num, length], ptr),
        ("qwen_tokenizer_load", [string], ptr),
        ("qwen_tokenizer_encode", [ptr, string, length], ptr),
        ("qwen_tokenizer_free", [ptr], None),
        ("qwen_tokenizer_decode", [ptr, num], string),
    ]:
        f = getattr(lib, name)
        f.argtypes, f.restype = args, ret
    ctx = lib.tacit_qwen_open(bytes(MODEL), b"")
    tok = lib.qwen_tokenizer_load(bytes(MODEL / "vocab.json"))
    if not ctx or not tok:
        raise RuntimeError("Could not load encoder and tokenizer")

    def encode(text):
        size = num()
        raw = lib.qwen_tokenizer_encode(tok, text.encode(), c.byref(size))
        if not raw:
            raise ValueError("Empty text encoding")
        try:
            tokens = list((num * size.value).from_address(raw))
            assert b"".join(lib.qwen_tokenizer_decode(tok, t) for t in tokens) == text.encode()
            return tokens
        finally:
            FREE(raw)

    try:
        prompt = SUFFIX + encode("language Chinese") + [151704]
        feats = {}
        for i, (path, row) in enumerate(rows(root, split)):
            assert row["split"] in {"train", "human"}
            samples, frames, steps = pcm(path), num(), num()
            mel = lib.qwen_mel_spectrogram(samples.ctypes.data, len(samples), c.byref(frames))
            if not mel:
                raise ValueError(path)
            try:
                raw = lib.qwen_encoder_forward(ctx, mel, frames.value, c.byref(steps))
            finally:
                FREE(mel)
            if not raw:
                raise ValueError(path)
            try:
                values = (c.c_float * (1024 * steps.value)).from_address(raw)
                feats[f"audio{i}"] = np.ctypeslib.as_array(values).copy().reshape(-1, 1024)
            finally:
                FREE(raw)
            feats[f"text{i}"] = np.array(encode(row["ref"]) + [151645], dtype=np.int32)
        print("encoded", len(feats) // 2, "training utterances", flush=True)
        np.savez(work / "features.npz", prompt=prompt, **feats)
    finally:
        lib.qwen_tokenizer_free(tok)
        lib.tacit_qwen_close(ctx)


def check_model():
    with (MODEL / "model.safetensors").open("rb") as f:
        assert hashlib.file_digest(f, "sha256").hexdigest() == BASE_SHA256


def block(x, weights, adapters, index):
    key = f"thinker.model.layers.{index}."

    def norm(a, name):
        return mx.fast.rms_norm(a, weights[key + name + ".weight"], 1e-6)

    def project(a, name):
        target = key + name + ".weight"
        y = a @ weights[target].T
        if target in adapters:
            down, up = adapters[target]
            y = y + ((a @ down.T) @ up.T * SCALE).astype(y.dtype)
        return y

    h = norm(x, "input_layernorm")
    batch, length, _ = h.shape

    def heads(letter, count):
        t = project(h, f"self_attn.{letter}_proj").reshape(batch, length, count, 128)
        if letter == "v":
            return t.transpose(0, 2, 1, 3)
        t = norm(t, f"self_attn.{letter}_norm").transpose(0, 2, 1, 3)
        return mx.fast.rope(t, 128, traditional=False, base=1e6, scale=1, offset=0)

    out = mx.fast.scaled_dot_product_attention(
        heads("q", 16), heads("k", 8), heads("v", 8), scale=128**-0.5, mask="causal"
    )
    x = x + project(out.transpose(0, 2, 1, 3).reshape(batch, length, 2048), "self_attn.o_proj")
    h2 = norm(x, "post_attention_layernorm")
    y = nn.silu(project(h2, "mlp.gate_proj")) * project(h2, "mlp.up_proj")
    x = x + project(y, "mlp.down_proj")
    return x


def blocks(x, weights, adapters, start, stop):
    """Qwen3-ASR 0.6B decoder, no KV cache. Right padding is outside the causal past."""
    for index in range(start, stop):
        x = block(x, weights, adapters, index)
    return x


def features(work, weights):
    with np.load(work / "features.npz") as arrays:
        count = (len(arrays.files) - 1) // 2
        assert count in (96, 152, 248)
        audio = [arrays[f"audio{i}"] for i in range(count)]
        labels = [arrays[f"text{i}"] for i in range(count)]
        suffix = arrays["prompt"].tolist()
    embed = weights["thinker.model.embed_tokens.weight"]
    inputs = []
    total = np.array([len(PREFIX) + len(w) + len(suffix) + len(t) - 1 for w, t in zip(audio, labels)])
    longest, targets = int(max(total)), max(map(len, labels))
    expected = np.zeros((count, targets), dtype=np.int32)
    positions = np.zeros_like(expected)
    valid = np.zeros_like(expected, dtype=np.float32)
    for i, (wav, text) in enumerate(zip(audio, labels)):
        prompt = mx.concatenate(
            [
                embed[mx.array(PREFIX)],
                mx.array(wav, dtype=embed.dtype),
                embed[mx.array(suffix + text[:-1].tolist())],
            ],
            axis=0,
        )
        inputs.append(mx.pad(prompt, [(0, longest - len(prompt)), (0, 0)]))
        # Last prompt token predicts the first *text* token. No loss for audio, language or padding.
        n = len(text)
        positions[i, :n] = np.arange(total[i] - n, total[i])
        expected[i, :n] = text
        valid[i, :n] = 1
    frozen = []
    for i in range(0, count, BATCH):
        x = blocks(mx.stack(inputs[i : i + BATCH]), weights, {}, 0, FIRST)
        mx.eval(x)
        frozen.append(x)
    return mx.concatenate(frozen), mx.array(positions), mx.array(expected), mx.array(valid)


def train(work, strength):
    mx.random.seed(SEED)
    rng = np.random.default_rng(SEED)
    weights = mx.load(str(MODEL / "model.safetensors"))
    embed = weights["thinker.model.embed_tokens.weight"]
    assert mx.array_equal(weights["thinker.lm_head.weight"], embed).item()
    adapters = {}
    for layer in range(FIRST, DEPTH):
        for name in ["q_proj", "v_proj"]:
            key = f"thinker.model.layers.{layer}.self_attn.{name}.weight"
            rows_out, width = weights[key].shape
            adapters[key] = [mx.random.normal((RANK, width)) / math.sqrt(width), mx.zeros((rows_out, RANK))]
    x, pos, targets, mask = features(work, weights)
    mx.eval(x, adapters, mask)
    print("frozen", x.shape, "trainable", sum(v.size for pair in adapters.values() for v in pair), flush=True)

    def loss(params, batch):
        out = blocks(x[batch], weights, params, FIRST, DEPTH)
        states = out[mx.arange(BATCH)[:, None], pos[batch]]
        states = mx.fast.rms_norm(states, weights["thinker.model.norm.weight"], 1e-6)
        logits = (states @ embed.T).astype(mx.float32)
        losses = nn.losses.cross_entropy(logits, targets[batch], reduction="none")
        return (losses * mask[batch]).sum() / mask[batch].sum()

    opt = optim.AdamW(learning_rate=0.0002, weight_decay=0.01, bias_correction=True)
    get_grad = mx.value_and_grad(loss)
    epochs = 4
    assert len(x) % BATCH == 0
    steps = epochs * len(x) // BATCH
    step = 0
    for epoch in range(epochs):
        history = []
        for indices in rng.permutation(len(x)).reshape(-1, BATCH):
            step += 1
            rate = min(step / 5, 1) * (0.6 + 0.4 * math.cos(math.pi * max(0, step - 5) / (steps - 5)))
            opt.learning_rate = 0.0002 * rate
            val, grad = get_grad(adapters, mx.array(indices, dtype=mx.int32))
            grad, grad_norm = optim.clip_grad_norm(grad, 1.0)
            adapters = opt.apply_gradients(grad, adapters)
            mx.eval(val, adapters, opt.state, grad_norm)
            if not math.isfinite(val.item()) or not math.isfinite(grad_norm.item()):
                raise ValueError("Diverged")
            history.append(val.item())
            if step == 1 or step % 10 == 0:
                print(f"step {step}/{steps} loss={val.item():.4f} norm={grad_norm.item():.4f}", flush=True)
        print(f"epoch {epoch + 1} mean batch loss={np.mean(history):.4f}", flush=True)

    output = work / "merged"
    output.mkdir(exist_ok=False)
    for file in ["vocab.json", "merges.txt"]:
        (output / file).write_bytes((MODEL / file).read_bytes())
    # No adapter loader or registry changes. Export a complete new BF16 checkpoint to the lab.
    for key, (down, up) in adapters.items():
        before = weights[key]
        weights[key] = (before.astype(mx.float32) + strength * SCALE * (up @ down)).astype(before.dtype)
        assert not mx.array_equal(weights[key], before).item()
    mx.save_safetensors(output / "model.safetensors", weights, metadata={"format": "pt"})
    print("peak allocated GB", round(mx.get_peak_memory() / 1e9, 3), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("work", type=Path)
    p.add_argument("--training", choices=["train", "human", "mixed"], default="train")
    p.add_argument(
        "--strength", type=float, choices=(0.5, 1.0), default=1.0, help="Only scales the exported update"
    )
    args = p.parse_args()
    check_model()
    args.work.mkdir(exist_ok=True, parents=True)
    start = time.monotonic()
    if (args.work / "merged").exists():
        p.error("Please choose a fresh experiment output directory")
    extract(args.root, args.work, args.training)
    train(args.work, args.strength)
    print("elapsed seconds", round(time.monotonic() - start, 2))
