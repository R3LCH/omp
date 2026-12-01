"""Exercise canonical Gate recovery with real local TCP streams, never accounts."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import sys
import threading

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import gate
from tests import scenarios as laboratory


async def until(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(0.002)


@asynccontextmanager
async def monitoring(controller):
    task = asyncio.create_task(controller.monitor(0.003))
    try:
        yield task
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def refused(connect):
    try:
        _, writer, header = await connect()
    except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError):
        return
    try:
        assert header.startswith(b"HTTP/1.1 503"), header
    finally:
        await laboratory.privacy.close_writer(writer)


async def recovery():
    async with laboratory.laboratory() as (controller, state, connect, closed):
        async with monitoring(controller):
            await asyncio.sleep(0.06)
            assert controller.phase == "BLOCKED" and state["requests"] == 0
            await refused(connect)
            await controller.arm()
            reader, writer, header = await connect()
            assert header.startswith(b"HTTP/1.1 200")
            await laboratory.exchange(reader, writer)
            state["ip"] = "1.1.1.1"
            assert not await controller.check(controller.generation)
            await laboratory.eof(reader)
            await asyncio.wait_for(closed.get(), 2)
            await laboratory.privacy.close_writer(writer)
            before = state["requests"]
            await refused(connect)
            assert state["requests"] == before
            state["ip"] = laboratory.PIN
            await until(lambda: controller.phase == "ARMED")
            assert controller.approved == frozenset({laboratory.PIN})
            assert state["requests"] == before  # No replay or automatic upstream request.
            reader, writer, header = await connect()
            assert header.startswith(b"HTTP/1.1 200")
            await laboratory.exchange(reader, writer)
            controller.trip("operator-blocked")
            await laboratory.eof(reader)
            await laboratory.privacy.close_writer(writer)
            await asyncio.sleep(0.15)
            assert controller.phase == "TRIPPED" and controller.reason == "operator-blocked"
            await refused(connect)
            assert state["requests"] == before + 1


async def rejected_observations():
    observed = {"mode": "approved", "calls": 0}
    def witness(_proxy):
        observed["calls"] += 1
        if observed["mode"] == "down":
            raise OSError("Local fixture witness unavailable")
        if observed["mode"] == "empty":
            return frozenset()
        return frozenset({laboratory.PIN if observed["mode"] == "approved" else "1.1.1.1"})
    async with laboratory.laboratory(witness=witness) as (controller, state, connect, closed):
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        observed["mode"] = "down"
        assert not await controller.check(controller.generation)
        await laboratory.eof(reader)
        await asyncio.wait_for(closed.get(), 2)
        await laboratory.privacy.close_writer(writer)
        async with monitoring(controller):
            for mode in ("down", "unknown", "empty"):
                observed["mode"] = mode
                calls = observed["calls"]
                await until(lambda: observed["calls"] >= calls + 2)
                assert controller.phase == "TRIPPED"
                await refused(connect)
                assert state["requests"] == 1
                assert controller.approved == frozenset({laboratory.PIN})
            observed["mode"] = "approved"
            await until(lambda: controller.phase == "ARMED")
            assert state["requests"] == 1


async def manual_race():
    started, release = threading.Event(), threading.Event()
    observed = {"mode": "approved", "hold": False}
    def witness(_proxy):
        snapshot, hold = observed["mode"], observed["hold"]
        if hold:
            started.set()
            if not release.wait(3):
                raise TimeoutError("Fixture witness release missing")
        if snapshot == "down":
            raise OSError("Local fixture witness unavailable")
        return frozenset({laboratory.PIN})
    async with laboratory.laboratory(witness=witness) as (controller, state, connect, _closed):
        await controller.arm()
        observed["mode"] = "down"
        assert not await controller.check(controller.generation)
        observed.update(mode="approved", hold=True)
        pending = None
        try:
            async with monitoring(controller):
                assert await asyncio.to_thread(started.wait, 2)
                pending = asyncio.create_task(connect())
                await until(pending.done)
                assert state["requests"] == 0
                # This earlier operator arm waits on the in-flight probe lock.
                queued_arm = asyncio.create_task(controller.arm())
                await asyncio.sleep(0)
                controller.trip("operator-blocked")
                observed["hold"] = False
                release.set()
                try:
                    await queued_arm
                except ValueError:
                    pass
                else:
                    raise AssertionError("An older queued arm overwrote manual trip")
                try:
                    _, writer, header = await pending
                except (asyncio.IncompleteReadError, ConnectionResetError):
                    pass
                else:
                    assert header.startswith(b"HTTP/1.1 503")
                    await laboratory.privacy.close_writer(writer)
                await asyncio.sleep(0.15)
                assert controller.phase == "TRIPPED" and controller.reason == "operator-blocked"
                assert state["requests"] == 0
                await controller.arm()
                reader, writer, header = await connect()
                assert header.startswith(b"HTTP/1.1 200")
                await laboratory.exchange(reader, writer)
                await laboratory.privacy.close_writer(writer)
        finally:
            release.set()
            if pending and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)


async def stale_check():
    for result in ("down", "unknown", "approved"):
        started, release = threading.Event(), threading.Event()
        observed = {"hold": False}
        def witness(_proxy):
            hold = observed["hold"]
            if hold:
                started.set()
                if not release.wait(3):
                    raise TimeoutError("Fixture witness release missing")
                if result == "down":
                    raise OSError("Local fixture witness unavailable")
            return frozenset({"1.1.1.1" if hold and result == "unknown" else laboratory.PIN})
        async with laboratory.laboratory(witness=witness) as (controller, state, connect, _closed):
            await controller.arm()
            observed["hold"] = True
            pending = asyncio.create_task(controller.check(controller.generation))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                controller.trip("operator-blocked")
                observed["hold"] = False
                release.set()
                assert not await pending
                async with monitoring(controller):
                    await asyncio.sleep(0.15)
                    assert controller.phase == "TRIPPED" and controller.reason == "operator-blocked"
                    await refused(connect)
                    assert state["requests"] == 0
            finally:
                release.set()
                if not pending.done():
                    pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)


async def persistence():
    async with laboratory.laboratory() as (controller, state, connect, _closed):
        await controller.arm()
        state["down"] = True
        assert not await controller.check(controller.generation)
        state["down"] = False
        controller.state_path = controller.state_path.parent
        async with monitoring(controller) as task:
            try:
                await asyncio.wait_for(asyncio.shield(task), 2)
            except OSError:
                pass
            else:
                raise AssertionError("Persistence failure was silently treated as recovery")
            assert controller.phase == "TRIPPED" and controller.reason == "state-store-unavailable"
            await refused(connect)
            assert state["requests"] == 0
        async with monitoring(controller):
            await asyncio.sleep(0.15)
            assert controller.phase == "TRIPPED" and state["requests"] == 0


async def cancellation():
    started, release = threading.Event(), threading.Event()
    observed = {"hold": False}
    def witness(_proxy):
        if observed["hold"]:
            started.set()
            if not release.wait(3):
                raise TimeoutError("Fixture witness release missing")
        return frozenset({laboratory.PIN})
    async with laboratory.laboratory(witness=witness) as (controller, state, connect, _closed):
        await controller.arm()
        # A real failed witness, not a forged public state, starts recovery.
        original = controller.witness
        def unavailable(_proxy):
            raise OSError("Local fixture transport unavailable")
        controller.witness = unavailable
        assert not await controller.check(controller.generation)
        controller.witness = original
        observed["hold"] = True
        try:
            async with monitoring(controller) as task:
                assert await asyncio.to_thread(started.wait, 2)
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                release.set()
            observed["hold"] = False
            async with monitoring(controller):
                await asyncio.sleep(0.15)
                assert controller.phase == "TRIPPED"
                await refused(connect)
                assert state["requests"] == 0
        finally:
            release.set()


async def no_queue():
    started, release = threading.Event(), threading.Event()
    observed = {"mode": "approved", "hold": False}
    def witness(_proxy):
        snapshot, hold = observed["mode"], observed["hold"]
        if hold:
            started.set()
            if not release.wait(3):
                raise TimeoutError("Fixture witness release missing")
        if snapshot == "down":
            raise OSError("Local fixture witness unavailable")
        return frozenset({laboratory.PIN})
    async with laboratory.laboratory(witness=witness) as (controller, state, connect, _closed):
        await controller.arm()
        observed["mode"] = "down"
        assert not await controller.check(controller.generation)
        observed.update(mode="approved", hold=True)
        pending = None
        try:
            async with monitoring(controller):
                assert await asyncio.to_thread(started.wait, 2)
                pending = asyncio.create_task(connect())
                await asyncio.sleep(0.02)
                assert state["requests"] == 0
                observed["hold"] = False
                release.set()
                await until(lambda: controller.phase == "ARMED")
                _, writer, header = await pending
                try:
                    assert header.startswith(b"HTTP/1.1 503"), header
                    assert state["requests"] == 0
                finally:
                    await laboratory.privacy.close_writer(writer)
                reader, writer, header = await connect()
                assert header.startswith(b"HTTP/1.1 200")
                await laboratory.exchange(reader, writer)
                await laboratory.privacy.close_writer(writer)
        finally:
            release.set()
            if pending and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)


NEW_CASES = {
    "no-queue": no_queue,
    "recovery": recovery, "observations": rejected_observations,
    "manual-race": manual_race, "stale-check": stale_check,
    "persistence": persistence, "cancellation": cancellation,
}
OLD_CASES = {
    "legacy-drift": laboratory.drift, "legacy-loss": laboratory.loss,
    "legacy-cancellation": laboratory.cancellation,
    "legacy-persistence": laboratory.persistence, "legacy-stale-dns": laboratory.stale_dns,
    "legacy-slow-probe": laboratory.slow_probe, "legacy-destinations": laboratory.destinations,
    "legacy-approved-set": laboratory.approved_set,
}

if __name__ == "__main__":
    case = sys.argv[1]
    if case in NEW_CASES:
        # Shorter policy intervals only; real socket and generation behavior is unchanged.
        setattr(gate, "RECOVERY_DELAY", 0.01)
        setattr(gate, "RECOVERY_MAX_DELAY", 0.04)
        asyncio.run(NEW_CASES[case]())
    else:
        asyncio.run(OLD_CASES[case]())
