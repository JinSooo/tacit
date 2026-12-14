"""Paired text-only evaluation. Report counts only and keep failed requests in denominators."""

import json
import math
import re
import statistics
import sys
from collections import Counter
from pathlib import Path

from polish_score import (
    corpus,
    load_baseline,
    mac_repeats,
    read_output,
    reference,
    replay,
    score,
)


def usage(rows):
    times = sorted(x["ms"] for x in rows if not x["error"])
    prompt = sum(x["inputTokens"] or 0 for x in rows)
    cached = sum(x["cached"] or 0 for x in rows)
    output = sum(x["outputTokens"] or 0 for x in rows)
    assert 0 <= cached <= prompt and all(x["exact"] for x in rows if not x["error"])
    return {
        "attempts": len(rows),
        "unique": len({x["id"] for x in rows}),
        "returned": len(times),
        "errors": Counter(x["error"] for x in rows if x["error"]),
        "median_ms": statistics.median(times) if times else None,
        "p95_ms": times[math.ceil(len(times) * 0.95) - 1] if times else None,
        "usage_missing": sum(x["inputTokens"] is None or x["outputTokens"] is None for x in rows),
        "prompt": prompt,
        "cached": cached,
        "output": output,
        "estimate_cny": round((prompt - 0.9 * cached + 4 * output) / 1e6, 7),
    }


def single_rows(ids, latest, baseline):
    result, fallback = [], []
    for i, (query, original) in enumerate(zip(ids, baseline, strict=True)):
        row = latest[query]
        obj = row.get("result")
        if (
            not row["error"]
            and isinstance(obj, dict)
            and set(obj) == {"text"}
            and isinstance(obj["text"], str)
            and obj["text"].strip()
        ):
            result.append(obj["text"].strip())
        else:
            result.append(original)
            fallback.append(i)
    return result, fallback


def screen(drafts, proposed):
    # Post-hoc diagnostic, with no reference or next-line information. Compare the
    # characters remaining after the Mac repeat rule, fillers and light punctuation.
    def content(text):
        compact = re.sub(r"[，。、；… ]", "", text)
        return re.sub("[呃嗯啊]", "", compact) if len(compact) > 2 else compact

    folded = mac_repeats([*drafts, *proposed])
    n = len(drafts)
    return [
        new if content(folded[i]) == content(folded[n + i]) else old
        for i, (old, new) in enumerate(zip(drafts, proposed, strict=True))
    ]


def compare(folder):
    source = corpus(folder / "speech")
    refs = reference(source)
    raw = [r["text"] for r in load_baseline(folder / "raw.jsonl", source)]
    fast = [r["text"] for r in load_baseline(folder / "fast.jsonl", source)]
    benchmark = json.loads((folder / "test-cases.json").read_bytes())
    assert raw == benchmark["drafts"] and fast == benchmark["fast"]
    queries = json.loads((folder / "lookup.json").read_bytes())
    attempts = read_output(folder / "single.jsonl") + read_output(folder / "fastcase.jsonl")
    first = {x["id"]: x for x in reversed(attempts)}
    latest = {x["id"]: x for x in attempts}
    assert set(latest) == set().union(*queries.values())
    results = {"raw": score(source, refs, raw, raw), "fast": score(source, refs, fast, fast)}
    outputs = {}
    for arm in ["text", "context"]:
        texts, fallback = single_rows(queries[arm], latest, raw)
        outputs[arm] = texts
        results[arm] = dict(score(source, refs, texts, raw), fallback=fallback)
        original, initial_fallback = single_rows(queries[arm], first, raw)
        results[arm + "_first"] = {
            "meeting": score(source, refs, original, raw)["meeting"],
            "fallback": initial_fallback,
        }
    for label, texts in replay(raw, {"context": outputs["context"]}).items():
        results["guard_" + label] = dict(
            score(source, refs, texts, raw),
            other_changes=sum(x != y for x, y in zip(raw[64:], texts[64:], strict=True)),
        )
    phone, fallback = single_rows(queries["fast"], latest, fast[170:])
    results["fast_check"] = dict(score(source, refs, fast[:170] + phone, fast)["check"], fallback=fallback)

    joint = read_output(folder / "joint.jsonl")
    checked = {x["id"]: x for x in json.loads((folder / "checked.json").read_bytes())}
    assert set(checked) == {x["id"] for x in joint} and len(checked) == 24
    for engine, baseline in [("drafts", raw), ("fast", fast)]:
        lines = baseline.copy()
        for i in range(6):
            part = checked[f"{engine}-joint-{i}"]
            if part["ok"] and part["aligned"]:
                lines[80 + 6 * i : 86 + 6 * i] = part["rows"]
        results[engine + "_joint"] = score(source, refs, lines, baseline)["meeting"]
        filtered = screen(baseline, lines)
        results[engine + "_screen"] = dict(
            score(source, refs, filtered, baseline)["meeting"],
            rejected=[i - 80 for i, (a, b) in enumerate(zip(lines, filtered, strict=True)) if a != b],
        )
    for name in ["base", "joint"]:
        group = [r for id, r in checked.items() if "-" + name + "-" in id]
        results[name + "_validation"] = {
            "usable": sum(x["ok"] for x in group),
            "aligned": sum(x["aligned"] for x in group),
            "n": len(group),
        }
    cost = {arm: usage([x for x in attempts if x["id"].startswith(arm + "-")]) for arm in queries}
    for name in ["base", "joint"]:
        cost[name] = usage([x for x in joint if "-" + name + "-" in x["id"]])
    selections = read_output(folder / "select.jsonl")
    chosen = {r["id"]: r for r in json.loads((folder / "selected.json").read_bytes())}
    assert {"select-" + i for i in chosen} == {x["id"] for x in selections} and len(chosen) == 12
    for engine, baseline in [("drafts", raw), ("fast", fast)]:
        for mode in ("simple", "picked"):
            lines = baseline.copy()
            group = [chosen[f"{engine}-base-{i}"] for i in range(6)]
            lines[80:116] = [t for g in group for t in g[mode]]
            results[engine + "_" + mode] = score(source, refs, lines, baseline)["meeting"]
    results["select_validation"] = {
        "usable": sum(r["ok"] for r in chosen.values()),
        "candidates": sum(r["count"] for r in chosen.values()),
        "selected": sum(r["selected"] for r in chosen.values()),
    }
    cost["select"] = usage(selections)
    # All three summary variants must be usable before comparing their paired runtime.
    aligned = {
        key
        for key in chosen
        if chosen[key]["ok"]
        and checked[key]["ok"]
        and checked[key.replace("-base-", "-joint-")]["ok"]
        and checked[key.replace("-base-", "-joint-")]["aligned"]
    }
    for label, rows in [
        ("base", [x for x in joint if x["id"] in aligned]),
        (
            "joint",
            [x for x in joint if "-joint-" in x["id"] and x["id"].replace("-joint-", "-base-") in aligned],
        ),
        ("select", [x for x in selections if x["id"].removeprefix("select-") in aligned]),
    ]:
        cost["paired_" + label] = usage([x for x in rows if not x["error"]])
    cost["all"] = usage(attempts + joint + selections)
    results["usage"] = cost
    return results


if __name__ == "__main__":
    print(json.dumps(compare(Path(sys.argv[1])), indent=2, ensure_ascii=False))
