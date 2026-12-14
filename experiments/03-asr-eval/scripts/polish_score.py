"""Score the same rows against both verbatim and lightly edited references. No texts in JSON report."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

from evaluate import chinese_spelling_fold, distance, normalize
from lora_score import ROOT, contains, score_row, summary
from polish_inputs import corpus
from polish_run import ARMS, VOCAB, load_baseline

FOLD = chinese_spelling_fold()


def norm(text):
    return normalize(FOLD(text))


def reference(sources):
    # These half-open codepoint ranges were marked on public references before generating any edits.
    refs = [r["ref"] for _, r in sources if r["split"] == "meeting"]
    digest = hashlib.sha256(json.dumps(refs, ensure_ascii=False).encode()).hexdigest()
    if digest != "1b74213eb6cbdbed971f20ecc6f9dc1afd6680464b6835336b3f72ab36e98036":
        raise ValueError("Different AISHELL-4 text or ordering")
    cuts = json.loads(Path(__file__).with_name("polish_meeting_cuts.json").read_text())
    clean = {}
    for ref, spans in zip(refs, cuts, strict=True):
        assert all(0 <= a < b <= len(ref) for a, b in spans)
        clean[ref] = "".join(c for j, c in enumerate(ref) if not any(a <= j < b for a, b in spans))
    return [clean[r["ref"]] if r["split"] == "meeting" else r.get("clean", r["ref"]) for _, r in sources]


def mac_repeats(texts):
    # Apply just the current Mac false-start pattern as it would on unedited single-source lines.
    # Confirm extraction and replacement against the shared fixture before scoring it.
    src = ROOT.parents[1] / "collector/Sources/Collector/Viewer/ConversationReading.swift"
    pattern = re.search('pattern: #"(.*?)"#', src.read_text()).group(1)
    fixture = json.loads((ROOT.parents[1] / "schema/fixtures/conversation-reading-repeats.json").read_text())
    program = """
import Foundation
let values = try JSONDecoder().decode([String].self, from: FileHandle.standardInput.readDataToEndOfFile())
let pattern = try NSRegularExpression(pattern: values[0])
let result = values.dropFirst().map {
    pattern.stringByReplacingMatches(in: $0, range: NSRange($0.startIndex..., in: $0), withTemplate:"$1$2")
}
FileHandle.standardOutput.write(try JSONEncoder().encode(result))
"""
    inp = json.dumps([pattern, *[f[0] for f in fixture], *texts]).encode()
    result = json.loads(subprocess.check_output(["swift", "-e", program], input=inp))
    assert result[: len(fixture)] == [f[1] for f in fixture]
    return result[len(fixture) :]


def keywords(text, row):
    # Exact phrase checks, with digit and ASCII boundaries. E.g. 14500 cannot satisfy 4500.
    for term in row["required"]:
        phrase = norm(term)
        before = r"(?<![a-z0-9])" if phrase[0].isascii() else ""
        after = r"(?![a-z0-9])" if phrase[-1].isascii() else ""
        if not re.search(before + re.escape(phrase) + after, norm(text)):
            return False
    return True


def paired(before, after):
    return [
        sum(a > b for a, b in zip(before, after, strict=True)),
        sum(a == b for a, b in zip(before, after)),
        sum(a < b for a, b in zip(before, after)),
    ]


def matched_numbers(s):
    # Diagnostic only. Ignore single digits to reduce noise from Chinese filler words.
    return set(re.findall(r"[0-9]{2,}", FOLD(s)))


def score(sources, refs, texts, orig):
    details = []
    for (wav, row), ref, text, raw in zip(sources, refs, texts, orig, strict=True):
        item = score_row(wav, row, text, FOLD, 0)
        item.update(
            clean_units=len(norm(ref)),
            clean_edits=distance(norm(text), norm(ref)),
            raw_edits=distance(norm(raw), norm(ref)),
            changed=norm(text) != norm(raw),
            original_hit=contains(FOLD(raw), row["target"]),
            extra_vocab=any(
                contains(FOLD(text), t) and not contains(FOLD(row["ref"]), t) for t in VOCAB.split(", ")
            ),
        )
        if row["split"] == "check":
            item["kept"] = keywords(text, row)
            item["original_kept"] = keywords(raw, row)
        details.append(item)
    result = summary(details)
    for split in ("meeting", "check"):
        group = [x for x in details if x["split"] == split]
        result[split].update(
            clean_edits=sum(x["clean_edits"] for x in group),
            clean_units=sum(x["clean_units"] for x in group),
            changed=sum(x["changed"] for x in group),
            exact=sum(x["clean_edits"] == 0 for x in group),
            better_equal_worse=paired([x["raw_edits"] for x in group], [x["clean_edits"] for x in group]),
        )
        if split == "meeting":
            result[split]["diff_by_session"] = [
                sum(x["clean_edits"] - x["raw_edits"] for x in group if x["group"] == g)
                for g in dict.fromkeys(x["group"] for x in group)
            ]
        else:
            result[split].update(
                kept=sum(x["kept"] for x in group),
                fixed=[i for i, x in enumerate(group) if x["kept"] and not x["original_kept"]],
                lost=[i for i, x in enumerate(group) if not x["kept"] and x["original_kept"]],
            )
    tech = [x for x in details if x["split"] in ("seen", "new")]
    result["terms"] = {
        "by_group": [
            sum(x["hit"] for x in tech if x["group"] == g) for g in ("english", "engineering", "name")
        ],
        "fixed": sum(x["hit"] and not x["original_hit"] for x in tech),
        "lost": sum(not x["hit"] and x["original_hit"] for x in tech),
        "wrong_term": sum(x["extra_vocab"] for x in tech),
    }
    result["omitted_numbers"] = [
        i
        for i, ((_, row), raw, text) in enumerate(zip(sources, orig, texts, strict=True))
        if (matched_numbers(raw) & matched_numbers(row["ref"])) - matched_numbers(text)
    ]
    return result


def replay(baseline, models):
    params = {"drafts": baseline, "terms": VOCAB.split(", "), "proposals": [None, *models.values()]}
    checked = json.loads(
        subprocess.check_output(
            ["bun", Path(__file__).with_name("polish_terms.ts")],
            input=json.dumps(params, ensure_ascii=False).encode(),
        )
    )
    return dict(zip(["glossary", *models.keys()], checked, strict=True))


def read_output(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def main(args):
    sources = corpus(args.root)
    refs = reference(sources)
    raw = load_baseline(args.raw, sources)
    baseline = [r["text"] for r in raw]
    results = {
        arm: score(sources, refs, texts, baseline)
        for arm, texts in [("raw", baseline), ("repeats", mac_repeats(baseline))]
    }
    models = {}
    for arm in ARMS:
        output = read_output(args.output / (arm + ".jsonl"))
        assert all(
            r["arm"] == arm and r["source"] == s["source"] and r["i"] == s["i"]
            for r, s in zip(output, raw, strict=True)
        )
        models[arm] = [x["text"] for x in output]
        results[arm] = score(sources, refs, models[arm], baseline)
        results[arm]["invalid"] = [r["i"] for r in output if not r["text"] or r["stop"] != "stop"]
    results["reviewed"] = {
        key: score(sources, refs, texts, baseline)
        for key, texts in replay(baseline, {k: models[k] for k in ("context", "both")}).items()
    }
    intact = read_output(args.output / "intact.jsonl")
    cases = [(i, r) for i, (_, r) in enumerate(sources) if r["split"] == "check"]
    assert all(i == x["i"] and keywords(r["ref"], r) for (i, r), x in zip(cases, intact, strict=True))
    results["intact"] = {
        "lost": [j for j, ((_, r), x) in enumerate(zip(cases, intact)) if not keywords(x["text"], r)],
        "exact": sum(norm(x["text"]) == norm(r["clean"]) for (_, r), x in zip(cases, intact)),
    }
    print(json.dumps(results, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "raw", "output"):
        p.add_argument(key, type=Path)
    main(p.parse_args())
