import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class UninstallTests(unittest.TestCase):
    def test_removes_snapshot_when_history_is_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            data = home / "Library/Application Support/tacit"
            widget = data / "widget"
            widget.mkdir(parents=True)
            (widget / "today.json").write_text('{"day":"2026-01-15"}')
            history = data / "history-fixture"
            history.write_text("fictional history")

            script = root / "uninstall.sh"
            shutil.copyfile(Path(__file__).resolve().parent.parent / script.name, script)
            (root / "scripts").mkdir()
            # The uninstall script also scans /Applications. Never claim ownership of a real app.
            (root / "scripts/mac-app.sh").write_text("tacit_owns_bundle() { return 1; }\n")
            bin_dir = root / "bin"
            bin_dir.mkdir()
            for name in ("launchctl", "tccutil", "security"):
                command = bin_dir / name
                command.write_text("#!/bin/sh\nexit 0\n")
                command.chmod(0o700)
            for locale, expected in (("C", f"Data remains in {data}"), ("zh_CN.UTF-8", f"数据保留在 {data}（")):
                widget.mkdir(parents=True, exist_ok=True)
                (widget / "today.json").write_text('{"day":"2026-01-15"}')
                env = dict(os.environ, HOME=str(home), PATH=f"{bin_dir}:/usr/bin:/bin", LC_ALL=locale)
                result = subprocess.run(["/bin/sh", str(script)], env=env, start_new_session=True,
                                        capture_output=True, text=True, timeout=5)

                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse(widget.exists())
                self.assertEqual(history.read_text(), "fictional history")
                self.assertIn(expected, result.stdout)


    def test_keychain_results_after_explicit_deletion(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            data = home / "Library/Application Support/tacit"
            (root / "scripts").mkdir()
            (root / "scripts/mac-app.sh").write_text("tacit_owns_bundle() { return 1; }\n")
            # Supply the answer only to the isolated copy. Never open the actual terminal.
            script = root / "uninstall.sh"
            original = (Path(__file__).resolve().parents[1] / script.name).read_text()
            self.assertIn("read -r answer </dev/tty", original)
            script.write_text(original.replace("read -r answer </dev/tty", "read -r answer"))
            commands = root / "bin"
            commands.mkdir()
            for name in ("launchctl", "tccutil", "security"):
                command = commands / name
                body = ('echo "$@" >> "$HOME/attempts"\n'
                        'if [ "$3" = tacit ] && [ "$5" = db-key ]; then exit "$FIRST"; fi\n'
                        'exit "$REST"\n') if name == "security" else "exit 0\n"
                command.write_text("#!/bin/sh\n" + body)
                command.chmod(0o700)
            for first, rest, locale, error in [
                (0, 0, "C", ""), (44, 44, "zh_CN.UTF-8", ""),
                (1, 0, "C", "Keychain Access"), (36, 36, "zh_CN.UTF-8", "钥匙串访问"),
            ]:
                with self.subTest(first=first, rest=rest):
                    data.mkdir(parents=True)
                    (data / "history").write_text("fictional history")
                    attempts = home / "attempts"
                    attempts.write_text("")
                    env = dict(HOME=str(home), PATH=f"{commands}:/usr/bin:/bin", LC_ALL=locale,
                               FIRST=str(first), REST=str(rest))
                    result = subprocess.run(["/bin/sh", str(script)], env=env, start_new_session=True,
                                            capture_output=True, text=True, timeout=5, input="y\n")
                    self.assertFalse(data.exists())
                    self.assertEqual(len(attempts.read_text().splitlines()), 6)
                    if error:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(error, result.stderr)
                        self.assertIn("tacit", result.stderr)
                        self.assertNotIn("Data and keys were deleted", result.stdout)
                        self.assertNotIn("数据和密钥已删除", result.stdout)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn("已删除" if locale.startswith("zh") else "deleted", result.stdout)


if __name__ == "__main__":
    unittest.main()
