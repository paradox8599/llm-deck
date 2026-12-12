"""Run with python3 tests/smoke-pty.py [path-to-bun] from the project root."""
import sys

# This harness drives a real POSIX pty and process group. On Windows the imports
# below (pty/fcntl/termios) do not exist, so report a clean skip instead.
if sys.platform == "win32":
    print("SKIP tests/smoke-pty.py: requires a POSIX pty", file=sys.stderr)
    sys.exit(0)

import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import termios
import time


def check(columns, rows, exit_signal=None):
    master, slave = pty.openpty()
    def resize(width, height):
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))

    resize(columns, rows)
    before = termios.tcgetattr(slave)
    command = ["run", "src/cli.ts", "--mock"] if exit_signal else ["run", "mock"]
    proc = subprocess.Popen([sys.argv[1] if len(sys.argv) > 1 else "bun", *command], stdin=slave, stdout=slave,
                            stderr=slave, start_new_session=True,
                            env={**os.environ, "TERM": "xterm-256color", "COLORTERM": "truecolor"})
    capture = bytearray()

    def drain(seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            waiting = max(0, deadline - time.monotonic())
            if not select.select([master], [], [], waiting)[0]:
                break
            try:
                data = os.read(master, 65536)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            capture.extend(data)

    def wait_for(mark, offset=0, ignore_spaces=False):
        def normalize(data):
            return data.replace(b" ", b"") if ignore_spaces else data
        def painted_text():
            return normalize(re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", capture[offset:]))
        expected = normalize(mark.encode())
        deadline = time.monotonic() + 6
        while expected not in painted_text() and time.monotonic() < deadline and proc.poll() is None:
            drain(.1)
        assert expected in painted_text(), (mark, painted_text().decode(errors="replace").strip()[:2000])

    def key(data, mark=None):
        offset = len(capture)
        os.write(master, data)
        if mark:
            wait_for(mark, offset)
        else:
            drain(.18)

    try:
        wait_for("LLM DECK")
        wait_for("最近请求")
        wait_for("[1] 无限制")
        wait_for("综合运行统计")
        if columns >= 160:
            wait_for("最近事件")
        if columns >= 100:
            assert re.search(r"[\u2801-\u28ff]", capture.decode(errors="replace")), "empty Braille plots"
            wait_for("峰")
        key(b"\r", "请求详情")
        if columns >= 100:
            wait_for("Checkpoints")
        key(b"4")
        key(b"\t")
        key(b"\x1b", "最近请求")
        key(b"\t", "每日统计")
        tab_start = len(capture)
        key(b"\t", "模型统计")
        if columns >= 120:
            # The terminal only repaints changed cells, skipping spaces shared with F2.
            for column in ("累计 In / Out", "Prefill P50/P95", "Decode 均/P50", "输入 (缓存%)", "总耗时"):
                wait_for(column, tab_start, ignore_spaces=True)
        key(b"m")
        key(b"G")
        key(b"\r", "请求详情")
        key(b"\x1b", "模型统计")
        key(b"\t", "缓存快照")
        if columns >= 100:
            wait_for("GPU%")
        key(b" ", "已暂停")
        resize(76, 29)
        os.kill(proc.pid, signal.SIGWINCH)
        drain(.3)
        key(b"\t", "最近请求")
        key(b"4", "静音")
        key(b"r")
        if exit_signal:
            os.kill(proc.pid, exit_signal)
        else:
            os.write(master, b"q")
        deadline = time.monotonic() + 8
        while proc.poll() is None and time.monotonic() < deadline:
            drain(.1)
        assert proc.poll() == 0, (proc.poll(), bytes(capture[-2500:]))
        drain(.1)
        assert b"\x1b[?1049l" in capture, "alternate screen was not restored"
        after = termios.tcgetattr(slave)
        assert after[3] & (termios.ICANON | termios.ECHO) == before[3] & (termios.ICANON | termios.ECHO)
        try:
            os.killpg(proc.pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise AssertionError("process group still exists")
        print(f"PASS {columns}x{rows} mock: tabs, charts, modal, resize, {exit_signal.name if exit_signal else 'q'}, terminal restored")
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        os.close(master)
        os.close(slave)


if __name__ == "__main__":
    check(237, 70, signal.SIGINT)
    check(120, 40)
    check(74, 28, signal.SIGTERM)
