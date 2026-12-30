"""Tests for the transcript comparison tool using synthetic text only."""

import json
import importlib.util
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
import runpy


module = runpy.run_path(str(Path(__file__).with_name("evaluate.py")))
comparison = runpy.run_path(str(Path(__file__).with_name("compare.py")))


class EvaluateTests(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec("cn2an") and importlib.util.find_spec("opencc"), "optional spelling fold")
    def test_spelling_fold_preserves_a_wrong_number(self):
        fold = module["chinese_spelling_fold"]()
        self.assertEqual(fold("二〇一一年八月，開放十五米"), fold("2011年8月，开放15米"))
        self.assertNotEqual(fold("五十米"), fold("十五米"))

    @unittest.skipUnless(importlib.util.find_spec("cn2an") and importlib.util.find_spec("opencc"), "optional spelling fold")
    def test_spelling_fold_keeps_an_unsupported_number_and_continues(self):
        import cn2an

        convert = cn2an.cn2an

        def convert_numbers(text, mode):
            if text == "一亿二":
                raise KeyError(10000000)  # cn2an 0.5.24 has no shorthand unit for this input.
            return convert(text, mode)

        fold = module["chinese_spelling_fold"]()
        with patch.object(cn2an, "cn2an", side_effect=convert_numbers):
            self.assertEqual(fold("一億二，另外十五米"), "一亿二，另外15米")

    def test_normalize_removes_punctuation_and_casefolds(self):
        self.assertEqual(module["normalize"]("你好， World！\nＡBC"), "你好worldabc")
        self.assertEqual(module["normalize"]("ABC", case_sensitive=True), "ABC")
        self.assertEqual(module["normalize"]("hello,   world", keep_whitespace=True), "hello world")

    def test_distance_handles_empty_and_reversed_lengths(self):
        self.assertEqual(module["distance"]([], []), 0)
        self.assertEqual(module["distance"]("中文", "中"), 1)
        self.assertEqual(module["distance"]("a", "abcd"), 3)

    def test_evaluate_aggregates_weighted_error_and_timing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            references = root / "references"
            hypotheses = root / "hypotheses"
            references.mkdir()
            hypotheses.mkdir()
            (references / "b.txt").write_text("甲乙", encoding="utf-8")
            (hypotheses / "b.txt").write_text("甲", encoding="utf-8")
            (references / "a.txt").write_text("今天晴天", encoding="utf-8")
            (hypotheses / "a.txt").write_text("今天阴天", encoding="utf-8")
            timing = root / "timing.json"
            timing.write_text(json.dumps({
                "a": {"audio_seconds": 10, "processing_seconds": 2},
                "b": {"audio_seconds": 5, "processing_seconds": 1},
            }), encoding="utf-8")
            result = module["evaluate"](
                references,
                hypotheses,
                candidate="fixture",
                engine=None,
                model=None,
                platform=None,
                unit="cer",
                case_sensitive=False,
                timing_path=timing,
            )
            self.assertEqual(result["aggregate"]["reference_units"], 6)
            self.assertEqual(result["aggregate"]["edit_distance"], 2)
            self.assertAlmostEqual(result["aggregate"]["error_rate"], 2 / 6)
            self.assertAlmostEqual(result["aggregate"]["rtf"], 3 / 15)
            self.assertEqual([row["sample"] for row in result["files"]], ["a", "b"])

    def test_wer_keeps_word_boundaries(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            references = root / "references"
            hypotheses = root / "hypotheses"
            references.mkdir()
            hypotheses.mkdir()
            (references / "sample.txt").write_text("hello world", encoding="utf-8")
            (hypotheses / "sample.txt").write_text("hello there", encoding="utf-8")
            result = module["evaluate"](
                references,
                hypotheses,
                candidate="fixture",
                engine=None,
                model=None,
                platform=None,
                unit="wer",
                case_sensitive=False,
                timing_path=None,
            )
            self.assertEqual(result["aggregate"]["reference_units"], 2)
            self.assertEqual(result["aggregate"]["edit_distance"], 1)

    def test_mismatched_samples_fail_without_writing_text(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            references = root / "references"
            hypotheses = root / "hypotheses"
            references.mkdir()
            hypotheses.mkdir()
            (references / "sample.txt").write_text("private reference", encoding="utf-8")
            (hypotheses / "other.txt").write_text("private hypothesis", encoding="utf-8")
            with self.assertRaises(module["EvaluationError"]):
                module["evaluate"](
                    references,
                    hypotheses,
                    candidate="fixture",
                    engine=None,
                    model=None,
                    platform=None,
                    unit="cer",
                    case_sensitive=False,
                    timing_path=None,
                )

    def test_compare_prioritizes_error_rate_then_rtf(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            common = {
                "schema_version": 1,
                "unit": "cer",
                "reference_sha256": "fixture",
                "files": [{"sample": "a"}],
            }
            slower_better = root / "slower-better.json"
            slower_better.write_text(json.dumps({
                **common,
                "candidate": "better",
                "aggregate": {"samples": 1, "error_rate": 0.1, "rtf": 0.4},
            }), encoding="utf-8")
            faster_worse = root / "faster-worse.json"
            faster_worse.write_text(json.dumps({
                **common,
                "candidate": "faster",
                "aggregate": {"samples": 1, "error_rate": 0.2, "rtf": 0.1},
            }), encoding="utf-8")
            result = comparison["compare"]([faster_worse, slower_better])
            self.assertEqual(result["ranking"][0]["candidate"], "better")
            self.assertEqual(result["selection_rule"], "error_rate_then_rtf")
            # Identical sample IDs can refer to a corrected reference or a noise-added audio variant.
            original = json.loads(faster_worse.read_text())
            for different_input in ({"reference_sha256": "corrected"}, {"audio_set_sha256": "noisy"},
                                    {"case_sensitive": True}, {"fold_chinese": True}):
                faster_worse.write_text(json.dumps({**original, **different_input}), encoding="utf-8")
                with self.assertRaises(comparison["ComparisonError"]):
                    comparison["compare"]([faster_worse, slower_better])


if __name__ == "__main__":
    unittest.main()
