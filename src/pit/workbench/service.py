"""The workbench service: one port for the page, its history and its live feed.

- ``GET /`` and the built front end (``web/``, built into ``static/``).
- ``GET /api/info``, ``/api/channels``, ``/api/history``, ``/api/sessions``,
  ``/api/laps``, ``/api/sections``: JSON.
- ``GET /api/workbooks`` and ``/api/workbooks/<id>``: the saved sets of
  worksheets (`pit.workbench.workbooks`). They are saved and deleted over
  the WebSocket, because this server's HTTP side reads no request bodies.
- ``GET /health``: liveness, for the compose healthcheck.
- ``/ws``: the sample feed. A page says which channels it shows and whether
  it wants them live or replayed from a past time; samples come back as the
  binary frames `pit.workbench.feed` describes.

Live samples are read from the pit's sourced stream with a consumer that
starts at "new", so the page sees every sample the pit receives, at the
rate the car sent it. A replay reads stored samples from TimescaleDB and
releases them against their own capture times, in the same frames, so the
page cannot tell the two apart. History comes from TimescaleDB through
`pit.workbench.history`.

There is no login, as with Grafana's live view: anyone on the pit network can
read the car and save a workbook. What is refused is a WebSocket opened by a
page from another site (`_same_origin`), because a browser on the pit network
would otherwise let any web page it visits do the same.

Values leave here in display units (`pit.workbench.display`).

Nothing here writes telemetry: the database session is read-only and the
stream consumer is ephemeral and unacknowledged. The only files written are
the workbooks, in the service's data directory.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import mimetypes
import os
import time
import urllib.request
from array import array
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import nats
from google.protobuf.message import DecodeError
from nats.aio.client import Client as NatsClient
from nats.aio.msg import Msg
from nats.js import JetStreamContext, api
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool
from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from core.pb import telemetry_pb2 as pb
from pit.db.dsn import dsn_from_env
from pit.registry_cache import (
    MSG_TYPE_HEADER,
    MSG_TYPE_REGISTRY,
    REGISTRY_SOURCE_CLASS,
    RegistryCache,
)
from pit.workbench import history
from pit.workbench.display import Conversion, DisplayConfig, load_display
from pit.workbench.feed import ChannelTables, ReplayPacer, append_samples
from pit.workbench.workbooks import WorkbookError, WorkbookStore

logger = logging.getLogger(__name__)
# One line per HTTP request and per connection is too much at INFO.
logging.getLogger("websockets.server").setLevel(logging.WARNING)

_FLUSH_INTERVAL_S = 0.05
_STATUS_INTERVAL_S = 1.0
_REGISTRY_SCAN_TIMEOUT_S = 1.0
_REGISTRY_RESCAN_MIN_S = 5.0
# How often a live page is sent new strategy evaluations.
_PIT_POLL_S = 2.0
# Seconds of wall time one replay query covers.
_REPLAY_SLICE_S = 2.0
_REPLAY_SQL = """
SELECT channel, (extract(epoch FROM time) * 1000)::float8, value::float8
FROM v_samples_named
WHERE vehicle_id = %s AND channel = ANY(%s) AND time >= %s AND time < %s
  AND value IS NOT NULL
ORDER BY time
"""
# Where a replay goes on after a stretch with nothing in it. The minute is
# found in the one-minute aggregates, which is quick however much is stored
# after it; the raw samples are then read for that minute alone. Asking the
# raw samples for their earliest time reads every sample to the end of the
# archive.
_REPLAY_NEXT_MINUTE_SQL = """
SELECT (extract(epoch FROM min(time)) * 1000)::float8
FROM v_samples_1m_named
WHERE vehicle_id = %s AND channel = ANY(%s) AND time >= %s
"""
_REPLAY_NEXT_IN_SQL = """
SELECT (extract(epoch FROM min(time)) * 1000)::float8
FROM v_samples_named
WHERE vehicle_id = %s AND channel = ANY(%s) AND time >= %s AND time < %s
  AND value IS NOT NULL
"""
_MINUTE_MS = 60_000.0
# Minutes the aggregates name in which the raw samples have nothing to play,
# after which the replay moves on and looks again from there.
_REPLAY_NEXT_TRIES = 5
# A pit lane that does not cross the start/finish line leaves the lap into the
# pits, the stop and the lap out of them as one lap, under the driver who got
# in. It is two here, as race timing has it: the in lap ends at the pit entry,
# has no time and belongs to the driver who drove it; the lap from the pit
# entry to the next crossing is the stop and the out lap.
_SPLIT_LAPS = """
WITH stops AS MATERIALIZED (
    SELECT vehicle_id, entry_at, exit_at
    FROM v_pit_stops
    WHERE vehicle_id = %(vehicle)s AND stop_type = 'unknown' AND NOT is_open
), laps AS (
    SELECT l.*, s.entry_at, s.exit_at,
           lag(session_lap) OVER before AS lap_before,
           lag(driver) OVER before AS driver_before,
           lag(stint_number) OVER before AS stint_before
    FROM v_session_laps l
    LEFT JOIN LATERAL (
        SELECT min(entry_at) AS entry_at, max(exit_at) AS exit_at
        FROM stops
        WHERE l.lap_kind = 'stop'
          AND entry_at > l.lap_start_at AND exit_at <= l.crossed_at
    ) s ON true
    WHERE l.vehicle_id = %(vehicle)s AND l.session_id IS NOT NULL
      AND l.lap_start_at IS NOT NULL
    WINDOW before AS (PARTITION BY l.session_id ORDER BY l.session_lap)
), split AS (
    SELECT session_id, session_type, track_name, lap_start_at AS began, crossed_at AS ended,
           NULL::timestamptz AS out_at, lap_time_s, lap_kind, clean, driver, stint_number
    FROM laps WHERE entry_at IS NULL
    UNION ALL
    SELECT session_id, session_type, track_name, lap_start_at, entry_at, NULL, NULL, 'in', false,
           CASE WHEN lap_before IS NULL THEN driver ELSE driver_before END,
           CASE WHEN lap_before IS NULL THEN stint_number ELSE stint_before END
    FROM laps WHERE entry_at IS NOT NULL
    UNION ALL
    SELECT session_id, session_type, track_name, entry_at, crossed_at, exit_at,
           extract(epoch FROM crossed_at - entry_at), 'stop', false, driver, stint_number
    FROM laps WHERE entry_at IS NOT NULL
)
"""
_SESSIONS_SQL = (
    _SPLIT_LAPS
    + """
SELECT session_id, session_type, track_name,
       (extract(epoch FROM min(began)) * 1000)::float8,
       (extract(epoch FROM max(ended)) * 1000)::float8,
       count(*)
FROM split
GROUP BY 1, 2, 3
ORDER BY 4 DESC
"""
)
_LAPS_SQL = (
    _SPLIT_LAPS
    + """
SELECT row_number() OVER (ORDER BY ended),
       (extract(epoch FROM began) * 1000)::float8,
       (extract(epoch FROM ended) * 1000)::float8,
       (extract(epoch FROM out_at) * 1000)::float8,
       lap_time_s::float8, lap_kind, clean, driver, stint_number
FROM split
WHERE session_id = %(session)s
ORDER BY ended
"""
)
# Fractions of a lap, not metres: the car's lap distance runs a little short
# or long of the map the sections were drawn on.
_SECTIONS_SQL = """
SELECT name, kind, start_fraction, end_fraction
FROM v_track_sections
WHERE track_name = %s
ORDER BY seq
"""
_MAX_FEED_CHANNELS = 128
_REPLAY_RATES = (0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 20.0)
# A page that stops reading must not grow this without bound.
_MAX_BUFFERED_VALUES = 600_000


@dataclass(frozen=True, slots=True)
class WorkbenchSettings:
    """Deploy-time wiring, all from the environment."""

    nats_url: str
    nats_creds_path: str | None
    stream: str
    vehicle: str
    dsn: str
    host: str
    port: int
    static_dir: Path
    data_dir: Path
    camera_url: str
    session_control_url: str
    notifier_url: str
    alerts_url: str
    display: DisplayConfig = field(default_factory=DisplayConfig)

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> WorkbenchSettings:
        env = os.environ if env is None else env
        vehicle = env.get("OPENLAPS_VEHICLE_ID", "").strip()
        if not vehicle:
            raise ValueError("OPENLAPS_VEHICLE_ID must name the car")
        stream = env.get("OPENLAPS_LIVE_STREAM", "TELE_VEHICLE").strip()
        if not stream:
            raise ValueError("OPENLAPS_LIVE_STREAM must name the pit's sourced stream")
        port = int(env.get("OPENLAPS_WORKBENCH_PORT", "8091"))
        if not 1 <= port <= 65535:
            raise ValueError("OPENLAPS_WORKBENCH_PORT must be between 1 and 65535")
        static_dir = Path(
            env.get("OPENLAPS_WORKBENCH_STATIC", "").strip() or Path(__file__).parent / "static"
        )
        data_dir = Path(
            env.get("OPENLAPS_WORKBENCH_DATA", "").strip()
            or Path.home() / ".local" / "share" / "openlaps" / "workbench"
        )
        return cls(
            nats_url=env.get("OPENLAPS_NATS_URL", "nats://127.0.0.1:4222").strip(),
            nats_creds_path=env.get("OPENLAPS_NATS_CREDS", "").strip() or None,
            stream=stream,
            vehicle=vehicle,
            dsn=dsn_from_env(env),
            host=env.get("OPENLAPS_WORKBENCH_HOST", "0.0.0.0").strip(),
            port=port,
            static_dir=static_dir,
            data_dir=data_dir,
            # `{host}` is replaced by the page with the host it was loaded
            # from, so the same setting works on the pit box and on a laptop.
            camera_url=env.get(
                "OPENLAPS_WORKBENCH_CAMERA_URL",
                "http://{host}:1984/stream.html?src=car_h264&mode=mse",
            ).strip(),
            session_control_url=env.get(
                "OPENLAPS_WORKBENCH_SESSION_URL", "http://{host}:8080/"
            ).strip(),
            # Where this service reads what is firing; empty turns the strip off.
            notifier_url=env.get("OPENLAPS_WORKBENCH_NOTIFIER_URL", "").strip().rstrip("/"),
            # Where the page sends someone to acknowledge an alert.
            alerts_url=env.get("OPENLAPS_WORKBENCH_ALERTS_URL", "http://{host}:8086/").strip(),
            display=load_display(env.get("OPENLAPS_WORKBENCH_CONFIG", "").strip() or None),
        )


class Workbench:
    """The service: shared NATS connection, registry cache and database pool."""

    def __init__(self, settings: WorkbenchSettings) -> None:
        self.settings = settings
        self.cache = RegistryCache()
        self.tables = ChannelTables(self.cache, settings.display)
        self.workbooks = WorkbookStore(settings.data_dir)
        self.nc: NatsClient | None = None
        self.js: JetStreamContext | None = None
        self.pool: AsyncConnectionPool | None = None
        self.clients = 0
        self._last_rescan = float("-inf")
        self._rescan_task: asyncio.Task[None] | None = None

    @property
    def subject_filter(self) -> str:
        return f"tele.{self.settings.vehicle}.>"

    async def run(self, stop: asyncio.Event) -> None:
        settings = self.settings
        options: dict[str, object] = {"max_reconnect_attempts": -1}
        if settings.nats_creds_path:
            options["user_credentials"] = settings.nats_creds_path
        self.nc = await nats.connect(settings.nats_url, **options)
        self.js = self.nc.jetstream()
        self.pool = AsyncConnectionPool(
            settings.dsn,
            min_size=1,
            max_size=4,
            open=False,
            kwargs={
                "options": "-c default_transaction_read_only=on -c statement_timeout=15000",
                "autocommit": True,
            },
        )
        # Not waited for: the page and its live feed work without the
        # database, and history answers 503 until it is reachable.
        await self.pool.open(wait=False)
        try:
            await self.scan_registries()
            async with serve(
                self._client,
                settings.host,
                settings.port,
                process_request=self._http,
                compression=None,
                # A saved workbook arrives as one message.
                max_size=1 << 20,
            ):
                logger.info(
                    "workbench: serving %s on %s:%d (vehicle %s, stream %s)",
                    settings.static_dir,
                    settings.host,
                    settings.port,
                    settings.vehicle,
                    settings.stream,
                )
                await stop.wait()
        finally:
            await self.pool.close()
            await self.nc.close()

    # ---- registries -------------------------------------------------------

    async def scan_registries(self) -> None:
        """Read every registry generation the stream holds."""
        assert self.js is not None
        subject = f"tele.{self.settings.vehicle}.{REGISTRY_SOURCE_CLASS}"
        try:
            subscription = await self.js.subscribe(
                subject,
                stream=self.settings.stream,
                ordered_consumer=True,
                deliver_policy=api.DeliverPolicy.ALL,
            )
        except Exception as exc:  # noqa: BLE001 - reported, retried on demand
            logger.warning("workbench: registry scan could not subscribe: %s", exc)
            return
        try:
            while True:
                try:
                    message = await subscription.next_msg(timeout=_REGISTRY_SCAN_TIMEOUT_S)
                except TimeoutError:
                    break
                self.add_registry(message.data)
        finally:
            try:
                await subscription.unsubscribe()
            except Exception:  # noqa: BLE001 - the scan is complete either way
                pass
        logger.info("workbench: registry generations %s", self.cache.generations() or "none")

    def add_registry(self, payload: bytes) -> None:
        try:
            self.cache.add(payload)
        except DecodeError as exc:
            logger.warning("workbench: undecodable registry: %s", exc)

    def request_rescan(self) -> None:
        """A batch named a generation we do not hold: look for it, not too often."""
        now = time.monotonic()
        if now - self._last_rescan < _REGISTRY_RESCAN_MIN_S:
            return
        if self._rescan_task is not None and not self._rescan_task.done():
            return
        self._last_rescan = now
        self._rescan_task = asyncio.create_task(self.scan_registries())

    def channels(self) -> list[dict[str, object]]:
        """Numeric channels of the newest registry generation, by name, as shown."""
        generations = self.cache.generations()
        if not generations:
            return []
        registry = self.cache.registry(generations[-1])
        assert registry is not None
        display = self.settings.display
        listed: list[dict[str, object]] = []
        if any(channel.name == history.LAP_EVENT_CHANNEL for channel in registry.channels):
            listed.append({"name": history.IN_PIT_CHANNEL, "units": "", "held": True})
        for channel in sorted(registry.channels, key=lambda channel: channel.name):
            if channel.name in history.PIT_CHANNELS:
                continue
            if channel.type == pb.ValueType.STRING:
                continue
            conversion = display.conversion(channel.name, channel.units)
            entry: dict[str, object] = {
                "name": channel.name,
                "units": conversion.to if conversion else channel.units,
            }
            limits = display.limits.get(channel.name)
            if limits is not None:
                entry["limits"] = limits.model_dump(exclude_none=True)
            if channel.name in display.held:
                entry["held"] = True
            if channel.name in display.lap_times:
                entry["format"] = "lap_time"
            listed.append(entry)
        listed.sort(key=lambda entry: str(entry["name"]))
        # What the pit works out. One value an evaluation, so each stands
        # until the next.
        listed.extend(
            {"name": name, "units": units, "held": True}
            for name, (_, units) in history.PIT_CHANNELS.items()
        )
        # Calculated channels, where this car sends what they are made from.
        units = {str(entry["name"]): str(entry["units"]) for entry in listed}
        for name, rule in sorted(display.calculated.items()):
            if rule.ratio.of not in units or rule.ratio.to not in units:
                continue
            listed.append(
                {
                    "name": name,
                    "units": rule.units,
                    "ratio": {
                        "of": rule.ratio.of,
                        "to": rule.ratio.to,
                        "scale": rule.ratio.scale,
                        "over_ms": rule.ratio.over_s * 1000.0,
                        "to_at_least": rule.ratio.to_at_least,
                    },
                }
            )
        return listed

    def conversions(self, names: Iterable[str]) -> dict[str, Conversion | None]:
        """How to show each named channel, from the newest generation that has it."""
        display = self.settings.display
        units: dict[str, str] = {}
        for generation in self.cache.generations():
            registry = self.cache.registry(generation)
            if registry is not None:
                units.update((channel.name, channel.units) for channel in registry.channels)
        return {name: display.conversion(name, units.get(name, "")) for name in names}

    # ---- HTTP -------------------------------------------------------------

    async def _http(self, connection: ServerConnection, request: Request) -> Response | None:
        url = urlsplit(request.path)
        if url.path == "/ws":
            if not _same_origin(request.headers):
                return _json({"error": "cross-origin request denied"}, HTTPStatus.FORBIDDEN)
            return None
        try:
            if url.path == "/health":
                return _json({"status": "ok", "clients": self.clients})
            if url.path == "/api/info":
                return _json(await self._info())
            if url.path == "/api/channels":
                return _json({"channels": self.channels()})
            if url.path == "/api/history":
                return await self._history(parse_qs(url.query))
            if url.path == "/api/alerts":
                return _json(await self._alerts())
            if url.path == "/api/sessions":
                return await self._sessions()
            if url.path == "/api/laps":
                return await self._laps(parse_qs(url.query))
            if url.path == "/api/sections":
                return await self._sections(parse_qs(url.query))
            if url.path == "/api/workbooks":
                return _json({"workbooks": self.workbooks.list()})
            if url.path.startswith("/api/workbooks/"):
                return self._workbook(url.path.removeprefix("/api/workbooks/"))
            if url.path.startswith("/api/"):
                return _json({"error": "not found"}, HTTPStatus.NOT_FOUND)
            return self._static(url.path)
        except Exception:  # noqa: BLE001 - one bad request must not end the service
            logger.exception("workbench: %s failed", url.path)
            return _json({"error": "internal error"}, HTTPStatus.INTERNAL_SERVER_ERROR)

    async def _info(self) -> dict[str, object]:
        assert self.nc is not None
        first_ms: float | None = None
        last_ms: float | None = None
        try:
            reply = await self.nc.request(
                f"$JS.API.STREAM.INFO.{self.settings.stream}", b"", timeout=2.0
            )
            state = json.loads(reply.data).get("state", {})
            if state.get("messages"):
                first_ms = _rfc3339_ms(state.get("first_ts"))
                last_ms = _rfc3339_ms(state.get("last_ts"))
        except Exception as exc:  # noqa: BLE001 - the page works without the extent
            logger.warning("workbench: stream info unavailable: %s", exc)
        return {
            "vehicle": self.settings.vehicle,
            "stream": self.settings.stream,
            "stream_first_ms": first_ms,
            "stream_last_ms": last_ms,
            "server_ms": time.time() * 1000.0,
            "replay_rates": list(_REPLAY_RATES),
            "camera_url": self.settings.camera_url,
            "session_control_url": self.settings.session_control_url,
            "alerts_url": self.settings.alerts_url,
        }

    async def _alerts(self) -> dict[str, object]:
        """What is firing, as the notifier has it. The page cannot ask it directly."""
        base = self.settings.notifier_url
        if not base:
            return {"available": False}

        def read() -> dict:
            with urllib.request.urlopen(f"{base}/alerts", timeout=2.0) as reply:  # noqa: S310
                return json.load(reply)

        try:
            snapshot = await asyncio.to_thread(read)
            active = [
                {
                    "name": str(entry.get("name", "")),
                    "summary": str(entry.get("summary") or ""),
                    "severity": str(entry.get("severity", "")),
                    "age_s": entry.get("age_s"),
                    "acknowledged": entry.get("acked_at") is not None,
                }
                for entry in snapshot["active"]
            ]
            watching = snapshot.get("heartbeat", {}).get("ok")
        except Exception as exc:  # noqa: BLE001 - the strip says the notifier is away
            logger.warning("workbench: notifier unavailable: %s", exc)
            return {"available": True, "reachable": False, "active": []}
        # `watching` is False when Grafana has stopped sending its heartbeat:
        # an empty list then means nothing is being evaluated, not all clear.
        return {"available": True, "reachable": True, "watching": watching, "active": active}

    async def _history(self, query: dict[str, list[str]]) -> Response:
        try:
            channels = [c for c in query.get("channels", [""])[0].split(",") if c]
            from_ms = float(query["from"][0])
            to_ms = float(query["to"][0])
            points = int(query.get("points", ["1200"])[0])
            if not channels or len(channels) > history.MAX_CHANNELS:
                raise ValueError(f"name 1 to {history.MAX_CHANNELS} channels")
            if query.get("detail", ["0"])[0] == "1":
                chosen = history.plan_detail(from_ms, to_ms, len(channels))
            else:
                chosen = history.plan(from_ms, to_ms, points)
        except (KeyError, IndexError, ValueError) as exc:
            return _json({"error": f"bad request: {exc}"}, HTTPStatus.BAD_REQUEST)
        assert self.pool is not None
        apart = {*history.PIT_CHANNELS, history.IN_PIT_CHANNEL}
        sent = [c for c in channels if c not in apart]
        worked_out = [c for c in channels if c in history.PIT_CHANNELS]
        try:
            async with self.pool.connection(timeout=3.0) as conn:
                rows: list[tuple] = []
                if sent:
                    cursor = await conn.execute(
                        history.statement(chosen),
                        history.parameters(chosen, self.settings.vehicle, sent, from_ms, to_ms),
                    )
                    rows = await cursor.fetchall()
                if worked_out:
                    bound = history.pit_parameters(
                        self.settings.vehicle, worked_out, from_ms, to_ms
                    )
                    for sql in (history.PIT_SQL, history.PIT_CARRY_IN_SQL):
                        cursor = await conn.execute(sql, bound)
                        rows = await cursor.fetchall() + rows
                if history.IN_PIT_CHANNEL in channels:
                    bound = history.pit_parameters(self.settings.vehicle, [], from_ms, to_ms)
                    for sql in (history.IN_PIT_SQL, history.IN_PIT_CARRY_IN_SQL):
                        cursor = await conn.execute(sql, bound)
                        rows = history.in_pit_rows(await cursor.fetchall()) + rows
                held = [c for c in sent if c in self.settings.display.held]
                if held:
                    cursor = await conn.execute(
                        history.CARRY_IN_SQL,
                        history.carry_in_parameters(self.settings.vehicle, held, from_ms),
                    )
                    rows = await cursor.fetchall() + rows
        except Exception as exc:  # noqa: BLE001 - reported to the page as unavailable
            logger.warning("workbench: history query failed: %s", exc)
            return _json({"error": "history unavailable"}, HTTPStatus.SERVICE_UNAVAILABLE)
        return _json(history.shape(chosen, channels, rows, self.conversions(channels)))

    async def _rows(self, sql: str, parameters: tuple[object, ...]) -> list[tuple] | None:
        """Rows for a small lookup query, or None while the database is away."""
        assert self.pool is not None
        try:
            async with self.pool.connection(timeout=3.0) as conn:
                cursor = await conn.execute(sql, parameters)
                return await cursor.fetchall()
        except Exception as exc:  # noqa: BLE001 - reported to the page as unavailable
            logger.warning("workbench: lookup query failed: %s", exc)
            return None

    async def _sessions(self) -> Response:
        """Sessions that have laps, newest first."""
        rows = await self._rows(_SESSIONS_SQL, {"vehicle": self.settings.vehicle})
        if rows is None:
            return _json({"error": "sessions unavailable"}, HTTPStatus.SERVICE_UNAVAILABLE)
        return _json(
            {
                "sessions": [
                    {
                        "id": session_id,
                        "type": session_type,
                        "track": track,
                        "start_ms": start_ms,
                        "end_ms": end_ms,
                        "laps": laps,
                    }
                    for session_id, session_type, track, start_ms, end_ms, laps in rows
                ]
            }
        )

    async def _laps(self, query: dict[str, list[str]]) -> Response:
        """The laps of one session, in the order driven."""
        session = query.get("session", [""])[0]
        if not session:
            return _json({"error": "bad request: name a session"}, HTTPStatus.BAD_REQUEST)
        rows = await self._rows(_LAPS_SQL, {"vehicle": self.settings.vehicle, "session": session})
        if rows is None:
            return _json({"error": "laps unavailable"}, HTTPStatus.SERVICE_UNAVAILABLE)
        return _json(
            {
                "laps": [
                    {
                        "lap": lap,
                        "start_ms": start_ms,
                        "end_ms": end_ms,
                        "out_ms": out_ms,
                        "time_s": time_s,
                        "kind": kind,
                        "clean": bool(clean),
                        "driver": driver,
                        "stint": stint,
                    }
                    for lap, start_ms, end_ms, out_ms, time_s, kind, clean, driver, stint in rows
                ]
            }
        )

    async def _sections(self, query: dict[str, list[str]]) -> Response:
        """The named sections of one track, in lap order; none if it has none."""
        track = query.get("track", [""])[0]
        if not track:
            return _json({"error": "bad request: name a track"}, HTTPStatus.BAD_REQUEST)
        rows = await self._rows(_SECTIONS_SQL, (track,))
        if rows is None:
            return _json({"error": "sections unavailable"}, HTTPStatus.SERVICE_UNAVAILABLE)
        return _json(
            {
                "sections": [
                    {"name": name, "kind": kind, "start": start, "end": end}
                    for name, kind, start, end in rows
                ]
            }
        )

    def _workbook(self, workbook_id: str) -> Response:
        try:
            document = self.workbooks.load(workbook_id)
        except WorkbookError as exc:
            return _json({"error": f"bad request: {exc}"}, HTTPStatus.BAD_REQUEST)
        if document is None:
            return _json({"error": "no such workbook"}, HTTPStatus.NOT_FOUND)
        return _json(document)

    def _static(self, path: str) -> Response:
        root = self.settings.static_dir.resolve()
        relative = path.lstrip("/") or "index.html"
        target = (root / relative).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            if not (root / "index.html").is_file():
                return _text(
                    "The workbench front end is not built. Run `npm install && npm run build` "
                    "in web/.",
                    HTTPStatus.NOT_FOUND,
                )
            return _text("not found", HTTPStatus.NOT_FOUND)
        content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        # Built assets carry a content hash in their name; the page does not.
        cache = "public, max-age=31536000, immutable" if "/assets/" in path else "no-cache"
        return _response(HTTPStatus.OK, target.read_bytes(), content_type, cache)

    # ---- WebSocket --------------------------------------------------------

    async def _client(self, connection: ServerConnection) -> None:
        self.clients += 1
        try:
            await _Session(self, connection).run()
        finally:
            self.clients -= 1


class _Session:
    """One page's feed: its channel list, its mode, and the task reading NATS."""

    def __init__(self, workbench: Workbench, connection: ServerConnection) -> None:
        self.workbench = workbench
        self.connection = connection
        self.wanted: dict[str, int] = {}
        self.buffer = array("d")
        self.mode = "stopped"
        self.rate = 1.0
        self.last_epoch_ms = 0.0
        self.batches = 0
        self.samples = 0
        self.dropped = 0
        self._feed: asyncio.Task[None] | None = None

    async def run(self) -> None:
        flusher = asyncio.create_task(self._flush_loop())
        try:
            async for raw in self.connection:
                if isinstance(raw, bytes):
                    continue
                try:
                    request = json.loads(raw)
                    await self._dispatch(request)
                except (ValueError, TypeError, KeyError) as exc:
                    await self._send({"type": "error", "message": f"bad request: {exc}"})
        except ConnectionClosed:
            pass
        finally:
            flusher.cancel()
            await self._stop_feed()

    async def _dispatch(self, request: dict) -> None:
        op = request.get("op")
        if op == "channels":
            names = [str(name) for name in request["channels"]][:_MAX_FEED_CHANNELS]
            self.wanted = {name: index for index, name in enumerate(names)}
            # Buffered samples carry the old indices. The acknowledgement
            # below is ordered after anything already sent, so the page
            # switches lists at exactly the right frame.
            del self.buffer[:]
            await self._send({"type": "channels", "channels": names})
        elif op == "live":
            await self._start(self._run_live(), "live", 1.0)
        elif op == "replay":
            rate = float(request.get("rate", 1.0))
            if rate not in _REPLAY_RATES:
                raise ValueError(f"rate must be one of {_REPLAY_RATES}")
            from_ms = float(request["from_ms"])
            await self._start(self._run_replay(from_ms, rate), "replay", rate)
        elif op in ("workbook.save", "workbook.delete"):
            await self._workbook(op, request)
        elif op == "stop":
            await self._stop_feed()
            self.mode = "stopped"
        else:
            raise ValueError(f"unknown op {op!r}")

    async def _workbook(self, op: str, request: dict) -> None:
        """Save or delete a workbook, and answer under the request's ``ref``."""
        store = self.workbench.workbooks
        reply: dict[str, object] = {"type": "reply", "ref": request.get("ref"), "ok": True}
        try:
            workbook_id = str(request["id"])
            if op == "workbook.save":
                store.save(workbook_id, request.get("document"))
            else:
                store.delete(workbook_id)
        except WorkbookError as exc:
            reply.update(ok=False, error=str(exc))
        except OSError as exc:
            logger.warning("workbench: %s failed: %s", op, exc)
            reply.update(ok=False, error="the pit could not write the workbook")
        await self._send(reply)

    async def _start(self, feed: object, mode: str, rate: float) -> None:
        await self._stop_feed()
        del self.buffer[:]
        self.mode = mode
        self.rate = rate
        self.last_epoch_ms = 0.0
        self._feed = asyncio.create_task(self._guard(feed))
        await self._send({"type": "mode", "mode": mode, "rate": rate})

    async def _guard(self, feed: object) -> None:
        try:
            await feed  # type: ignore[misc]
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - told to the page, which may retry
            logger.warning("workbench: feed ended: %s", exc)
            self.mode = "stopped"
            await self._send({"type": "error", "message": f"feed ended: {exc}"})

    async def _stop_feed(self) -> None:
        feed, self._feed = self._feed, None
        if feed is not None:
            feed.cancel()
            try:
                await feed
            except (asyncio.CancelledError, Exception):  # noqa: BLE001 - it is over either way
                pass

    async def _run_live(self) -> None:
        workbench = self.workbench
        assert workbench.js is not None
        subscription = await workbench.js.subscribe(
            workbench.subject_filter,
            stream=workbench.settings.stream,
            ordered_consumer=True,
            deliver_policy=api.DeliverPolicy.NEW,
        )
        pit = asyncio.create_task(self._run_pit_channels())
        try:
            while True:
                try:
                    message = await subscription.next_msg(timeout=1.0)
                except TimeoutError:
                    continue
                batch = self._parse(message)
                if batch is not None:
                    self._take(batch)
        finally:
            pit.cancel()
            await _quietly(subscription.unsubscribe())

    async def _run_pit_channels(self) -> None:
        """Send what the pit works out as it is stored. It is not on the stream."""
        seen_ms = time.time() * 1000.0
        while True:
            await asyncio.sleep(_PIT_POLL_S)
            names = [name for name in self.wanted if name in history.PIT_CHANNELS]
            if not names:
                continue
            try:
                rows = await self._pit_rows(names, seen_ms, time.time() * 1000.0 + 86_400_000.0)
            except Exception as exc:  # noqa: BLE001 - the next poll tries again
                logger.warning("workbench: strategy poll failed: %s", exc)
                continue
            for channel, t_ms, value in rows:
                seen_ms = max(seen_ms, t_ms + 1.0)
                index = self.wanted.get(channel)
                if index is not None:
                    self.buffer.extend((float(index), t_ms, value))

    async def _pit_rows(
        self, names: list[str], from_ms: float, to_ms: float
    ) -> list[tuple[str, float, float]]:
        """Strategy values in a stretch of time; NaN where one stopped standing."""
        workbench = self.workbench
        assert workbench.pool is not None
        async with workbench.pool.connection(timeout=5.0) as conn:
            cursor = await conn.execute(
                history.PIT_SQL,
                history.pit_parameters(workbench.settings.vehicle, names, from_ms, to_ms),
            )
            return [
                (channel, t_ms, math.nan if value is None else value)
                for channel, t_ms, value, *_ in await cursor.fetchall()
            ]

    async def _run_replay(self, from_ms: float, rate: float) -> None:
        """Play stored samples from ``from_ms`` on, at ``rate`` times real time.

        Read from the database a slice at a time, so a replay can start
        anywhere in the archive and only the wanted channels are read. A
        stretch with no samples (the car was off) is skipped.
        """
        workbench = self.workbench
        assert workbench.pool is not None
        vehicle = workbench.settings.vehicle
        pacer = ReplayPacer(rate)
        slice_ms = _REPLAY_SLICE_S * 1000.0 * max(rate, 1.0)
        position = from_ms
        while True:
            wanted = self.wanted
            if not wanted:
                await asyncio.sleep(0.2)
                continue
            names = list(wanted)
            worked_out = [name for name in names if name in history.PIT_CHANNELS]
            pit_rows = (
                await self._pit_rows(worked_out, position, position + slice_ms)
                if worked_out
                else []
            )
            pits = history.IN_PIT_CHANNEL in wanted
            async with workbench.pool.connection(timeout=5.0) as conn:
                if pits:
                    cursor = await conn.execute(
                        history.IN_PIT_SQL,
                        history.pit_parameters(vehicle, [], position, position + slice_ms),
                    )
                    events = history.in_pit_rows(await cursor.fetchall())
                    pit_rows = [*pit_rows, *(row[:3] for row in events)]
                cursor = await conn.execute(
                    _REPLAY_SQL, (vehicle, names, _utc(position), _utc(position + slice_ms))
                )
                rows = await cursor.fetchall()
                if not rows:
                    following = await _next_sample_ms(conn, vehicle, names, position + slice_ms)
                    if pits:
                        cursor = await conn.execute(
                            history.IN_PIT_NEXT_SQL,
                            history.pit_parameters(
                                vehicle, [], position + slice_ms, position + slice_ms
                            ),
                        )
                        event = await cursor.fetchone()
                        following = min(
                            (t for t in (following, event and event[0]) if t is not None),
                            default=None,
                        )
                    if worked_out:
                        # A session can end long after the car's last sample.
                        cursor = await conn.execute(
                            history.PIT_NEXT_SQL,
                            history.pit_parameters(
                                vehicle, worked_out, position + slice_ms, position + slice_ms
                            ),
                        )
                        evaluated = (await cursor.fetchone())[0]
                        following = min(
                            (t for t in (following, evaluated) if t is not None), default=None
                        )
            if pit_rows:
                rows = sorted([*rows, *pit_rows], key=lambda row: row[1])
            if not rows:
                if following is None:
                    # The end of what is stored: wait for more to arrive.
                    await asyncio.sleep(1.0)
                else:
                    position = following
                continue
            conversions = workbench.conversions(names)
            for channel, t_ms, value in rows:
                wait = pacer.delay(t_ms, time.monotonic())
                if wait > 0.005:
                    await asyncio.sleep(wait)
                index = self.wanted.get(channel)
                if index is None or len(self.buffer) > _MAX_BUFFERED_VALUES:
                    continue
                conversion = conversions[channel]
                if conversion is not None:
                    value = conversion.apply(value)
                self.buffer.extend((float(index), t_ms, value))
                self.samples += 1
                self.last_epoch_ms = t_ms
            position += slice_ms

    def _parse(self, message: Msg) -> pb.SampleBatch | None:
        """A batch ready to decode, or None for a registry or anything unusable."""
        headers = message.headers or {}
        if headers.get(MSG_TYPE_HEADER) == MSG_TYPE_REGISTRY or message.subject.endswith(
            f".{REGISTRY_SOURCE_CLASS}"
        ):
            self.workbench.add_registry(message.data)
            return None
        batch = pb.SampleBatch()
        try:
            batch.ParseFromString(message.data)
        except DecodeError:
            return None
        return batch

    def _take(self, batch: pb.SampleBatch) -> None:
        self.batches += 1
        self.last_epoch_ms = float(batch.batch_epoch_unix_ms)
        if not self.wanted:
            return
        table = self.workbench.tables.table(batch.registry_seq)
        if table is None:
            self.workbench.request_rescan()
            return
        if len(self.buffer) > _MAX_BUFFERED_VALUES:
            self.dropped += 1
            return
        self.samples += append_samples(batch, table, self.wanted, self.buffer)

    async def _flush_loop(self) -> None:
        next_status = time.monotonic()
        while True:
            await asyncio.sleep(_FLUSH_INTERVAL_S)
            if self.buffer:
                payload = self.buffer.tobytes()
                del self.buffer[:]
                try:
                    await self.connection.send(payload)
                except ConnectionClosed:
                    return
            now = time.monotonic()
            if now >= next_status:
                next_status = now + _STATUS_INTERVAL_S
                await self._send(
                    {
                        "type": "status",
                        "mode": self.mode,
                        "rate": self.rate,
                        "epoch_ms": self.last_epoch_ms,
                        "server_ms": time.time() * 1000.0,
                        "batches": self.batches,
                        "samples": self.samples,
                        "dropped": self.dropped,
                    }
                )

    async def _send(self, value: dict[str, object]) -> None:
        try:
            await self.connection.send(json.dumps(value))
        except ConnectionClosed:
            pass


async def _next_sample_ms(
    conn: AsyncConnection, vehicle: str, names: list[str], after_ms: float
) -> float | None:
    """When the named channels next have a sample at or after ``after_ms``.

    None when nothing is stored after it. A time with no sample at it is
    returned when the aggregates keep naming minutes that hold nothing to
    play; the replay looks again from there.
    """
    search = after_ms
    for _ in range(_REPLAY_NEXT_TRIES):
        # A bucket is stamped with its start, so the minute `search` is in counts.
        cursor = await conn.execute(
            _REPLAY_NEXT_MINUTE_SQL, (vehicle, names, _utc(search // _MINUTE_MS * _MINUTE_MS))
        )
        minute = (await cursor.fetchone())[0]
        if minute is None:
            return None
        cursor = await conn.execute(
            _REPLAY_NEXT_IN_SQL,
            (vehicle, names, _utc(max(search, minute)), _utc(minute + _MINUTE_MS)),
        )
        found = (await cursor.fetchone())[0]
        if found is not None:
            return found
        search = minute + _MINUTE_MS
    return search


def _same_origin(headers: Headers) -> bool:
    """Whether a WebSocket was opened by this service's own page, or not by a page.

    Browsers always send Origin when opening a WebSocket and do not apply the
    same-origin rule to it themselves. Tools send none and are let through.
    Repeated headers are refused: nothing honest sends them.
    """
    origins = headers.get_all("Origin")
    if not origins:
        return True
    hosts = headers.get_all("Host")
    if len(origins) != 1 or len(hosts) != 1:
        return False
    host = hosts[0].strip().lower()
    return bool(host) and origins[0].strip().lower() in (f"http://{host}", f"https://{host}")


def _utc(epoch_ms: float) -> datetime:
    return datetime.fromtimestamp(epoch_ms / 1000.0, UTC)


async def _quietly(awaitable: object) -> None:
    try:
        await awaitable  # type: ignore[misc]
    except Exception:  # noqa: BLE001 - cleanup of something already going away
        pass


def _rfc3339_ms(value: object) -> float | None:
    if not isinstance(value, str) or value.startswith("0001-"):
        return None
    # nats-server prints nanoseconds; datetime reads at most microseconds.
    head, _, fraction = value.rstrip("Z").partition(".")
    try:
        parsed = datetime.fromisoformat(f"{head}.{(fraction + '000000')[:6]}+00:00")
    except ValueError:
        return None
    return parsed.timestamp() * 1000.0


def _response(status: HTTPStatus, body: bytes, content_type: str, cache: str) -> Response:
    headers = Headers(
        [
            ("Content-Type", content_type),
            ("Content-Length", str(len(body))),
            ("Cache-Control", cache),
            ("Connection", "close"),
        ]
    )
    return Response(status.value, status.phrase, headers, body)


def _json(value: object, status: HTTPStatus = HTTPStatus.OK) -> Response:
    return _response(status, json.dumps(value).encode(), "application/json", "no-store")


def _text(value: str, status: HTTPStatus) -> Response:
    return _response(status, value.encode(), "text/plain; charset=utf-8", "no-store")


async def run_service(settings: WorkbenchSettings, stop: asyncio.Event) -> None:
    await Workbench(settings).run(stop)
