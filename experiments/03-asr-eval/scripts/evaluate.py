#!/usr/bin/env python3
"""Compare ASR hypotheses without printing or storing transcript text in reports."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any, Iterable


class EvaluationError(ValueError):
    """Raised when an evaluation input is incomplete or invalid."""


def normalize(text: str, *, case_sensitive: bool = False, keep_whitespace: bool = False) -> str:
    """Normalize text for a comparison while keeping all non-punctuation content."""
    text = unicodedata.normalize("NFKC", text)
    if not case_sensitive:
        text = text.casefold()
    output = []
    for char in text:
        if char.isspace():
            if keep_whitespace:
                output.append(" ")
        elif not unicodedata.category(char).startswith("P"):
            output.append(char)
    result = "".join(output)
    return " ".join(result.split()) if keep_whitespace else result


def tokens(text: str, unit: str) -> list[str]:
    if unit == "cer":
        return list(text)
    if unit == "wer":
        return text.split()
    raise EvaluationError(f"unsupported unit: {unit}")


def chinese_spelling_fold():
    """Secondary CER only: common script and integer spellings, with no phonetic matching."""
    try:
        import cn2an
        from opencc import OpenCC
    except ImportError as error:
        raise EvaluationError("Chinese spelling comparison requires cn2an and opencc-python-reimplemented") from error
    converter = OpenCC("t2s")
    integers = re.compile("[零〇一二两三四五六七八九十百千万亿]+")

    def integer(match):
        token = match.group()
        try:
            return str(cn2an.cn2an(token.replace("〇", "零"), "normal"))
        except (ValueError, KeyError):
            # cn2an may fail its unit lookup for abbreviated or partial numbers.
            return token

    return lambda value: integers.sub(integer, converter.convert(value))


def distance(reference: Iterable[str], hypothesis: Iterable[str]) -> int:
    """Return Levenshtein distance using O(min(n, m)) memory."""
    left, right = list(reference), list(hypothesis)
    if len(left) < len(right):
        left, right = right, left
    previous = list(range(len(right) + 1))
    for i, left_token in enumerate(left, 1):
        current = [i]
        for j, right_token in enumerate(right, 1):
            current.append(min(
                current[-1] + 1,
                previous[j] + 1,
                previous[j - 1] + (left_token != right_token),
            ))
        previous = current
    return previous[-1]


def read_text_files(directory: Path) -> dict[str, str]:
    if not directory.is_dir():
        raise EvaluationError(f"directory does not exist: {directory}")
    files = sorted(directory.glob("*.txt"))
    if not files:
        raise EvaluationError(f"directory has no .txt files: {directory}")
    result: dict[str, str] = {}
    for path in files:
        if path.stem in result:
            raise EvaluationError(f"duplicate sample: {path.stem}")
        result[path.stem] = path.read_text(encoding="utf-8")
    return result


def read_timing(path: Path | None) -> dict[str, dict[str, Any]]:
    if path is None:
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise EvaluationError(f"invalid timing file: {path}") from error
    if not isinstance(raw, dict):
        raise EvaluationError("timing file must be a JSON object")
    result = {}
    for sample, value in raw.items():
        if not isinstance(sample, str) or not isinstance(value, dict):
            raise EvaluationError("timing entries must be objects keyed by sample stem")
        audio = value.get("audio_seconds")
        processing = value.get("processing_seconds")
        if type(audio) not in (int, float) or type(processing) not in (int, float):
            raise EvaluationError(f"timing entry is incomplete: {sample}")
        if not math.isfinite(audio) or not math.isfinite(processing) or audio <= 0 or processing < 0:
            raise EvaluationError(f"timing entry has invalid values: {sample}")
        result[sample] = {"audio_seconds": float(audio), "processing_seconds": float(processing)}
        if "peak_rss_bytes" in value:
            rss = value["peak_rss_bytes"]
            if type(rss) is not int or rss <= 0:
                raise EvaluationError(f"invalid peak RSS: {sample}")
            result[sample]["peak_rss_bytes"] = rss
        if "wav_sha256" in value:
            digest = value["wav_sha256"]
            if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise EvaluationError(f"invalid WAV digest: {sample}")
            result[sample]["wav_sha256"] = digest
    return result


def evaluate(
    references_dir: Path,
    hypotheses_dir: Path,
    *,
    candidate: str,
    engine: str | None,
    model: str | None,
    platform: str | None,
    unit: str,
    case_sensitive: bool,
    timing_path: Path | None,
    fold_chinese: bool = False,
) -> dict[str, Any]:
    references = read_text_files(references_dir)
    hypotheses = read_text_files(hypotheses_dir)
    missing = sorted(set(references) - set(hypotheses))
    extra = sorted(set(hypotheses) - set(references))
    if missing or extra:
        parts = []
        if missing:
            parts.append(f"missing hypotheses: {', '.join(missing)}")
        if extra:
            parts.append(f"unknown hypotheses: {', '.join(extra)}")
        raise EvaluationError("; ".join(parts))
    timing = read_timing(timing_path)
    if timing_path is not None and timing.keys() != references.keys():
        raise EvaluationError("timing and references must cover exactly the same samples")

    rows: list[dict[str, Any]] = []
    total_units = 0
    total_errors = 0
    total_audio = 0.0
    total_processing = 0.0
    spelling = chinese_spelling_fold() if fold_chinese else None
    for sample in sorted(references):
        keep_whitespace = unit == "wer"
        ref, hyp = references[sample], hypotheses[sample]
        if spelling:
            ref, hyp = spelling(ref), spelling(hyp)
        reference = normalize(ref, case_sensitive=case_sensitive, keep_whitespace=keep_whitespace)
        hypothesis = normalize(hyp, case_sensitive=case_sensitive, keep_whitespace=keep_whitespace)
        reference_tokens = tokens(reference, unit)
        hypothesis_tokens = tokens(hypothesis, unit)
        errors = distance(reference_tokens, hypothesis_tokens)
        total_units += len(reference_tokens)
        total_errors += errors
        row: dict[str, Any] = {
            "sample": sample,
            "reference_units": len(reference_tokens),
            "hypothesis_units": len(hypothesis_tokens),
            "edit_distance": errors,
            "error_rate": errors / len(reference_tokens) if reference_tokens else None,
        }
        if timing_entry := timing.get(sample):
            audio = timing_entry["audio_seconds"]
            processing = timing_entry["processing_seconds"]
            total_audio += audio
            total_processing += processing
            row.update({
                "audio_seconds": audio,
                "processing_seconds": processing,
                "rtf": processing / audio,
            })
            if "peak_rss_bytes" in timing_entry:
                row["peak_rss_bytes"] = timing_entry["peak_rss_bytes"]
        rows.append(row)

    aggregate: dict[str, Any] = {
        "samples": len(rows),
        "reference_units": total_units,
        "hypothesis_units": sum(row["hypothesis_units"] for row in rows),
        "edit_distance": total_errors,
        "error_rate": total_errors / total_units if total_units else None,
    }
    if timing:
        aggregate.update({
            "audio_seconds": total_audio,
            "processing_seconds": total_processing,
            "rtf": total_processing / total_audio,
        })
        if all("peak_rss_bytes" in row for row in rows):
            aggregate["peak_rss_bytes"] = max(row["peak_rss_bytes"] for row in rows)
    def fingerprint(values):
        return hashlib.sha256(json.dumps(values, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
    audio_hashes = {sample: row["wav_sha256"] for sample, row in timing.items() if "wav_sha256" in row}
    return {
        "schema_version": 1,
        "candidate": candidate,
        "engine": engine,
        "model": model,
        "platform": platform,
        "unit": unit,
        "case_sensitive": case_sensitive,
        "fold_chinese": fold_chinese,
        "reference_sha256": fingerprint(references),
        "audio_set_sha256": fingerprint(audio_hashes) if len(audio_hashes) == len(rows) else None,
        "aggregate": aggregate,
        "files": rows,
    }


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--references", type=Path, required=True)
    result.add_argument("--hypotheses", type=Path, required=True)
    result.add_argument("--timing", type=Path)
    result.add_argument("--candidate", required=True)
    result.add_argument("--engine")
    result.add_argument("--model")
    result.add_argument("--platform")
    result.add_argument("--unit", choices=("cer", "wer"), default="cer")
    result.add_argument("--case-sensitive", action="store_true")
    result.add_argument("--fold-chinese", action="store_true", help="secondary score with simplified script and canonical integer spellings")
    result.add_argument("--output", type=Path, required=True)
    return result


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        result = evaluate(
            args.references,
            args.hypotheses,
            candidate=args.candidate,
            engine=args.engine,
            model=args.model,
            platform=args.platform,
            unit=args.unit,
            case_sensitive=args.case_sensitive,
            timing_path=args.timing,
            fold_chinese=args.fold_chinese,
        )
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        aggregate = result["aggregate"]
        rate = aggregate["error_rate"]
        summary = f"{args.candidate}: {aggregate['samples']} samples, {args.unit.upper()} {rate:.2%}" if rate is not None else f"{args.candidate}: no reference units"
        if "rtf" in aggregate:
            summary += f", RTF {aggregate['rtf']:.4f}"
        print(summary)
        return 0
    except (OSError, EvaluationError) as error:
        print(f"evaluation failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
