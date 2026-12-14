#!/usr/bin/env python3
"""Rank ASR evaluation JSON files without printing transcript text."""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any


class ComparisonError(ValueError):
    """Raised when result files cannot be compared fairly."""


def read_result(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ComparisonError(f"invalid result file: {path}") from error
    if not isinstance(value, dict) or value.get("schema_version") != 1:
        raise ComparisonError(f"unsupported result file: {path}")
    if not isinstance(value.get("candidate"), str) or not isinstance(value.get("unit"), str):
        raise ComparisonError(f"result metadata is incomplete: {path}")
    aggregate = value.get("aggregate")
    files = value.get("files")
    if not isinstance(aggregate, dict) or not isinstance(files, list) or not files:
        raise ComparisonError(f"result metrics are incomplete: {path}")
    if aggregate.get("samples") != len(files) or not isinstance(value.get("reference_sha256"), str):
        raise ComparisonError(f"reference identity or sample count missing: {path}")
    samples = tuple(row.get("sample") for row in files if isinstance(row, dict))
    if len(samples) != len(files) or any(not isinstance(sample, str) for sample in samples):
        raise ComparisonError(f"result sample list is invalid: {path}")
    rate = aggregate.get("error_rate")
    if type(rate) not in (int, float) or not math.isfinite(rate) or rate < 0:
        raise ComparisonError(f"result error rate is invalid: {path}")
    rtf = aggregate.get("rtf")
    if rtf is not None and (not isinstance(rtf, (int, float)) or not math.isfinite(rtf) or rtf < 0):
        raise ComparisonError(f"result RTF is invalid: {path}")
    value["_samples"] = samples
    return value


def compare(paths: list[Path]) -> dict[str, Any]:
    if len(paths) < 2:
        raise ComparisonError("at least two result files are required")
    results = [read_result(path) for path in paths]
    first = results[0]
    unit = first["unit"]
    samples = first["_samples"]
    for result in results[1:]:
        if (result["unit"] != unit or result.get("case_sensitive") != first.get("case_sensitive") or
                result.get("fold_chinese", False) != first.get("fold_chinese", False)):
            raise ComparisonError("result files use different scoring rules")
        if result["_samples"] != samples:
            raise ComparisonError("result files use different sample sets")
        if result["reference_sha256"] != first["reference_sha256"] or result.get("audio_set_sha256") != first.get("audio_set_sha256"):
            raise ComparisonError("reference text or input audio differs across results")
    ranking = []
    for result in results:
        aggregate = result["aggregate"]
        rate = aggregate.get("error_rate")
        rtf = aggregate.get("rtf")
        ranking.append({
            "candidate": result["candidate"],
            "engine": result.get("engine"),
            "model": result.get("model"),
            "platform": result.get("platform"),
            "samples": aggregate["samples"],
            "error_rate": rate,
            "rtf": rtf,
        })
    ranking.sort(key=lambda row: (
        row["error_rate"] is None,
        row["error_rate"] if row["error_rate"] is not None else math.inf,
        row["rtf"] if row["rtf"] is not None else math.inf,
        row["candidate"],
    ))
    return {
        "schema_version": 1,
        "unit": unit,
        "samples": list(samples),
        "ranking": ranking,
        "selection_rule": "error_rate_then_rtf",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path, nargs="+")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = compare(args.results)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        first = result["ranking"][0]
        rate = first["error_rate"]
        print(f"ranked first by {result['selection_rule']}: {first['candidate']} ({rate:.2%})" if rate is not None else f"ranked first by {result['selection_rule']}: {first['candidate']}")
        return 0
    except (OSError, ComparisonError) as error:
        print(f"comparison failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
