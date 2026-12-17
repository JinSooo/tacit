#!/bin/sh
# 卸载 Tacit（源码目录或应用包 Contents/Resources 里都可运行）：停止并移除 hub、提炼与采集端的开机自启、采集端应用和系统权限。数据默认保留。
set -eu
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  [zZ][hH]*) tacit_lang=zh ;;
  *) tacit_lang=en ;;
esac
local_text() {
  if [ "$tacit_lang" = zh ]; then printf '%s' "$1"; else printf '%s' "$2"; fi
}
local_line() { local_text "$1" "$2"; printf '\n'; }
. "$(dirname "$0")/scripts/mac-app.sh"
DATA="$HOME/Library/Application Support/tacit"
LEGACY_DATA="$HOME/Library/Application Support/record-anything"
AGENTS="$HOME/Library/LaunchAgents"
DOMAIN="gui/$(id -u)"
for prefix in top.jinso.tacit dev.record-anything; do
  launchctl bootout "$DOMAIN/$prefix.collector" 2>/dev/null || true
done
for root in /Applications "$HOME/Applications"; do
  app="$root/Tacit.app"
  if tacit_owns_bundle "$app"; then
    tacit_stop_processes "$(tacit_processes "$app/Contents/MacOS/Tacit" "$app/Contents/MacOS/ra-audio-worker")"
  fi
  legacy="$root/Record Anything.app"
  if tacit_owns_bundle "$legacy"; then
    tacit_stop_processes "$(tacit_processes "$legacy/Contents/MacOS/Collector" "$legacy/Contents/MacOS/ra-audio-worker")"
  fi
done
for prefix in top.jinso.tacit dev.record-anything; do
  for l in distill hub; do launchctl bootout "$DOMAIN/$prefix.$l" 2>/dev/null || true; done
  for l in collector distill hub; do
    rm -f "$AGENTS/$prefix.$l.plist"
    rm -f "$DATA/launch-agents/$prefix.$l.plist"
    rm -f "$LEGACY_DATA/launch-agents/$prefix.$l.plist"
  done
done
# 终端里的短命令只是指向应用的链接；同名的其他文件不动。
case "$(readlink "$HOME/.local/bin/tacit" 2>/dev/null)" in
  */Tacit.app/Contents/Resources/bin/tacit) rm -f "$HOME/.local/bin/tacit" ;;
esac
# 重新安装时按全新安装重新准备。
rm -f "$DATA/app-setup.json" "$LEGACY_DATA/app-setup.json"
rm -rf "$DATA/widget" "$LEGACY_DATA/widget"
# 共享扩展放进来、还没导入的微信聊天是明文副本，不随数据保留。
rm -rf "$DATA/wechat-inbox"
for app in "/Applications/Tacit.app" "$HOME/Applications/Tacit.app" \
           "/Applications/Record Anything.app" "$HOME/Applications/Record Anything.app"; do
  if tacit_owns_bundle "$app"; then
    for plugin in "$app/Contents/PlugIns/TacitWidget.appex" "$app/Contents/PlugIns/TacitShare.appex"; do
      if [ -d "$plugin" ]; then pluginkit -r "$plugin" 2>/dev/null || true; fi
    done
    rm -rf "$app"
  fi
done
tccutil reset All top.jinso.tacit >/dev/null 2>&1 || true
tccutil reset All dev.record-anything.collector >/dev/null 2>&1 || true
local_line "已移除自启、采集端应用和它的系统权限。" "Removed the app, its background jobs, and its system permissions."

printf "$(local_text '同时删除全部数据（%s，含加密音频，和钥匙串里的数据库、音频密钥）？删除后不能恢复 [y/N] ' 'Permanently delete all data in %s, including encrypted audio, and the database and audio keys from the Keychain? [y/N] ')" "$DATA"
read -r answer </dev/tty || answer=""
case "$answer" in
  y|Y)
    rm -rf "$DATA" "$LEGACY_DATA"
    for svc in tacit record-anything; do
      security delete-generic-password -s "$svc" -a db-key >/dev/null 2>&1 || true
      security delete-generic-password -s "$svc" -a audio-key >/dev/null 2>&1 || true
      security delete-generic-password -s "$svc" -a audio-key-hex >/dev/null 2>&1 || true
    done
    local_line "数据和密钥已删除。" "Data and keys were deleted." ;;
  *) local_line "数据保留在 ${DATA}（含语音模型 models/、加密音频 audio/），密钥保留在钥匙串（tacit / db-key、audio-key-hex）。两者要一起保留，缺一个数据就打不开。" \
      "Data remains in ${DATA}, including speech models and encrypted audio. Keep the Keychain items tacit / db-key and audio-key-hex to open your records." ;;
esac
