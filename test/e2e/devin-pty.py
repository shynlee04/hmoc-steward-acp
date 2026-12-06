#!/usr/bin/env python3
"""Real-PTY end-to-end drive of the hosted Devin route inside OpenCode V2.

Spawns the installed V2 binary (~/.bun/bin/opencode) on a 140x40 pty with
DEVIN_BIN pointed at the scripted fake ACP server (test/fake-acp.ts), feeds the
pty through pyte.Screen, and writes probe evidence (screen text, cell dump,
PNG, receipt) under .planning/phases/devin-hosted-session/probes/.
Exits non-zero if any journey marker is missing.
"""
import codecs
import fcntl
import hashlib
import json
import os
import pathlib
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / ".planning/phases/devin-hosted-session/probes"
HOST = pathlib.Path(os.environ.get("OPENCODE_BIN", pathlib.Path.home() / ".opencode/bin/opencode"))
FAKE = ROOT / "test/fake-acp.ts"
COLS, ROWS = 140, 40

SECRET = re.compile(r"(sk-[A-Za-z0-9_\-]{8,}|xox[bap]-[A-Za-z0-9\-]{8,}|AKIA[A-Z0-9]{16}|ghp_[A-Za-z0-9]{20,})")


def redact(text):
    return SECRET.sub("<redacted>", text)


class Terminal:
    def __init__(self, env_extra):
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        self.proc = subprocess.Popen(
            [str(HOST)],
            cwd=ROOT,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
            env=dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor", **env_extra),
        )
        os.close(slave)
        import pyte

        self.screen = pyte.Screen(COLS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.raw = open(OUT / "terminal.raw", "wb")
        self.started = time.monotonic()

    def pump(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            ready = select.select([self.master], [], [], min(0.1, max(0, deadline - time.monotonic())))[0]
            if not ready:
                continue
            try:
                data = os.read(self.master, 65536)
            except OSError:
                break
            if not data:
                break
            self.raw.write(data)
            self.raw.flush()
            self.stream.feed(data)

    def text(self):
        return "\n".join(self.screen.display)

    def wait_for(self, marker, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump(0.2)
            if marker in self.text():
                return True
            if self.proc.poll() is not None:
                return False
        return False

    def send(self, data: bytes, label=""):
        os.write(self.master, data)
        if label:
            receipt["actions"].append({"t": round(time.monotonic() - self.started, 3), "action": label, "bytes_hex": data.hex()})

    def type(self, text, label=""):
        self.send(text.encode("utf-8"), label or f"type:{text}")

    def key(self, name, label=""):
        keys = {
            "enter": b"\r",
            "esc": b"\x1b",
            "ctrl+p": b"\x10",
            "down": b"\x1b[B",
            "1": b"1",
        }
        self.send(keys[name], label or f"key:{name}")

    def cell_text(self, needle):
        for y in range(ROWS):
            line = "".join(self.screen.buffer[y][x].data for x in range(COLS))
            if needle in line:
                return y, line
        return None, ""

    def fg_of_line(self, needle):
        y, _ = self.cell_text(needle)
        if y is None:
            return None
        for x in range(COLS):
            cell = self.screen.buffer[y][x]
            if cell.data.strip():
                return cell.fg
        return None

    def snap(self, name):
        from PIL import Image, ImageDraw, ImageFont

        lines = [redact(line) for line in self.screen.display]
        cells = [[self.screen.buffer[y][x]._asdict() for x in range(COLS)] for y in range(ROWS)]
        (OUT / f"{name}.cells.json").write_text(json.dumps(cells))
        (OUT / f"{name}.screen.txt").write_text("\n".join(lines))
        try:
            font = ImageFont.truetype("/System/Library/Fonts/Menlo.ttc", 14)
        except OSError:
            font = ImageFont.load_default()
        image = Image.new("RGB", (COLS * 9, ROWS * 18 + 24), "#101010")
        draw = ImageDraw.Draw(image)
        palette = {"default": "#cccccc", "black": "#000000", "red": "#cd0000", "green": "#00cd00",
                   "brown": "#cdcd00", "blue": "#0000ee", "magenta": "#cd00cd", "cyan": "#00cdcd", "white": "#e5e5e5"}
        for y, row in enumerate(cells):
            for x, cell in enumerate(row):
                fg = cell["fg"]
                bg = cell["bg"]
                fg_hex = "#" + fg if re.fullmatch(r"[0-9a-fA-F]{6}", str(fg)) else palette.get(str(fg), "#cccccc")
                bg_hex = "#" + bg if re.fullmatch(r"[0-9a-fA-F]{6}", str(bg)) else palette.get(str(bg), "#101010")
                if cell["reverse"]:
                    fg_hex, bg_hex = bg_hex, fg_hex
                draw.rectangle((x * 9, y * 18 + 24, x * 9 + 8, y * 18 + 41), fill=bg_hex)
                if cell["data"].strip():
                    draw.text((x * 9, y * 18 + 23), cell["data"], fill=fg_hex, font=font)
        image.save(OUT / f"{name}.png")
        step = {"name": name, "t": round(time.monotonic() - self.started, 3),
                "png_sha256": hashlib.sha256((OUT / f"{name}.png").read_bytes()).hexdigest(),
                "alive": self.proc.poll() is None}
        receipt["steps"].append(step)
        (OUT / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
        return "\n".join(lines)

    def close(self):
        if self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
                self.proc.wait(timeout=3)
        self.raw.close()
        os.close(self.master)
        receipt["cleanup"] = self.proc.poll() is not None
        receipt["exit_code"] = self.proc.returncode


receipt = {"runtime": "BLOCKED", "proved": [], "steps": [], "actions": [], "cleanup": False,
           "coverage": "real-pty-TUI", "journey": "devin-hosted-session",
           "host": str(HOST), "devin_bin": str(FAKE), "dimensions": [COLS, ROWS]}


def check(name, condition, detail=""):
    if condition:
        receipt["proved"].append(name)
    else:
        receipt["failed"] = receipt.get("failed", []) + [{"check": name, "detail": detail}]
    return condition


def slash_devin(term, tag):
    term.type("/devin", f"slash-devin:{tag}")
    # the first enter can only accept the autocomplete; keep submitting
    # until the hosted route's picker hint renders or a bound session
    # remounts directly (reentry can skip the picker entirely)
    for i in range(4):
        term.key("enter", f"enter:slash-{i}:{tag}")
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            term.pump(0.2)
            text = term.text()
            if "pick a Devin session" in text:
                # move past "+ New session" onto the first real session row, then choose
                term.key("down", f"down:{tag}")
                term.key("enter", f"enter:choose:{tag}")
                return term.wait_for("Message Devin", 15)
            if "Message Devin" in text:
                return True
            if term.proc.poll() is not None:
                return False
    return False


def main():
    (OUT / "wire.ndjson").unlink(missing_ok=True)
    env = {
        "DEVIN_BIN": str(FAKE),
        "FAKE_ACP_SCENARIO": "journey",
        "FAKE_ACP_SESSIONS": str(OUT / "sessions.json"),
        "FAKE_ACP_LOG": str(OUT / "wire.ndjson"),
    }
    term = Terminal(env)
    try:
        ok = True
        term.wait_for("opencode", 60) or term.pump(10)
        term.pump(2)
        snap0 = term.snap("00-home")
        ok &= check("home_screen", len(snap0.strip()) > 0)

        mounted = slash_devin(term, "mount")
        mounted = mounted and term.wait_for("fake-session-", 15)
        term.pump(0.5)
        snap1 = term.snap("01-mounted")
        ok &= check("route_mount", mounted and re.search(r"Devin fake-session-", snap1) is not None, snap1[:200])
        session_id = re.search(r"Devin (fake-session-\S+)", snap1)
        session_id = session_id.group(1) if session_id else ""

        term.type("hello devin", "type:prompt")
        term.pump(0.6)
        snap2 = term.snap("02-typed")
        ok &= check("typed_echo", "hello devin" in snap2)

        term.key("enter", "enter:submit")
        streamed = term.wait_for("Allow once", 30)
        snap3 = term.snap("03-permission")
        ok &= check("stream", "Working on it." in snap3)
        ok &= check("plan_checklist", all(m in snap3 for m in ("[x] Understand the request", "[~] Run the work", "[ ] Report back")))
        ok &= check("tool_card", "Ran echo" in snap3)
        ok &= check("permission_card", streamed and all(m in snap3 for m in ("Delete node_modules", "Allow once", "Always allow", "Reject")))
        thought_fg = term.fg_of_line("Thinking about")
        agent_fg = term.fg_of_line("Working on it.")
        ok &= check("thought_muted", thought_fg is not None and thought_fg != agent_fg, f"thought={thought_fg} agent={agent_fg}")

        term.key("1", "answer:allow-once")
        answered = term.wait_for("Permission answered, continuing. Done.", 30)
        snap4 = term.snap("04-answered")
        ok &= check("permission_answered", answered and "Allow once" in snap4)

        term.key("esc", "esc:home")
        term.pump(1.5)
        snap5 = term.snap("05-home")
        ok &= check("esc_home", "Message Devin" not in snap5 and "Devin fake-session" not in snap5, snap5[:200])

        slash_devin(term, "reentry")
        reentry = term.wait_for("hello devin", 30)
        term.pump(0.5)
        snap6 = term.snap("06-reentry")
        ok &= check("reentry_same_session", session_id != "" and "Devin hello devin" in snap6, snap6[:200])
        ok &= check("reentry_entries", reentry and "hello devin" in snap6)

        term.type("second task", "type:postremount")
        term.key("enter", "enter:postremount")
        streamed2 = term.wait_for("Allow once", 30)
        snap6b = term.snap("06b-postremount-permission")
        ok &= check("postremount_stream", "second task" in snap6b and "Working on it." in snap6b, snap6b[:200])
        ok &= check("postremount_permission_card", streamed2 and "Delete node_modules" in snap6b, snap6b[:200])
        term.key("1", "answer:postremount")
        answered2 = term.wait_for("Permission answered, continuing. Done.", 30)
        snap6c = term.snap("06c-postremount-answered")
        wire_so_far = (OUT / "wire.ndjson").read_text() if (OUT / "wire.ndjson").exists() else ""
        perm_responses = len(re.findall(r'"direction": ?"in"[^}]*"srv-perm-1"[^}]*"result"', wire_so_far))
        ok &= check(
            "postremount_permission_answered",
            answered2 and snap6c.count("Permission answered, continuing. Done.") >= 1 and perm_responses >= 2,
            f"responses={perm_responses} " + snap6c[:120],
        )

        term.key("esc", "esc:home2")
        term.pump(1.5)
        term.key("ctrl+p", "palette:open")
        term.pump(1.0)
        term.type("Devin: open session", "palette:filter")
        term.pump(0.8)
        term.key("enter", "palette:choose")
        palette_ok = term.wait_for("Message Devin", 20)
        snap7 = term.snap("07-palette")
        ok &= check("palette_route", palette_ok and "Devin" in snap7.split("\n")[0], snap7[:200])

        wire = (OUT / "wire.ndjson").read_text() if (OUT / "wire.ndjson").exists() else ""
        frames = [json.loads(line) for line in wire.splitlines() if line.strip().startswith("{")]
        reqs = [f["msg"] for f in frames
                if f.get("direction") == "in" and isinstance(f.get("msg"), dict) and "method" in f["msg"]]
        methods = [r.get("method") for r in reqs]
        mount_sids = {r.get("params", {}).get("sessionId") for r in reqs
                      if r.get("method") in ("session/new", "session/load")}
        prompt_sids = {r.get("params", {}).get("sessionId") for r in reqs
                       if r.get("method") == "session/prompt"}
        ok &= check("wire_handshake",
                    "session/list" in methods
                    and any(m in ("session/new", "session/load") for m in methods)
                    and "session/prompt" in methods
                    and '"session/request_permission"' in wire,
                    f"methods={methods}")
        ok &= check("wire_two_prompts_one_session",
                    methods.count("session/prompt") >= 2
                    and len(prompt_sids) == 1
                    and len(mount_sids | prompt_sids) == 1,
                    f"mounts={mount_sids} prompts={prompt_sids}")
        receipt["runtime"] = "PASS" if ok and not receipt.get("failed") else "FAIL"
        return 0 if receipt["runtime"] == "PASS" else 1
    finally:
        term.close()
        receipt["receipt_written"] = True
        (OUT / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    sys.exit(main())
