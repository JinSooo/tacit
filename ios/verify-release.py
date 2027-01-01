"""Check a locally built Tacit.app or .xcarchive before installation or export."""
import argparse
import datetime
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys


OFFICIAL_BUNDLE_ID = "top.jinso.tacit.ios"
APP_GROUPS = "com.apple.security.application-groups"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def run(*args):
    result = subprocess.run(args, capture_output=True)
    require(result.returncode == 0, f"{args[0]} failed. Check the app, signature and embedded profile.")
    return result.stdout


def signed_bundle(path, *, extension=False):
    if path.suffix == ".xcarchive":
        path = path / "Products/Applications/Tacit.app"
    if extension:
        require(path.is_dir() and not path.is_symlink() and path.suffix == ".appex", "Missing Tacit share extension.")
    else:
        require(path.is_dir() and path.suffix == ".app", "Expected a signed Tacit.app or .xcarchive.")
    run("codesign", "--verify", "--deep", "--strict", str(path))
    info = plistlib.loads((path / "Info.plist").read_bytes())
    ent = plistlib.loads(run("codesign", "-d", "--entitlements", "-", "--xml", str(path)))
    return path, info, ent


def companion(app, *, required=True):
    candidates = list((app / "Watch").glob("*.app"))
    if not candidates and not required:
        return None
    require(len(candidates) == 1 and candidates[0].is_dir() and not candidates[0].is_symlink(),
            "Expected exactly one embedded Apple Watch app.")
    return candidates[0]


def check_app_resources(app, info, usage_keys, privacy_reasons):
    require(info.get("UIBackgroundModes") == ["audio"], "Review background modes.")
    require(info.get("CFBundleIcons", {}).get("CFBundlePrimaryIcon"), "Missing app icon.")
    require(not info.get("NSAppTransportSecurity", {}).get("NSAllowsArbitraryLoads"),
            "Unrestricted network loads enabled.")
    strings = [info]
    for language in ("zh-Hans", "en"):
        path = app / (language + ".lproj") / "InfoPlist.strings"
        strings.append(plistlib.loads(run("plutil", "-convert", "xml1", "-o", "-", str(path))))
    for key in usage_keys:
        require(all(isinstance(s.get(key), str) and s[key].strip() for s in strings), "Missing localized " + key)
    check_privacy(app, privacy_reasons)


def check_privacy(app, privacy_reasons):
    manifest = plistlib.loads((app / "PrivacyInfo.xcprivacy").read_bytes())
    require(manifest.get("NSPrivacyTracking") is False and manifest.get("NSPrivacyTrackingDomains", []) == [],
            "Review tracking disclosure.")
    require(manifest.get("NSPrivacyCollectedDataTypes", []) == [], "Review data collection disclosure.")
    entries = manifest.get("NSPrivacyAccessedAPITypes")
    message = f"Review required reason APIs in {app.name} privacy manifest."
    require(isinstance(entries, list) and len(entries) == len(privacy_reasons), message)
    declared = {}
    for entry in entries:
        require(isinstance(entry, dict), message)
        key = entry.get("NSPrivacyAccessedAPIType")
        reasons = entry.get("NSPrivacyAccessedAPITypeReasons")
        require(isinstance(key, str) and isinstance(reasons, list) and
                all(isinstance(reason, str) for reason in reasons), message)
        declared[key] = set(reasons)
    for category, expected in privacy_reasons.items():
        require(declared.get("NSPrivacyAccessedAPICategory" + category) == expected,
                f"Review {app.name} privacy reasons for {category}.")


def check_watch_resources(watch, parent):
    info = plistlib.loads((watch / "Info.plist").read_bytes())
    require(info.get("DTPlatformName") == "watchos" and info.get("WKApplication") is True
            and info.get("WKRunsIndependentlyOfCompanionApp") is True,
            "Expected a standalone-capable watchOS device build.")
    require(info.get("WKCompanionAppBundleIdentifier") == parent["CFBundleIdentifier"]
            and info.get("CFBundleIdentifier") == parent["CFBundleIdentifier"] + ".watchkitapp",
            "Wrong Apple Watch companion or bundle identifier.")
    for field in ("CFBundleShortVersionString", "CFBundleVersion"):
        require(info.get(field) == parent[field], "Apple Watch version differs from iPhone: " + field)
    check_app_resources(watch, info, ("NSMicrophoneUsageDescription", "NSLocalNetworkUsageDescription"), {"DiskSpace": {"E174.1"}})


def check_resources(app, info, *, expected_bundle_id=OFFICIAL_BUNDLE_ID):
    require(info["DTPlatformName"] == "iphoneos", "Expected a device build.")
    require(info["CFBundleIdentifier"] == expected_bundle_id,
            "Unexpected iPhone bundle identifier. Check TACIT_IOS_BUNDLE_ID.")
    check_app_resources(app, info,
                        ("NSMicrophoneUsageDescription", "NSLocalNetworkUsageDescription", "NSCameraUsageDescription"),
                        {"UserDefaults": {"CA92.1"}, "FileTimestamp": {"C617.1", "3B52.1"},
                         "SystemBootTime": {"35F9.1"}})
    check_watch_resources(companion(app), info)
    for file in app.rglob("*"):
        require(file.name not in {"Speech", "LocalAudio", "WatchInbox", "WristAudio", "XCTest.framework", "__preview.dylib"} and
                not file.name.endswith((".xctest", ".wav", ".onnx", ".sqlite", ".sealed", ".debug.dylib")),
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
    team_key = "com.apple.developer.team-identifier"
    team = ent[team_key]
    require(team in profile["TeamIdentifier"] and flags.get(team_key, team) == team, "Team differs from profile.")
    if "TacitMediaGroup" in info:
        group = info["TacitMediaGroup"]
        require(ent.get(APP_GROUPS) == [group] and group in flags.get(APP_GROUPS, []),
                "Share inbox group differs from signature or provisioning profile.")
    if channel == "app-store":
        require(flags.get("get-task-allow", False) is False and ent.get("get-task-allow", False) is False and
                "ProvisionedDevices" not in profile and not profile.get("ProvisionsAllDevices") and
                flags.get("beta-reports-active") is True,
                "Not an App Store distribution signature. Export with an App Store profile and check the exported app.")
    else:
        devices = profile.get("ProvisionedDevices")
        require(flags.get("get-task-allow") is True and ent.get("get-task-allow") is True and
                isinstance(devices, list) and devices and not profile.get("ProvisionsAllDevices"),
                "Expected a development build provisioned for a device.")


def check_upgrade(previous, info, ent):
    old_app, old_info, old_ent = signed_bundle(previous)
    require(old_info["CFBundleIdentifier"] == info["CFBundleIdentifier"] and
            all(ent.get(k) == old_ent.get(k) for k in
                ("application-identifier", "com.apple.developer.team-identifier", "keychain-access-groups")),
            "Upgrade would change app or keychain identity.")
    require(int(old_info["CFBundleVersion"]) < int(info["CFBundleVersion"]), "Increase the build number.")
    return old_app


def check_distribution(app, info, ent, channel):
    profile = plistlib.loads(run("security", "cms", "-D", "-i", str(app / "embedded.mobileprovision")))
    check_profile(info, ent, profile, channel)
    return profile["ExpirationDate"]


def check_pair(app, info, ent, channel, previous):
    expires = check_distribution(app, info, ent, channel)
    watch, watch_info, watch_ent = signed_bundle(companion(app))
    require(ent["com.apple.developer.team-identifier"] == watch_ent["com.apple.developer.team-identifier"],
            "iPhone and Apple Watch are signed by different teams.")
    watch_expires = check_distribution(watch, watch_info, watch_ent, channel)
    extension, shared, share_ent = signed_bundle(app / "PlugIns/TacitShare.appex", extension=True)
    expected = "group." + info["CFBundleIdentifier"] + ".media"
    require(info.get("TacitMediaGroup") == shared.get("TacitMediaGroup") == expected,
            "iPhone and share extension must use the same inbox group.")
    require(shared.get("CFBundleIdentifier") == info["CFBundleIdentifier"] + ".share" and
            shared.get("DTPlatformName") == "iphoneos" and
            shared.get("NSExtension", {}).get("NSExtensionPointIdentifier") == "com.apple.share-services" and
            ent["com.apple.developer.team-identifier"] == share_ent.get("com.apple.developer.team-identifier") and
            all(info[k] == shared.get(k) for k in ("CFBundleShortVersionString", "CFBundleVersion")),
            "Share extension identity, team or version differs from iPhone.")
    check_privacy(extension, {"FileTimestamp": {"C617.1", "3B52.1"}})
    share_expires = check_distribution(extension, shared, share_ent, channel)
    if previous:
        old_app = check_upgrade(previous, info, ent)
        old_watch = companion(old_app, required=False)
        if old_watch:
            check_upgrade(old_watch, watch_info, watch_ent)
    return min(expires, watch_expires, share_expires)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--channel", choices=("development", "app-store"), required=True)
    parser.add_argument("--expected-bundle-id", help="Required for development only. Use the original iPhone bundle ID.")
    parser.add_argument("--previous", type=Path, help="Check identity and build order against the last installed app.")
    args = parser.parse_args()
    expected = OFFICIAL_BUNDLE_ID
    if args.channel == "development":
        if not re.fullmatch(r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", args.expected_bundle_id or ""):
            parser.error("development requires --expected-bundle-id with an explicit iPhone bundle ID.")
        expected = args.expected_bundle_id
    elif args.expected_bundle_id is not None:
        parser.error("app-store uses only the official iPhone bundle ID. Omit --expected-bundle-id.")
    app, info, ent = signed_bundle(args.bundle)
    download = check_resources(app, info, expected_bundle_id=expected)
    expires = check_pair(app, info, ent, args.channel, args.previous)
    print(f'Tacit {info["CFBundleShortVersionString"]} ({info["CFBundleVersion"]}), {args.channel}, '
          f'first iPhone/Watch/share profile expires {expires} UTC, model download {download} bytes.')
    print("Local preflight passed. No upload or server-side App Store validation was performed.")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, ValueError, OSError, plistlib.InvalidFileException) as error:
        sys.exit(f"Preflight failed. {error}")
