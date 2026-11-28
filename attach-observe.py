# Created by jeffery on 2026/11/26.
"""Host for the experimental input agent; mode is reported by the agent."""
import json
import pathlib
import subprocess
import threading
import sys
import frida

root = pathlib.Path(__file__).resolve().parent
target = '/System/Applications/iPhone Mirroring.app/Contents/MacOS/iPhone Mirroring'
framework = '/System/Applications/iPhone Mirroring.app/Contents/Frameworks/ScreenContinuityUI.framework/Versions/A/ScreenContinuityUI'
if subprocess.check_output(['/usr/bin/sw_vers', '-buildVersion'], text=True).strip() != '26B123':
    raise SystemExit('Unsupported macOS build; recheck private ABI before attaching')
if '11DDBF8A-B334-3B6A-ADD3-CE786B6FA4A9' not in subprocess.check_output(
        ['/usr/bin/xcrun', 'dwarfdump', '--uuid', framework], text=True):
    raise SystemExit('Unsupported ScreenContinuityUI UUID; recheck private offsets before attaching')
rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,comm='], text=True).splitlines()
pids = [int(row.strip().split(None, 1)[0]) for row in rows
        if row.strip().split(None, 1)[-1] == target]
if '--spawn' in sys.argv:
    raise SystemExit('Suspended spawn is unavailable for this platform binary; use --launch')
if '--launch' in sys.argv:
    raise SystemExit('Early attachment interfered with protected display negotiation; attach only after the normal mirror picture is visible')
if len(pids) != 1:
    raise SystemExit('Expected exactly one original mirror process')
done = threading.Event()
session = frida.attach(pids[0])
def detached(reason, crash=None):
    print('DETACHED', reason, str(crash), flush=True)
    done.set()
session.on('detached', detached)
script_path = root / ('audit-report.js' if '--audit' in sys.argv else 'observe-input.js')
def load_observer():
    candidate = session.create_script(script_path.read_text())
    candidate.on('message', lambda message, data: print(json.dumps(message), flush=True))
    candidate.load()
    return candidate
script = None
try:
    script = load_observer()
    stamp = script_path.stat().st_mtime_ns
    print('Agent running; see agent mode message for conversion status', flush=True)
    while not done.wait(1):
        current = script_path.stat().st_mtime_ns
        if current != stamp:
            script.unload()
            script = load_observer()
            stamp = current
            print('Observer reloaded without detaching session', flush=True)
except KeyboardInterrupt:
    print('Stopping observation', flush=True)
finally:
    session.detach()
