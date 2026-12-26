"""Check a locally built Tacit.app or .xcarchive before installation or export."""
import argparse
import datetime
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys


def require(ok, message):
    if not ok:
        raise ValueError(message)


def run(*args):
    result = subprocess.run(args, capture_output=True)
    require(result.returncode == 0, f"{args[0]} failed. Check the app, signature and embedded profile.")
    return result.stdout


def signed_bundle(path):
    if path.suffix == ".xcarchive":
        path = path / "Products/Applications/Tacit.app"
    require(path.is_dir() and path.suffix == ".app", "Expected a signed Tacit.app or .xcarchive.")
    run("codesign", "--verify", "--deep", "--strict", str(path))
    info = plistlib.loads((path / "Info.plist").read_bytes())
    ent = plistlib.loads(run("codesign", "-d", "--entitlements", ":-", str(path)))
    return path, info, ent


def check_resources(app, info):
    require(info["DTPlatformName"] == "iphoneos", "Expected a device build.")
    require(info["CFBundleIdentifier"] == "top.jinso.tacit.ios", "Unexpected app identifier.")
    require(info.get("UIBackgroundModes") == ["audio"], "Review background modes.")
    require(info.get("CFBundleIcons", {}).get("CFBundlePrimaryIcon"), "Missing app icon.")
    require(not info.get("NSAppTransportSecurity", {}).get("NSAllowsArbitraryLoads"),
            "Unrestricted network loads enabled.")
    strings = [info]
    for language in ("zh-Hans", "en"):
        path = app / (language + ".lproj") / "InfoPlist.strings"
        strings.append(plistlib.loads(run("plutil", "-convert", "xml1", "-o", "-", str(path))))
    for key in ("NSMicrophoneUsageDescription", "NSLocalNetworkUsageDescription", "NSCameraUsageDescription"):
        require(all(s.get(key, "").strip() for s in strings), "Missing localized " + key)
    manifest = plistlib.loads((app / "PrivacyInfo.xcprivacy").read_bytes())
    require(manifest.get("NSPrivacyTracking") is False and not manifest.get("NSPrivacyTrackingDomains"),
            "Review tracking disclosure.")
    reasons = {entry["NSPrivacyAccessedAPIType"]: set(entry["NSPrivacyAccessedAPITypeReasons"])
               for entry in manifest["NSPrivacyAccessedAPITypes"]}
    for category, expected in [("UserDefaults", {"CA92.1"}), ("FileTimestamp", {"C617.1", "3B52.1"}),
                               ("SystemBootTime", {"35F9.1"})]:
        require(expected <= reasons.get("NSPrivacyAccessedAPICategory" + category, set()),
                "Missing privacy reason for " + category)
    for file in app.rglob("*"):
        require(file.name not in {"Speech", "LocalAudio", "XCTest.framework", "__preview.dylib"} and
                not file.name.endswith((".xctest", ".wav", ".onnx", ".sqlite", ".debug.dylib")),
                "Found test code, debug libraries, a model or personal data in the app.")
    models = json.loads((app / "SpeechModels.json").read_bytes())
    pinned = json.loads((Path(__file__).parent / "Tacit/SpeechModels.json").read_bytes())
    require(models == pinned and any(not item["optional"] for item in models), "Mismatched model catalog.")
    for item in models:
        require(item["bytes"] > 0 and re.fullmatch("[a-f0-9]{64}", item["sha256"]) and
                item["urls"] and all(url.startswith("https://") for url in item["urls"]),
                "Incomplete model metadata.")
    return sum(item["bytes"] for item in models)


def check_profile(info, ent, profile, channel):
    flags = profile["Entitlements"]
    require(profile["ExpirationDate"] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None),
            "Expired provisioning profile.")
    identity = ent["application-identifier"]
    require(identity in [prefix + "." + info["CFBundleIdentifier"] for prefix in profile["ApplicationIdentifierPrefix"]]
            and flags["application-identifier"] == identity, "Profile and signed app identifiers differ.")
    require(ent["com.apple.developer.team-identifier"] in profile["TeamIdentifier"], "Team differs from profile.")
    if channel == "app-store":
        require(not flags.get("get-task-allow") and not ent.get("get-task-allow") and
                "ProvisionedDevices" not in profile and not profile.get("ProvisionsAllDevices") and
                flags.get("beta-reports-active") is True,
                "Not an App Store distribution signature. Export with an App Store profile and check the exported app.")
    else:
        require(flags.get("get-task-allow") and ent.get("get-task-allow") and profile.get("ProvisionedDevices"),
                "Expected a development build provisioned for a device.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--channel", choices=("development", "app-store"), required=True)
    parser.add_argument("--previous", type=Path, help="Check identity and build order against the last installed app.")
    args = parser.parse_args()
    app, info, ent = signed_bundle(args.bundle)
    download = check_resources(app, info)
    profile = plistlib.loads(run("security", "cms", "-D", "-i", str(app / "embedded.mobileprovision")))
    check_profile(info, ent, profile, args.channel)
    if args.previous:
        _, old_info, old_ent = signed_bundle(args.previous)
        require(old_info["CFBundleIdentifier"] == info["CFBundleIdentifier"] and
                all(ent.get(k) == old_ent.get(k) for k in
                    ("application-identifier", "com.apple.developer.team-identifier", "keychain-access-groups")),
                "Upgrade would change app or keychain identity.")
        require(int(old_info["CFBundleVersion"]) < int(info["CFBundleVersion"]), "Increase the build number.")
    print(f'Tacit {info["CFBundleShortVersionString"]} ({info["CFBundleVersion"]}), {args.channel}, '
          f'profile expires {profile["ExpirationDate"]} UTC, model download {download} bytes.')
    print("Local preflight passed. No upload or server-side App Store validation was performed.")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, ValueError, OSError, plistlib.InvalidFileException) as error:
        sys.exit(f"Preflight failed. {error}")
