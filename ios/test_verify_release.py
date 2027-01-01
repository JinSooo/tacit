"""Offline preflight fixtures. No certificates, device identities or user files."""
import contextlib
import datetime
import importlib.util
import io
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("preflight", Path(__file__).with_name("verify-release.py"))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


@unittest.skipUnless(sys.platform == "darwin", "Requires Xcode build settings")
class ProjectTests(unittest.TestCase):
    def test_bundle_ids_follow_the_iphone_build_setting(self):
        source = Path(__file__).parent
        for configuration in ("Debug", "Release"):
            for phone_id, overrides in (("top.jinso.tacit.ios", []),
                                        ("org.example.legacy", ["TACIT_IOS_BUNDLE_ID=org.example.legacy"])):
                with self.subTest(configuration=configuration, phone_id=phone_id):
                    output = subprocess.check_output([
                        "xcodebuild", "-project", str(source / "Tacit.xcodeproj"), "-alltargets",
                        "-configuration", configuration, "-disableAutomaticPackageResolution", "-skipPackageUpdates",
                        "CODE_SIGNING_ALLOWED=NO", "CODE_SIGNING_REQUIRED=NO", *overrides, "-showBuildSettings", "-json"
                    ])
                    settings = {row["target"]: row["buildSettings"] for row in json.loads(output)}
                    self.assertEqual(settings["Tacit"]["PRODUCT_BUNDLE_IDENTIFIER"], phone_id)
                    share = settings["TacitShare"]
                    self.assertEqual(share["PRODUCT_BUNDLE_IDENTIFIER"], phone_id + ".share")
                    self.assertEqual(share["APPLICATION_EXTENSION_API_ONLY"], "YES")
                    for target in (settings["Tacit"], share):
                        entitlements = plistlib.loads((source / target["CODE_SIGN_ENTITLEMENTS"]).read_bytes())
                        self.assertEqual(entitlements["com.apple.security.application-groups"],
                                         ["group.$(TACIT_IOS_BUNDLE_ID).media"])
                        info = plistlib.loads((source / target["INFOPLIST_FILE"]).read_bytes())
                        self.assertEqual(info["TacitMediaGroup"].replace("$(TACIT_IOS_BUNDLE_ID)", phone_id),
                                         "group." + phone_id + ".media")
                        for field in ("MARKETING_VERSION", "CURRENT_PROJECT_VERSION"):
                            self.assertEqual(target[field], settings["Tacit"][field])
                    watch = settings["Tacit Watch"]
                    self.assertEqual(watch["PRODUCT_BUNDLE_IDENTIFIER"], phone_id + ".watchkitapp")
                    self.assertEqual(watch["INFOPLIST_EXPAND_BUILD_SETTINGS"], "YES")
                    template = plistlib.loads((source / watch["INFOPLIST_FILE"]).read_bytes())
                    companion = template["WKCompanionAppBundleIdentifier"]
                    self.assertEqual(companion.replace("$(TACIT_IOS_BUNDLE_ID)", watch["TACIT_IOS_BUNDLE_ID"]), phone_id)


class CompanionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.archive = root / "Tacit.xcarchive"
        self.previous_archive = root / "Previous.xcarchive"
        self.phone = self.archive / "Products/Applications/Tacit.app"
        self.previous = self.previous_archive / "Products/Applications/Tacit.app"
        self.watch = self.phone / "Watch/Tacit Watch.app"
        self.share = self.phone / "PlugIns/TacitShare.appex"
        self.share.mkdir(parents=True)
        self.watch.mkdir(parents=True)
        self.previous.mkdir(parents=True)
        self.phone_info = dict(CFBundleVersion="12", CFBundleShortVersionString="1.0",
                               DTPlatformName="iphoneos", UIBackgroundModes=["audio"],
                               NSMicrophoneUsageDescription="Record",
                               CFBundleIcons={"CFBundlePrimaryIcon": {"CFBundleIconName": "AppIcon"}})
        self.info = dict(self.phone_info, WKApplication=True, WKRunsIndependentlyOfCompanionApp=True,
                         NSLocalNetworkUsageDescription="Connect to your computer",
                         DTPlatformName="watchos")
        self.phone_info.update(NSLocalNetworkUsageDescription="Sync", NSCameraUsageDescription="Scan")
        for app, info in ((self.phone, self.phone_info), (self.watch, self.info)):
            for lang in ("en", "zh-Hans"):
                local = app / (lang + ".lproj")
                local.mkdir()
                strings = {k: v for k, v in info.items() if k.endswith("UsageDescription")}
                (local / "InfoPlist.strings").write_bytes(plistlib.dumps(strings))
        source = Path(__file__).parent
        for name in ("SpeechModels.json", "PrivacyInfo.xcprivacy"):
            (self.phone / name).write_bytes((source / "Tacit" / name).read_bytes())
        self.manifest = plistlib.loads((source / "WatchApp/PrivacyInfo.xcprivacy").read_bytes())
        (self.share / "PrivacyInfo.xcprivacy").write_bytes((source / "MediaShare/PrivacyInfo.xcprivacy").read_bytes())
        self.previous_watch = self.previous / "Watch/Old.app"
        self.now = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None, microsecond=0)
        self.configure("test.phone")

    def configure(self, phone_id, *, development=True):
        watch_id = phone_id + ".watchkitapp"
        self.phone_info["CFBundleIdentifier"] = phone_id
        self.info.update(CFBundleIdentifier=watch_id, WKCompanionAppBundleIdentifier=phone_id)
        self.phone_ent = {"com.apple.developer.team-identifier": "DEMO", "application-identifier": "DEMO." + phone_id,
                          "get-task-allow": development}
        self.watch_ent = dict(self.phone_ent, **{"application-identifier": "DEMO." + watch_id})
        group = "group." + phone_id + ".media"
        self.phone_info["TacitMediaGroup"] = group
        self.phone_ent[preflight.APP_GROUPS] = [group]
        self.share_info = dict(CFBundleIdentifier=phone_id + ".share", DTPlatformName="iphoneos",
                               CFBundleVersion=self.phone_info["CFBundleVersion"], TacitMediaGroup=group,
                               CFBundleShortVersionString=self.phone_info["CFBundleShortVersionString"],
                               NSExtension={"NSExtensionPointIdentifier": "com.apple.share-services"})
        self.share_ent = dict(self.phone_ent, **{"application-identifier": "DEMO." + phone_id + ".share"})
        self.previous_info = dict(self.phone_info, CFBundleVersion="11")
        self.previous_phone_ent = self.phone_ent.copy()
        self.previous_phone_ent.pop(preflight.APP_GROUPS)
        self.previous_info.pop("TacitMediaGroup")
        self.previous_ent = self.watch_ent.copy()

    def write_watch(self):
        (self.watch / "Info.plist").write_bytes(plistlib.dumps(self.info))
        (self.watch / "PrivacyInfo.xcprivacy").write_bytes(plistlib.dumps(self.manifest))

    def resources(self):
        self.write_watch()
        with patch.object(preflight, "run", side_effect=self.fake_tool):
            preflight.check_watch_resources(preflight.companion(self.phone), self.phone_info)

    def test_watch_contract(self):
        self.resources()
        for key, wrong in (("CFBundleVersion", "11"), ("CFBundleShortVersionString", "1.1"),
                           ("CFBundleIdentifier", "test.other"), ("WKCompanionAppBundleIdentifier", "test.other"),
                           ("DTPlatformName", "watchsimulator"), ("WKApplication", False),
                           ("WKRunsIndependentlyOfCompanionApp", False), ("UIBackgroundModes", []),
                           ("CFBundleIcons", {})):
            with self.subTest(key=key), patch.dict(self.info, {key: wrong}), self.assertRaises(ValueError):
                self.resources()

    def test_localized_purpose_and_tracking(self):
        with patch.dict(self.manifest, {"NSPrivacyTracking": True}), self.assertRaisesRegex(ValueError, "tracking"):
            self.resources()
        with patch.dict(self.manifest, NSPrivacyTrackingDomains=""), self.assertRaisesRegex(ValueError, "tracking"):
            self.resources()
        with patch.dict(self.manifest, NSPrivacyCollectedDataTypes=[{}]), self.assertRaisesRegex(ValueError, "collection"):
            self.resources()
        (self.watch / "zh-Hans.lproj/InfoPlist.strings").write_bytes(plistlib.dumps({"NSMicrophoneUsageDescription": " "}))
        with self.assertRaisesRegex(ValueError, "NSMicrophone"):
            self.resources()

    def test_watch_requires_a_local_network_explanation_in_each_language(self):
        for lang in ("zh-Hans", "en"):
            local = self.watch / (lang + ".lproj") / "InfoPlist.strings"
            saved = local.read_bytes()
            local.write_bytes(plistlib.dumps({"NSMicrophoneUsageDescription": "Record"}))
            with self.subTest(lang=lang), self.assertRaisesRegex(ValueError, "NSLocalNetwork"):
                self.resources()
            local.write_bytes(saved)
        self.resources()

    def test_absent_or_extra_companion(self):
        with self.assertRaisesRegex(ValueError, "exactly one"):
            preflight.companion(self.previous)
        (self.phone / "Watch/Extra.app").mkdir()
        with self.assertRaisesRegex(ValueError, "exactly one"):
            preflight.companion(self.phone)

    def test_watch_storage_reason(self):
        self.resources()
        for declarations in ([], [{}], [{"NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryDiskSpace",
                                        "NSPrivacyAccessedAPITypeReasons": ["85F4.1"]}]):
            with self.subTest(declarations=declarations), \
                    patch.dict(self.manifest, NSPrivacyAccessedAPITypes=declarations), \
                    self.assertRaisesRegex(ValueError, "DiskSpace|privacy"):
                self.resources()

    def profile(self, app):
        phone = app == self.phone
        info, ent = (self.phone_info, self.phone_ent) if phone else (self.info, self.watch_ent)
        if app == self.share:
            info, ent = self.share_info, self.share_ent
        flags = {"application-identifier": "DEMO." + info["CFBundleIdentifier"],
                 "com.apple.developer.team-identifier": "DEMO",
                 "get-task-allow": ent["get-task-allow"]}
        if "TacitMediaGroup" in info:
            flags[preflight.APP_GROUPS] = [info["TacitMediaGroup"]]
        profile = {"Entitlements": flags, "ApplicationIdentifierPrefix": ["DEMO"],
                   "TeamIdentifier": ["DEMO"],
                   "ExpirationDate": self.now + datetime.timedelta(days=30 if phone else self.watch_days)}
        if flags["get-task-allow"]:
            profile["ProvisionedDevices"] = ["fixture"]
        else:
            flags["beta-reports-active"] = True
        return profile

    def fake_tool(self, tool, *args):
        path = Path(args[-1])
        if tool == "plutil":
            return path.read_bytes()
        if tool == "codesign":
            if "--verify" in args:
                return b""
            return plistlib.dumps({self.phone: self.phone_ent, self.watch: self.watch_ent, self.share: self.share_ent,
                                   self.previous: self.previous_phone_ent, self.previous_watch: self.previous_ent}[path])
        self.assertEqual(tool, "security")
        return plistlib.dumps(self.profile(path.parent))

    def verify(self, channel, *args):
        self.write_watch()
        (self.share / "Info.plist").write_bytes(plistlib.dumps(self.share_info))
        (self.phone / "Info.plist").write_bytes(plistlib.dumps(self.phone_info))
        (self.previous / "Info.plist").write_bytes(plistlib.dumps(self.previous_info))
        if self.previous_watch.exists():
            (self.previous_watch / "Info.plist").write_bytes(plistlib.dumps(dict(self.info, CFBundleVersion="11")))
        bundle = self.archive if channel == "development" else self.phone
        argv = ["verify-release.py", str(bundle), "--channel", channel, *args]
        with patch.object(sys, "argv", argv), patch.object(preflight, "run", side_effect=self.fake_tool), \
                contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            preflight.main()
            return output.getvalue()

    def pair(self):
        return self.verify("development", "--expected-bundle-id", "test.phone", "--previous", str(self.previous_archive))

    watch_days = 7

    def test_share_extension_needs_matching_group_and_identity(self):
        self.assertIn("Local preflight passed", self.pair())
        with patch.dict(self.share_info, TacitMediaGroup="group.test.different"), self.assertRaisesRegex(ValueError, "inbox"):
            self.pair()
        for signed in (self.phone_ent, self.share_ent):
            with patch.dict(signed, {preflight.APP_GROUPS: []}), self.assertRaisesRegex(ValueError, "inbox"):
                self.pair()
        for key in ("application-identifier", "com.apple.developer.team-identifier"):
            with patch.dict(self.share_ent, {key: "OTHER"}), self.assertRaises(ValueError):
                self.pair()
        with patch.dict(self.share_info, CFBundleVersion="10"), self.assertRaisesRegex(ValueError, "version"):
            self.pair()

    def test_development_requires_an_explicit_matching_iphone_id(self):
        self.assertIn("Local preflight passed", self.verify("development", "--expected-bundle-id", "test.phone"))
        for args in ((), ("--expected-bundle-id", ""), ("--expected-bundle-id", "test.*"),
                     ("--expected-bundle-id", "test..phone"), ("--expected-bundle-id", "$(PRODUCT_BUNDLE_IDENTIFIER)")):
            with self.subTest(args=args), self.assertRaises(SystemExit) as error:
                self.verify("development", *args)
            self.assertEqual(error.exception.code, 2)
        with self.assertRaisesRegex(ValueError, "identifier"):
            self.verify("development", "--expected-bundle-id", "test.other")
        self.info["WKCompanionAppBundleIdentifier"] = "top.jinso.tacit.ios"
        with self.assertRaisesRegex(ValueError, "companion"):
            self.pair()

    def test_app_store_cannot_override_the_official_id(self):
        self.configure("test.phone", development=False)
        with self.assertRaisesRegex(ValueError, "identifier"):
            self.verify("app-store")
        with self.assertRaises(SystemExit):
            self.verify("app-store", "--expected-bundle-id", "test.phone")
        self.configure("top.jinso.tacit.ios", development=False)
        self.assertIn("Local preflight passed", self.verify("app-store"))
        with self.assertRaisesRegex(ValueError, "development"):
            self.verify("development", "--expected-bundle-id", "top.jinso.tacit.ios")
        self.configure("top.jinso.tacit.ios")
        with self.assertRaises(SystemExit):
            self.verify("development")
        with self.assertRaisesRegex(ValueError, "App Store"):
            self.verify("app-store")

    def test_custom_id_keeps_watch_packaging_and_iphone_privacy_checks(self):
        self.pair()
        with tempfile.TemporaryDirectory(dir=self.watch, suffix=".xctest"), self.assertRaisesRegex(ValueError, "test code"):
            self.pair()
        path = self.phone / "PrivacyInfo.xcprivacy"
        manifest = plistlib.loads(path.read_bytes())
        manifest["NSPrivacyAccessedAPITypes"].pop()
        path.write_bytes(plistlib.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "privacy"):
            self.pair()

    def test_upgrade_from_phone_only_then_preserve_watch_identity(self):
        self.assertIn(f"profile expires {self.now + datetime.timedelta(days=self.watch_days)} UTC", self.pair())
        with patch.dict(self.previous_info, CFBundleIdentifier="test.other"), self.assertRaisesRegex(ValueError, "identity"):
            self.pair()
        with patch.dict(self.previous_phone_ent, {"application-identifier": "PREVIOUS.test.phone"}), \
                self.assertRaisesRegex(ValueError, "identity"):
            self.pair()
        with patch.dict(self.previous_info, CFBundleVersion="12"), self.assertRaisesRegex(ValueError, "build number"):
            self.pair()
        self.previous_watch.mkdir(parents=True)
        self.pair()
        self.previous_ent["keychain-access-groups"] = ["DEMO.other"]
        with self.assertRaisesRegex(ValueError, "keychain"):
            self.pair()

    def test_watch_signature_is_checked_separately(self):
        with patch.dict(self.watch_ent, {"application-identifier": "DEMO.test.other"}), \
                self.assertRaisesRegex(ValueError, "identifiers differ"):
            self.pair()
        self.watch_days = -1
        with self.assertRaisesRegex(ValueError, "Expired"):
            self.pair()
        self.watch_ent["com.apple.developer.team-identifier"] = "OTHER"
        with self.assertRaisesRegex(ValueError, "different teams"):
            self.pair()

    def test_development_profile_must_authorize_the_signing_team_and_debugging(self):
        profile = self.profile(self.watch)
        preflight.check_profile(self.info, self.watch_ent, profile, "development")
        for field, value in (("com.apple.developer.team-identifier", "OTHER"),
                             ("get-task-allow", "false"), ("application-identifier", "DEMO.test.other")):
            with self.subTest(field=field), patch.dict(profile["Entitlements"], {field: value}), \
                    self.assertRaises(ValueError):
                preflight.check_profile(self.info, self.watch_ent, profile, "development")
        with patch.dict(profile, ProvisionedDevices=[]), self.assertRaisesRegex(ValueError, "development"):
            preflight.check_profile(self.info, self.watch_ent, profile, "development")


if __name__ == "__main__":
    unittest.main()
