#!/usr/bin/env python3
"""Reproduce the real-session pick freeze: real `devin acp`, real picker, pick a
row, capture frames + liveness. Usage: repro-real-session.py [row-index]"""
import codecs, fcntl, os, pathlib, pty, select, signal, struct, subprocess, sys, termios, time

import pyte

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / ".planning/phases/native-parity/probes"
OUT.mkdir(parents=True, exist_ok=True)
HOST = pathlib.Path.home() / ".bun/bin/opencode"
COLS, ROWS = 140, 40
PICK = sys.argv[1] if len(sys.argv) > 1 else "3"

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
proc = subprocess.Popen(
    [str(HOST)], cwd="/tmp", stdin=slave, stdout=slave, stderr=slave,
    start_new_session=True,
    env=dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor"),
)
os.close(slave)
screen = pyte.Screen(COLS, ROWS)
stream = pyte.ByteStream(screen)
raw = open(OUT / "repro-real.raw", "wb")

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
    print(f"--- {name} ---")
    print(text())
    print()

def wait_for(marker, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        pump(0.5)
        if marker in text(): return True
    return False

def type_slow(s, per=0.15):
    for ch in s:
        os.write(master, ch.encode())
        pump(per)

wait_for("Please describe", 30) or wait_for("opencode", 10)
pump(2)
os.write(master, b"/devin")
pump(1.5)
snap("repro-typed")
ok = False
for _ in range(4):
    os.write(master, b"\r")
    ok = wait_for("New session in", 8) or wait_for("Message Devin", 4)
    if ok: break
ok = ok and wait_for("New session in", 60)
print("picker_seen:", ok)
snap("repro-picker")
if ok:
    os.write(master, PICK.encode())
    for i in range(10):
        pump(2.5)
        snap(f"repro-load-{i}")
    os.write(master, b"\x1b")
    pump(3)
    snap("repro-after-esc")
os.kill(proc.pid, signal.SIGKILL)
proc.wait()
print("done")
