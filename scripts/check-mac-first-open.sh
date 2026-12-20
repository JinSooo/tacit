#!/bin/bash
# Run in the logged-in desktop session of the test VM after installing Tacit and before choosing a history.
# Read-only. Verifies registration, not the user's interaction with system prompts.
set -euo pipefail

app=/Applications/Tacit.app
data="$HOME/Library/Application Support/tacit"
version=${1:?Usage: check-mac-first-open.sh EXPECTED_VERSION}
fail() { echo "FAIL: $*" >&2; exit 1; }

[[ $(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") == "$version" ]] ||
  fail "unexpected application version"
csrutil status | grep -q 'status: enabled' || fail "SIP not enabled"
for file in .initial-history-choice app-setup.json history.db widget/language widget/theme; do
  [[ -s "$data/$file" ]] || fail "missing or empty $file"
done
for service in collector hub distill; do
  job="top.jinso.tacit.$service"
  plutil -lint "$HOME/Library/LaunchAgents/$job.plist" >/dev/null
  details=$(launchctl print "gui/$(id -u)/$job") || fail "$job not registered"
  grep -Eq '^[[:space:]]*state = running$' <<<"$details" || fail "$job not running"
done
status=$("$app/Contents/Resources/bin/tacit" status)
recording=$(plutil -extract recording.state raw - <<<"$status")
[[ $recording == paused ]] || fail "history choice pending but recording state is $recording"
state=$(plutil -extract background_service.state raw - <<<"$status")
[[ $state == running ]] || fail "background service: $state"
plugins=$(pluginkit -m -i top.jinso.tacit.widget)
grep -Fq "top.jinso.tacit.widget($version)" <<<"$plugins" || fail "widget not registered"
echo "Tacit $version: history choice pending, services running, widget registered"
