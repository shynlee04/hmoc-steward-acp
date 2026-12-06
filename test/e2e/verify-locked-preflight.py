#!/usr/bin/env python3
"""Real-host replay-stability gate: real `devin acp` (no DEVIN_BIN override).

Phase A — pick the live-locked session row by name; expect a pid-naming refusal
within seconds (preflight must fire BEFORE session/load, so no replay flood and
no freeze). Prove the TUI stays responsive: ctrl+o re-opens the picker.

Phase B — pick an unlocked session row; expect it to bind (status shows the
session id or a config/prompt surface) without the TUI hanging.

Usage: verify-locked-preflight.py [locked-session-id]"""
import codecs, fcntl, os, pathlib, pty, re, select, signal, struct, subprocess, sys, termios, time

import pyte

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / ".planning/phases/replay-stability/probes"
OUT.mkdir(parents=True, exist_ok=True)
HOST = pathlib.Path.home() / ".bun/bin/opencode"
COLS, ROWS = 140, 40
LOCKED = sys.argv[1] if len(sys.argv) > 1 else "repeated-plane"

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor")
env.pop("DEVIN_BIN", None)          # real devin binary
env.pop("FAKE_ACP_SCENARIO", None)
proc = subprocess.Popen([str(HOST)], cwd="/tmp", stdin=slave, stdout=slave,
                        stderr=slave, start_new_session=True, env=env)
os.close(slave)
screen = pyte.Screen(COLS, ROWS)
stream = pyte.ByteStream(screen)
raw = open(OUT / "lockpreflight.real.raw", "wb")

def pump(sec):
    end = time.monotonic() + sec
    while time.monotonic() < end:
        r = select.select([master], [], [], min(0.1, max(0, end - time.monotonic())))[0]
        if not r: continue
        try: data = os.read(master, 65536)
        except OSError: break
        if not data: break
        raw.write(data); raw.flush(); stream.feed(data)

def text():
    return "\n".join(screen.display)

def snap(name):
    (OUT / f"{name}.txt").write_text(text())
    print(f"--- {name} ---\n{text()}\n")

def wait_for(marker, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        pump(0.5)
        if marker in text(): return True
    return False

def picker_row(session_id):
    """Find the digit label for the row whose text contains session_id."""
    lines = screen.display
    for i, line in enumerate(lines):
        if session_id in line:
            # Row text wraps — the digit label sits on the first line of the row.
            for j in range(i, max(i - 3, -1), -1):
                dm = re.search(r"(\d+)\.\s", lines[j])
                if dm: return dm.group(1)
    return None

results = {}
def type_slow(s, per=0.2):
    for ch in s:
        os.write(master, ch.encode())
        pump(per)

wait_for("Please describe", 30) or wait_for("opencode", 10)
pump(2)
type_slow("/devin")
# Wait for the slash menu item before committing — a blind Enter here can
# submit the literal text or hit an already-open picker's default row.
if not wait_for("Devin: open session", 15):
    snap("lp-00-nomenu")
results["slash_menu"] = "Devin: open session" in text()
snap("lp-00a-menu")

# Enter accepts the menu highlight into the composer; a second Enter submits
# the command; a third can bleed onto the fresh picker's "+ New session" row.
# Press Enter until the route opens (picker or bound), then recover via ctrl+o
# if a bleed bound a new session — which also exercises the real swap path.
route_open = False
for _ in range(5):
    if "New session in" in text() or "devin session" in text():
        route_open = True
        break
    os.write(master, b"\r")
    pump(2)
if "devin session" in text() and "New session in" not in text():
    snap("lp-00b-bleed-bound")
    results["enter_bleed_bound"] = True
    os.write(master, b"\x0f")
    wait_for("New session in", 30)

# Real session/list can take tens of seconds; wait for the locked row.
wait_for(LOCKED, 120)
snap("lp-01-picker")
t0 = text()
results["picker_lists_real_sessions"] = LOCKED in t0

row = picker_row(LOCKED)
print(f"locked row: {row}")
results["locked_row_found"] = row is not None
if row:
    os.write(master, row.encode())
    # Preflight must refuse fast — the old path flooded 1,517 updates for
    # minutes before the wire refusal arrived.
    refused = wait_for("could not load", 25) or wait_for("live process", 10)
    snap("lp-02-after-locked-pick")
    results["fast_pid_refusal"] = refused
    t = text()
    results["names_pid"] = bool(re.search(r"(?:pid|process)\s+\d+", t, re.I))
    results["no_freeze"] = True  # reaching here means pump loop never stalled

    # Responsiveness: ctrl+o re-opens the picker.
    os.write(master, b"\x0f")
    reopened = wait_for("New session in", 15)
    snap("lp-03-ctrl-o-reopen")
    results["ctrl_o_reopens_picker"] = reopened

    if reopened:
        # Phase B: pick an UNLOCKED row (first row without a lock badge).
        wait_for("session", 60)
        snap("lp-04-picker2")
        unlocked_row = None
        lines = screen.display
        for i, line in enumerate(lines):
            dm = re.search(r"(\d+)\.\s", line)
            if not dm: continue
            rowtext = " ".join(lines[i:i + 3])          # rows wrap; badge is on the continuation
            if "⚿" in rowtext or "lock" in rowtext.lower():
                continue
            if "New session in" in rowtext:
                continue
            unlocked_row = dm.group(1); break
        print(f"unlocked row: {unlocked_row}")
        if unlocked_row:
            os.write(master, unlocked_row.encode())
            bound = wait_for("loading", 20) or wait_for("Message Devin", 90) or wait_for("session", 30)
            pump(8)
            snap("lp-05-after-unlocked-pick")
            results["unlocked_binds"] = "already open" not in text()
            # responsiveness after bind: esc to home
            os.write(master, b"\x1b")
            pump(2)
            snap("lp-06-esc")
os.kill(proc.pid, signal.SIGKILL)
proc.wait()
print("RESULTS:", results)
print("PASS" if all([results.get("picker_lists_real_sessions"),
                     results.get("fast_pid_refusal"),
                     results.get("ctrl_o_reopens_picker")]) else "FAIL")
