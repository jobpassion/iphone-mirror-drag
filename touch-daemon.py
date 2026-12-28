# Created by jeffery on 2026/11/29.
"""Background LaunchAgent host for iPhone Mirroring direct-touch conversion."""
import json
import pathlib
import signal
import subprocess
import sys
import threading
import time
import frida

ROOT = pathlib.Path(__file__).resolve().parent
TARGET = '/System/Applications/iPhone Mirroring.app/Contents/MacOS/iPhone Mirroring'
FRAMEWORK = '/System/Applications/iPhone Mirroring.app/Contents/Frameworks/ScreenContinuityUI.framework/Versions/A/ScreenContinuityUI'
SCRIPT_PATH = ROOT / 'observe-input.js'
EXPECTED_BUILD = '26B123'
EXPECTED_UUID = '11DDBF8A-B334-3B6A-ADD3-CE786B6FA4A9'
MIN_PROCESS_AGE_SECONDS = 1
MAX_PERMISSION_FAILURES = 3
HELPER_RECOVERY_DELAY_SECONDS = 15

stop_event = threading.Event()


def handle_signal(signum, _frame):
    print(f'[daemon] received signal {signum}, stopping', flush=True)
    stop_event.set()


signal.signal(signal.SIGTERM, handle_signal)
signal.signal(signal.SIGINT, handle_signal)


def verify_environment():
    build = subprocess.check_output(['/usr/bin/sw_vers', '-buildVersion'], text=True).strip()
    if build != EXPECTED_BUILD:
        raise SystemExit(f'Unsupported macOS build {build}; expected {EXPECTED_BUILD}')
    uuids = subprocess.check_output(['/usr/bin/xcrun', 'dwarfdump', '--uuid', FRAMEWORK], text=True)
    if EXPECTED_UUID not in uuids:
        raise SystemExit('Unsupported ScreenContinuityUI UUID; recheck private offsets before attaching')


def parse_etime(text):
    # Format: [[dd-]hh:]mm:ss
    days = 0
    if '-' in text:
        d_part, text = text.split('-', 1)
        days = int(d_part)
    parts = [int(p) for p in text.split(':')]
    if len(parts) == 2:
        return days * 86400 + parts[0] * 60 + parts[1]
    if len(parts) == 3:
        return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]
    return 0


def find_mirror_process():
    rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,etime=,comm='], text=True).splitlines()
    matches = []
    for row in rows:
        parts = row.strip().split(None, 2)
        if len(parts) == 3 and parts[2] == TARGET:
            matches.append((int(parts[0]), parse_etime(parts[1])))
    return matches[0] if len(matches) == 1 else None


def attach_and_run(pid):
    detached_event = threading.Event()
    session = frida.attach(pid)

    def on_detached(reason, crash=None):
        print(f'[daemon] detached pid={pid} reason={reason} crash={crash}', flush=True)
        detached_event.set()

    session.on('detached', on_detached)

    def load_script():
        candidate = session.create_script(SCRIPT_PATH.read_text())
        candidate.on('message', lambda msg, _data: print(json.dumps(msg), flush=True))
        candidate.load()
        return candidate

    script = None
    try:
        script = load_script()
        stamp = SCRIPT_PATH.stat().st_mtime_ns
        print(f'[daemon] attached pid={pid}', flush=True)
        while not stop_event.is_set() and not detached_event.is_set():
            detached_event.wait(1.0)
            if stop_event.is_set() or detached_event.is_set():
                break
            current = SCRIPT_PATH.stat().st_mtime_ns
            if current != stamp:
                script.unload()
                script = load_script()
                stamp = current
                print(f'[daemon] reloaded script on pid={pid}', flush=True)
    finally:
        try:
            if script is not None and not detached_event.is_set():
                script.unload()
        except Exception:
            pass
        try:
            if not detached_event.is_set():
                session.detach()
        except Exception:
            pass


def main():
    verify_environment()
    print(f'[daemon] started at {time.strftime("%Y-%m-%d %H:%M:%S %z")}; waiting for iPhone Mirroring', flush=True)
    permission_failures = 0
    while not stop_event.is_set():
        found = find_mirror_process()
        if found is None:
            stop_event.wait(0.5)
            continue
        pid, age = found
        if age < MIN_PROCESS_AGE_SECONDS:
            wait_s = MIN_PROCESS_AGE_SECONDS - age
            print(f'[daemon] pid={pid} age={age}s; waiting {wait_s}s for display negotiation', flush=True)
            stop_event.wait(wait_s)
            continue
        try:
            attach_and_run(pid)
            permission_failures = 0
        except frida.PermissionDeniedError as exc:
            permission_failures += 1
            print(f'[daemon] attach permission error pid={pid} '
                  f'({permission_failures}/{MAX_PERMISSION_FAILURES}): {exc}', flush=True)
            if permission_failures >= MAX_PERMISSION_FAILURES:
                # Frida 17.1.5 keeps its helper under ~/.Trash/.frida. Emptying
                # Trash removes the executable while the helper stays alive;
                # taskgated then cannot validate it. A fresh host recreates it.
                print('[daemon] restarting host to recreate the Frida helper '
                      f'in {HELPER_RECOVERY_DELAY_SECONDS}s', flush=True)
                if not stop_event.wait(HELPER_RECOVERY_DELAY_SECONDS):
                    raise SystemExit(75)  # LaunchAgent KeepAlive creates a fresh host.
            else:
                stop_event.wait(3.0)
        except Exception as exc:
            permission_failures = 0
            print(f'[daemon] attach error pid={pid}: {exc}', flush=True)
            stop_event.wait(3.0)
    print('[daemon] exited cleanly', flush=True)


if __name__ == '__main__':
    main()
