#!/bin/bash
# Created by jeffery on 2026/11/26.
set -euo pipefail
directory="$(cd "$(dirname "$0")" && pwd)"
target='/System/Applications/iPhone Mirroring.app/Contents/MacOS/iPhone Mirroring'
framework='/System/Applications/iPhone Mirroring.app/Contents/Frameworks/ScreenContinuityUI.framework/Versions/A/ScreenContinuityUI'
mode="${1:---check}"
case "$mode" in --check|--observe|--touch) ;; *) echo 'Usage: bash system-mirroring.sh --check|--observe|--touch'; exit 2 ;; esac
echo '=== Read-only preflight ==='
csrutil status
sw_vers
codesign -dv '/System/Applications/iPhone Mirroring.app' 2>&1
xcrun dwarfdump --uuid "$framework"
file "$directory/TouchBridge-arm64e.dylib"
echo 'Legacy adapter processes (none expected):'
/usr/bin/pgrep -fl DragScroll || true
echo 'Library validation may still reject loading even when SIP is disabled.'
if [[ "$mode" == --check ]]; then exit 0; fi
if [[ "$(sw_vers -buildVersion)" != '26B123' ]]; then
  echo 'STOP: macOS build changed. Recheck symbols, cache addresses and ABI first.'; exit 3
fi
if ! xcrun dwarfdump --uuid "$framework" | rg -Fq '11DDBF8A-B334-3B6A-ADD3-CE786B6FA4A9'; then
  echo 'STOP: target framework UUID changed. Recheck integration first.'; exit 3
fi
if ! csrutil status | rg -q 'status: disabled'; then
  echo 'STOP: SIP is enabled or its configuration needs review. This launcher does not change system protection.'; exit 4
fi
if /bin/ps -axo comm= | rg -Fxq "$target"; then
  echo 'STOP: original mirror is already running. Close it normally before an explicit test launch.'; exit 5
fi
if [[ "${IPHONE_MIRRORING_ITERM_SESSION:-0}" != 1 ]]; then
  exec /Users/jeffery/.codex/scripts/iterm-service.sh start "iphone-mirroring-${mode#--}" "$directory" /usr/bin/env IPHONE_MIRRORING_ITERM_SESSION=1 /bin/bash "$directory/system-mirroring.sh" "$mode"
fi
conversion=0
if [[ "$mode" == --touch ]]; then conversion=1; fi
mkdir -p "$directory/evidence"
exec > >(/usr/bin/tee -a "$directory/evidence/system-mirroring-${mode#--}.log") 2>&1
echo "Starting original executable with diagnostic module; mode=$mode. This does not prove library loading or touch delivery."
exec /usr/bin/env IPHONE_TOUCH_TRACE=1 IPHONE_TOUCH_BRIDGE="$conversion" DYLD_INSERT_LIBRARIES="$directory/TouchBridge-arm64e.dylib" "$target"
