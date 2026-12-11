"""Generate the Android Ask contract from the shared Hub registration."""

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "hub/src/ask-contract.json"
TARGET = ROOT / "android/app/src/main/java/top/jinso/tacit/ask/AskContract.generated.kt"
COMMAND = "python3 android/scripts/generate-ask-contract.py"


def render() -> str:
    contract = json.loads((ROOT / SOURCE).read_text(encoding="utf-8"))
    # The Hub inserts its own allowed sources into the same schemas.
    query = contract["querySchema"]
    query["properties"]["source"]["enum"] = ["android.audio", None]
    for key in ("planSchema", "answerSchema"):
        contract[key]["properties"]["queries"]["items"] = query
    del contract["querySchema"]
    payload = json.dumps(contract, ensure_ascii=False, separators=(",", ":"))
    kotlin = json.dumps(payload, ensure_ascii=False).replace("$", r"\$")
    return (
        f"// Generated from {SOURCE}. Regenerate with {COMMAND}.\n"
        "package top.jinso.tacit.ask\n\n"
        f"internal const val ASK_CONTRACT_JSON = {kotlin}\n"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    data = render().encode("utf-8")
    if parser.parse_args().check:
        if not TARGET.is_file() or TARGET.read_bytes() != data:
            parser.exit(1, f"{TARGET.name} is out of date. Run {COMMAND}.\n")
    else:
        TARGET.write_bytes(data)


if __name__ == "__main__":
    main()
