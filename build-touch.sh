#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
clang -Wall -Wextra -Werror -dynamiclib TouchBridge.c -framework IOKit -framework CoreFoundation -o TouchBridge.dylib
clang -Wall -Wextra -Werror -arch arm64e -dynamiclib TouchBridge.c -framework IOKit -framework CoreFoundation -o TouchBridge-arm64e.dylib
clang -Wall -Wextra -Werror TouchBridgeProbe.c -framework IOKit -framework CoreFoundation -o TouchBridgeProbe
IPHONE_TOUCH_BRIDGE=1 DYLD_INSERT_LIBRARIES="$PWD/TouchBridge.dylib" ./TouchBridgeProbe
