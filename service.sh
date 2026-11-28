#!/bin/bash
set -euo pipefail
directory="$(cd "$(dirname "$0")" && pwd)"
controller=/Users/jeffery/.codex/scripts/iterm-service.sh
case "${1:-status}" in
  start) exec "$controller" start iphone-mirroring-drag "$directory" "$directory/DragScroll" ;;
  stop|restart|status) exec "$controller" "$1" iphone-mirroring-drag ;;
  *) echo 'Usage: bash service.sh start|stop|restart|status'; exit 2 ;;
esac
