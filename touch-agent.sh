#!/usr/bin/env bash
# Created by jeffery on 2026/11/29.
# Control the background LaunchAgent for iPhone Mirroring direct-touch conversion.
set -euo pipefail

LABEL="com.jeffery.iphone-mirroring-touch"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG="${HOME}/Library/Logs/iphone-mirroring-touch.log"
DOMAIN="gui/$(id -u)"

case "${1:-status}" in
  start)
    launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
    launchctl bootstrap "${DOMAIN}" "${PLIST}"
    launchctl kickstart -k "${DOMAIN}/${LABEL}"
    echo "Started ${LABEL}"
    ;;
  stop)
    launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
    echo "Stopped ${LABEL}"
    ;;
  restart)
    launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
    launchctl bootstrap "${DOMAIN}" "${PLIST}"
    launchctl kickstart -k "${DOMAIN}/${LABEL}"
    echo "Restarted ${LABEL}"
    ;;
  status)
    launchctl print "${DOMAIN}/${LABEL}" 2>/dev/null | grep -E "state =|pid =|last exit code =" || echo "Not loaded"
    ;;
  logs)
    tail -n "${2:-40}" "${LOG}"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs [N]}" >&2
    exit 2
    ;;
esac
