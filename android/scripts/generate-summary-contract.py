"""Generate the Android summary contract from the JSON that the Hub imports."""

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "hub/src/distill/prompts/conversation-summary.json"
TARGET = ROOT / "android/app/src/main/java/top/jinso/tacit/summary/SummaryContract.generated.kt"
COMMAND = "python3 android/scripts/generate-summary-contract.py"
KOTLIN_ESCAPES = str.maketrans({
    **{chr(i): rf"\u{i:04x}" for i in range(32)},
    "\\": r"\\", '"': r'\"', "$": r"\$", "\n": r"\n", "\t": r"\t", "\r": r"\r",
})


def kotlin_string(value: str) -> str:
    return f'"{value.translate(KOTLIN_ESCAPES)}"'


def render(contract: dict) -> str:
    rules = contract["rules"]
    lines = [
        f"// Generated from {SOURCE}. Regenerate with {COMMAND}.",
        "package top.jinso.tacit.summary",
        "",
        "internal object SummaryRules {",
        f'    const val GAP_MS = {rules["gapMs"]}L',
        f'    const val MIN_CHARS = {rules["minSpeechUnits"]}',
        f'    const val WINDOW_MS = {rules["windowMs"]}L',
        f'    const val PER_ROUND = {rules["perRound"]}',
        f'    const val TRANSCRIPT_CHARS = {rules["transcriptChars"]}',
        f'    const val MAX_CHUNKS = {rules["maxChunks"]}',
        f'    const val MAX_SENTENCES = {rules["maxSentences"]}',
        f'    val POINT_LIMIT_THRESHOLDS = listOf({", ".join(map(str, rules["pointLimitThresholds"]))})',
        f'    const val MAX_POINTS = {contract["zh"]["schema"]["properties"]["points"]["maxItems"]}',
        f'    const val MAX_POINT_SOURCES = {rules["maxPointSources"]}',
        f'    const val MAX_NAME_SPELLINGS = {rules["maxNameSpellings"]}',
        f'    const val MAX_NAME_LENGTH = {contract["nameSpellingsSchema"]["items"]["properties"]["term"]["maxLength"]}',
        f'    const val CONSECUTIVE_SERVICE_FAILURES = {rules["consecutiveServiceFailures"]}',
        f'    const val ENGLISH_TITLE_WORDS = {rules["englishTitleWords"]}',
        f'    const val ENGLISH_SUMMARY_WORDS = {rules["englishSummaryWords"]}',
        f'    val FAILURE_BACKOFF_HOURS = listOf({", ".join(map(str, rules["failureBackoffHours"]))})',
        f'    const val SENTENCE_END_PATTERN = {kotlin_string(contract["sentenceEndPattern"])}',
        f'    val SENTENCE_ABBREVIATIONS = listOf({", ".join(map(kotlin_string, contract["sentenceAbbreviations"]))})',
        f'    val CONTINUATION_ABBREVIATIONS = listOf({", ".join(map(kotlin_string, contract["continuationAbbreviations"]))})',
        f'    const val ABBREVIATION_CONTINUATION_PATTERN = {kotlin_string(contract["abbreviationContinuationPattern"])}',
        f'    const val WORD_PATTERN = {kotlin_string(contract["wordPattern"])}',
        "}",
        "",
        "internal object SummaryContract {",
        f'    const val LINE_DIGITS = {kotlin_string(contract["lineDigits"])}',
        "",
        "    // Valid names exclude quotes, backslashes and control characters. Keep Unicode unescaped as in JSON.stringify.",
        "    fun knownTerms(instruction: String, terms: List<String>): String {",
        '        if (terms.isEmpty()) return ""',
        r'        val json = terms.joinToString(",", "[", "]") { "\"$it\"" }',
        '        return "\\n\\n$instruction\\n$json\\n"',
        "    }",
        "",
    ]
    for lang in ("zh", "en"):
        prompt = contract[lang]["systemLines"]
        system = " +\n        ".join(
            kotlin_string(line + ("\n" if i < len(prompt) - 1 else ""))
            for i, line in enumerate(prompt)
        )
        base_schema = contract[lang]["schema"]
        schema = json.dumps(base_schema, ensure_ascii=False, separators=(",", ":"))
        spelling_schema = json.dumps({
            **base_schema,
            "required": [*base_schema["required"], "name_spellings"],
            "properties": {**base_schema["properties"], "name_spellings": contract["nameSpellingsSchema"]},
        }, ensure_ascii=False, separators=(",", ":"))
        lines += [
            f"    const val SYSTEM_{lang.upper()} =\n        {system}",
            f"    const val SCHEMA_{lang.upper()} = {kotlin_string(schema)}",
            f"    const val SPELLING_SCHEMA_{lang.upper()} = {kotlin_string(spelling_schema)}",
        ]
        for key, name in (
            ("pointLimitInstruction", "POINT_LIMIT_INSTRUCTION"),
            ("knownTermsInstruction", "KNOWN_TERMS_INSTRUCTION"),
            ("nameSpellingsInstruction", "NAME_SPELLINGS_INSTRUCTION"),
            ("chunkInstruction", "CHUNK_INSTRUCTION"),
            ("omissionNotice", "OMISSION_NOTICE"),
            ("mergeInstruction", "MERGE_INSTRUCTION"),
            ("retryInstruction", "RETRY_INSTRUCTION"),
            ("invalidJson", "INVALID_JSON"),
            ("invalidFormat", "INVALID_FORMAT"),
            ("truncated", "TRUNCATED"),
        ):
            lines.append(f"    const val {name}_{lang.upper()} = {kotlin_string(contract[lang][key])}")
    return "\n".join([*lines, "}", ""])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    source = render(json.loads((ROOT / SOURCE).read_text(encoding="utf-8"))).encode("utf-8")
    if args.check:
        if not TARGET.is_file() or TARGET.read_bytes() != source:
            parser.exit(1, f"{TARGET.name} is out of date. Run {COMMAND}.\n")
    else:
        TARGET.write_bytes(source)


if __name__ == "__main__":
    main()
