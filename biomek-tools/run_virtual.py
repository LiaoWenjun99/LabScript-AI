#!/usr/bin/env python3
"""Run a Biomek method virtually: validate -> simulate -> publish to the viewer.

    python run_virtual.py <method.json> [deck.json]

Writes run_trace.json next to the viewer, then refresh the browser tab.
No instrument and no Biomek software are involved.
"""
import sys
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
import json, subprocess, sys, os
from pathlib import Path

HERE = Path(__file__).resolve().parent
VIEWER = HERE.parent / "biomek-viewer"
PY = [sys.executable, "-I"]


def stage(title, cmd):
    print(f"\n=== {title} ===")
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    r = subprocess.run(cmd, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", env=env)
    print((r.stdout or "").rstrip())
    if r.stderr.strip():
        print((r.stderr or "").rstrip())
    return r.returncode


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    method = Path(sys.argv[1]).resolve()
    deck = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else VIEWER / "deck_i7_multichannel.json"
    trace = VIEWER / "run_trace.json"

    if not method.is_file():
        print(f"no such method: {method}"); sys.exit(2)
    if not deck.is_file():
        print(f"no such deck: {deck}"); sys.exit(2)

    rc = stage("1. validate (static structure + deck rules)",
               PY + [str(HERE / "validate_method.py"), str(method), str(deck)])
    if rc:
        print("\nSTOPPED: the method is structurally invalid; not simulating.")
        sys.exit(1)

    rc = stage("2. virtual run (tip state + well volumes)",
               PY + [str(HERE / "simulate_method.py"), str(method), str(deck), "-o", str(trace)])

    result = json.load(open(trace, encoding="utf-8"))
    print(f"\n=== 3. published ===")
    print(f"status      : {result['status'].upper()}")
    print(f"duration    : {result['duration']}s over {len(result['steps'])} steps")
    print(f"trace       : {trace}")
    print(f"open/refresh: http://127.0.0.1:8899/")
    if result["status"] != "pass":
        print("\nThe viewer will show the failing steps in red.")
    sys.exit(0 if rc == 0 else 1)


if __name__ == "__main__":
    main()
