"""Operator-requested clipboard capture without exposing desktop sockets to tools."""
from __future__ import annotations

import asyncio
import contextlib
import os
from pathlib import Path
import shutil
import tempfile

MAX_BYTES = 16 * 1024 * 1024
IMAGE_TYPES = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}


def interactive_pid(pid: int) -> bool:
    for number in (0, 1):
        try:
            fd = os.open(f"/proc/{pid}/fd/{number}", os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY)
            try:
                if not os.isatty(fd):
                    return False
            finally:
                os.close(fd)
        except OSError:
            return False
    return True


async def capture_command(command: list[str], *, limit: int, output=None) -> bytes:
    process = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    assert process.stdout is not None
    chunks, count = [], 0
    try:
        async with asyncio.timeout(5):
            while chunk := await process.stdout.read(65_536):
                count += len(chunk)
                if count > limit:
                    raise ValueError("Clipboard item is too large")
                if output is None:
                    chunks.append(chunk)
                else:
                    output.write(chunk)
            if await process.wait() != 0:
                raise ValueError("Clipboard item unavailable")
        return b"".join(chunks)
    finally:
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
            await process.wait()


async def capture(directory: Path) -> dict:
    """Stage the explicitly pasted item; control replies contain paths, not bytes."""
    if os.environ.get("WAYLAND_DISPLAY"):
        executable = shutil.which("wl-paste", path="/usr/bin:/bin")
        if not executable:
            raise ValueError("wl-paste required for Wayland clipboard input")
        offered = (await capture_command([executable, "--list-types"], limit=4096)).decode("ascii").splitlines()
        mime = next((item for item in IMAGE_TYPES if item in offered), None)
        if mime is None:
            mime = next((item for item in ("text/plain;charset=utf-8", "text/plain") if item in offered), None)
        command = [executable, "--no-newline", "--type", mime] if mime else None
    elif os.environ.get("DISPLAY"):
        executable = shutil.which("xclip", path="/usr/bin:/bin")
        if not executable:
            raise ValueError("xclip required for X11 clipboard input")
        base = [executable, "-selection", "clipboard", "-o", "-target"]
        offered = (await capture_command([*base, "TARGETS"], limit=4096)).decode("ascii").splitlines()
        mime = next((item for item in IMAGE_TYPES if item in offered), None)
        if mime is None:
            mime = next((item for item in ("UTF8_STRING", "text/plain;charset=utf-8", "text/plain") if item in offered), None)
        command = [*base, mime] if mime else None
    else:
        raise ValueError("No operator desktop clipboard available")
    if command is None:
        return {"kind": "empty"}
    assert mime is not None
    path = None
    try:
        with tempfile.NamedTemporaryFile(prefix="paste-", suffix=IMAGE_TYPES.get(mime, ".txt"),
                                         dir=directory, delete=False) as stream:
            path = Path(stream.name)
            await capture_command(command, limit=MAX_BYTES, output=stream)
            stream.flush()
            os.fchmod(stream.fileno(), 0o600)
        if path.stat().st_size == 0:
            path.unlink()
            return {"kind": "empty"}
        return {"kind": "image" if mime in IMAGE_TYPES else "text", "path": str(path)}
    except BaseException:
        if path is not None:
            path.unlink(missing_ok=True)
        raise
