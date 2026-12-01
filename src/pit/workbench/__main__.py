"""Entry point: ``python -m pit.workbench`` or ``openlaps-workbench``."""

from __future__ import annotations

import argparse
import asyncio
import logging
import signal
import sys

from pit.workbench.service import WorkbenchSettings, run_service


def main(argv: list[str] | None = None) -> int:
    """Run the workbench until SIGTERM/SIGINT."""
    parser = argparse.ArgumentParser(prog="openlaps-workbench", description=__doc__)
    parser.add_argument("--log-level", default="INFO", help="python logging level name")
    args = parser.parse_args(argv)
    logging.basicConfig(
        level=getattr(logging, args.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        settings = WorkbenchSettings.from_env()
    except (OSError, ValueError) as exc:
        print(f"openlaps-workbench: {exc}", file=sys.stderr)
        return 2
    return asyncio.run(_run(settings))


async def _run(settings: WorkbenchSettings) -> int:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, _request_stop, stop, signum)
    await run_service(settings, stop)
    return 0


def _request_stop(stop: asyncio.Event, signum: int) -> None:
    logging.getLogger("pit.workbench").info("received signal %d, shutting down", signum)
    stop.set()


if __name__ == "__main__":
    sys.exit(main())
