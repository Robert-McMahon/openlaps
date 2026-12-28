"""The workbench: history planning, frames, pacing, display units, access and the service."""

from __future__ import annotations

import asyncio
import json
import math
import socket as sockets
import threading
import urllib.request
from array import array
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import nats
import psycopg
import pytest
import yaml
from psycopg.conninfo import make_conninfo
from websockets.asyncio.client import connect
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus

from core.config import load_profile
from core.pb import telemetry_pb2 as pb
from pit.db.migrate import apply_migrations
from pit.registry_cache import (
    MSG_TYPE_HEADER,
    MSG_TYPE_REGISTRY,
    REGISTRY_SOURCE_CLASS,
    RegistryCache,
)
from pit.workbench import history
from pit.workbench.display import DisplayConfig, DisplayConfigError, load_display
from pit.workbench.feed import ChannelTables, ReplayPacer, append_samples
from pit.workbench.service import WorkbenchSettings, _same_origin, run_service
from pit.workbench.workbooks import SHIPPED_DIR, WorkbookError, WorkbookStore

REPO = Path(__file__).resolve().parents[1]
VEHICLE = "example-club-racer"


def _free_port() -> int:
    with sockets.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@pytest.mark.parametrize(
    ("span_ms", "source", "bucket_ms"),
    [
        (10_000, history.SOURCE_RAW, 0.0),
        (300_000, history.SOURCE_RAW_BUCKETED, 200.0),
        (3_600_000, history.SOURCE_SECOND, 3_000),
        (36 * 3_600_000, history.SOURCE_MINUTE, 120_000),
    ],
)
def test_history_plan_picks_the_coarsest_relation_that_fills_the_screen(span_ms, source, bucket_ms):
    chosen = history.plan(0, span_ms, 1500)
    assert (chosen.source, chosen.bucket_ms) == (source, bucket_ms)


def test_history_plan_rejects_an_empty_range_and_absurd_point_counts():
    with pytest.raises(ValueError):
        history.plan(10, 10, 100)
    with pytest.raises(ValueError):
        history.plan(0, 1000, history.MAX_POINTS + 1)


def test_history_shape_groups_rows_by_channel_and_keeps_asked_for_empties():
    chosen = history.HistoryPlan(history.SOURCE_SECOND, 1000)
    rows = [
        ("car.rpm", 1000.0, 3000.0, 2900.0, 3100.0),
        ("car.rpm", 2000.0, 3200.0, 3150.0, 3300.0),
    ]
    body = history.shape(chosen, ["car.rpm", "car.map"], rows)
    assert body["series"]["car.rpm"] == {
        "t": [1000.0, 2000.0],
        "avg": [3000.0, 3200.0],
        "min": [2900.0, 3150.0],
        "max": [3100.0, 3300.0],
    }
    assert body["series"]["car.map"]["t"] == []


def test_history_shape_sends_raw_samples_without_a_spread():
    chosen = history.HistoryPlan(history.SOURCE_RAW, 0.0)
    body = history.shape(chosen, ["car.rpm"], [("car.rpm", 1000.0, 3000.0, 3000.0, 3000.0)])
    assert body["series"]["car.rpm"] == {"t": [1000.0], "avg": [3000.0]}


def test_history_shape_keeps_the_moment_a_strategy_value_ends():
    fuel = "strategy.fuel_remaining_l"
    rows = [
        (fuel, 1000.0, 83.0, 83.0, 83.0),
        (fuel, 2000.0, None, None, None),
        ("car.rpm", 2000.0, None, None, None),
    ]
    chosen = history.HistoryPlan(history.SOURCE_SECOND, 1000)
    series = history.shape(chosen, [fuel, "car.rpm"], rows)["series"]
    assert series[fuel] == {
        "t": [1000.0, 2000.0],
        "avg": [83.0, None],
        "min": [83.0, None],
        "max": [83.0, None],
    }
    assert series["car.rpm"]["t"] == []


def test_lap_detail_is_every_sample_for_an_ordinary_lap():
    chosen = history.plan_detail(0, 90_000, 24)
    assert chosen == history.HistoryPlan(history.SOURCE_RAW, 0.0)


def test_lap_detail_buckets_a_long_lap_to_stay_under_the_row_limit():
    # A half-hour lap under a red flag, at up to 100 Hz on 24 channels.
    span_ms = 30 * 60_000
    chosen = history.plan_detail(0, span_ms, 24)
    assert chosen.source == history.SOURCE_RAW_BUCKETED
    assert chosen.bucket_ms >= 20.0
    assert span_ms / chosen.bucket_ms * 24 <= history.RAW_ROW_LIMIT


def test_lap_detail_rejects_an_empty_range():
    with pytest.raises(ValueError):
        history.plan_detail(10, 10, 3)


def _registry() -> pb.ChannelRegistry:
    registry = pb.ChannelRegistry(registry_seq=7)
    registry.channels.add(id=1, name="car.rpm", type=pb.ValueType.UINT)
    registry.channels.add(
        id=2, name="car.coolant_temp", type=pb.ValueType.UINT, scale=0.1, offset=-40
    )
    registry.channels.add(id=3, name="car.brake_pedal_switch", type=pb.ValueType.BOOL)
    registry.channels.add(id=4, name="lap.driver", type=pb.ValueType.STRING)
    return registry


def test_append_samples_sends_only_wanted_numeric_channels_in_physical_units():
    cache = RegistryCache()
    cache.add_registry(_registry())
    table = ChannelTables(cache).table(7)
    batch = pb.SampleBatch(registry_seq=7, batch_epoch_unix_ms=1_000_000, format_version=1)
    batch.samples.add(channel_id=1, t_offset_us=5_000, u=4200)
    batch.samples.add(channel_id=2, t_offset_us=6_000, u=1300)
    batch.samples.add(channel_id=3, t_offset_us=7_000, b=True)
    batch.samples.add(channel_id=4, t_offset_us=8_000, s="Jake")
    out = array("d")
    wanted = {"car.coolant_temp": 0, "car.brake_pedal_switch": 1, "lap.driver": 2}

    assert append_samples(batch, table, wanted, out) == 2
    assert list(out) == [0.0, 1_000_006.0, pytest.approx(90.0), 1.0, 1_000_007.0, 1.0]


@pytest.mark.parametrize(
    ("event", "value"),
    [
        ('{"type":"pit_entry","pit_status":"pit"}', 1.0),
        ('{"type":"sector_completed","pit_status":"track"}', 0.0),
        ('{"type":"lap_completed"}', None),
        ('{"pit_status":["pit"]}', None),
        ("[]", None),
        ("not json", None),
    ],
)
def test_a_lap_event_says_whether_the_car_is_in_the_pits(event, value):
    assert history.in_pit(event) == value


def test_channel_tables_wait_for_an_unknown_generation():
    assert ChannelTables(RegistryCache()).table(3) is None


def test_replay_pacer_follows_capture_time_at_the_chosen_rate():
    pacer = ReplayPacer(rate=5.0)
    assert pacer.delay(10_000.0, now_mono=100.0) == 0.0
    assert pacer.delay(11_000.0, now_mono=100.0) == pytest.approx(0.2)
    assert pacer.delay(12_000.0, now_mono=100.3) == pytest.approx(0.1)


def test_replay_pacer_skips_a_silence_and_does_not_race_after_falling_behind():
    pacer = ReplayPacer(rate=1.0, max_gap_ms=5_000.0)
    pacer.delay(10_000.0, now_mono=0.0)
    # The car was off for an hour: play on at once.
    assert pacer.delay(3_610_000.0, now_mono=1.0) == 0.0
    assert pacer.delay(3_611_000.0, now_mono=1.0) == pytest.approx(1.0)
    # The host stalled for five seconds: resume from here, not five seconds late.
    assert pacer.delay(3_612_000.0, now_mono=8.0) == 0.0
    assert pacer.delay(3_612_500.0, now_mono=8.0) == pytest.approx(0.5)


def _workbook(name: str = "Race engineer") -> dict:
    return {"name": name, "active": "a", "sheets": [{"id": "a", "name": "Live"}]}


def test_shipped_workbooks_are_listed_first_and_read_only(tmp_path):
    store = WorkbookStore(tmp_path)
    store.save("zebra", _workbook("Zebra"))
    listed = store.list()
    assert listed == [
        {"id": "default", "name": "Default", "readonly": True},
        {"id": "zebra", "name": "Zebra", "readonly": False},
    ]
    default = store.load("default")
    assert default is not None and default["readonly"] is True and default["sheets"]


def test_workbook_round_trips_and_can_be_deleted(tmp_path):
    store = WorkbookStore(tmp_path / "not-made-yet")
    store.save("race-engineer", _workbook())
    loaded = store.load("race-engineer")
    assert loaded is not None
    assert (loaded["name"], loaded["readonly"], loaded["sheets"]) == (
        "Race engineer",
        False,
        [{"id": "a", "name": "Live"}],
    )
    store.delete("race-engineer")
    assert store.load("race-engineer") is None


@pytest.mark.parametrize("workbook_id", ["../escape", "Upper", "", "a" * 65, "a/b"])
def test_workbook_ids_that_could_leave_the_directory_are_refused(tmp_path, workbook_id):
    store = WorkbookStore(tmp_path)
    with pytest.raises(WorkbookError):
        store.save(workbook_id, _workbook())
    with pytest.raises(WorkbookError):
        store.load(workbook_id)


def test_shipped_workbooks_cannot_be_changed_or_deleted(tmp_path):
    store = WorkbookStore(tmp_path)
    with pytest.raises(WorkbookError):
        store.save("default", _workbook())
    with pytest.raises(WorkbookError):
        store.delete("default")


@pytest.mark.parametrize(
    "document",
    [
        [],
        {"name": "", "sheets": [{"id": "a"}]},
        {"name": "No sheets", "sheets": []},
        {"name": "Bad sheet", "sheets": [{"name": "no id"}]},
        {"name": "Huge", "sheets": [{"id": "a", "layout": "x" * 600_000}]},
    ],
)
def test_malformed_workbooks_are_refused(tmp_path, document):
    with pytest.raises(WorkbookError):
        WorkbookStore(tmp_path).save("mine", document)


# ---- display units and limits -----------------------------------------------


def _display() -> DisplayConfig:
    return load_display(REPO / "deploy/pit-config/workbench.yaml")


def test_the_deployed_display_file_converts_what_the_example_car_reports():
    display = _display()
    assert display.conversion("car.coolant_temp", "K").apply(373.15) == pytest.approx(100.0)
    assert display.conversion("car.oil_pressure", "kPa").apply(400.0) == pytest.approx(58.0152)
    boost = display.conversion("car.map", "kPa")
    assert boost.to != "psi", "gauge and absolute pressure must not share a lane"
    assert boost.apply(101.325) == pytest.approx(0.0, abs=1e-4)
    assert display.conversion("car.rpm", "RPM") is None


def test_every_limit_and_exception_names_a_catalog_channel():
    display = _display()
    catalog = load_profile(REPO / "profiles/example-club-racer").catalog.channels
    assert set(display.limits) | set(display.channels) <= set(catalog)


def test_the_shipped_workbook_names_catalog_channels():
    catalog = set(load_profile(REPO / "profiles/example-club-racer").catalog.channels)
    document = json.loads((SHIPPED_DIR / "default.json").read_text())
    assert [sheet["name"] for sheet in document["sheets"]] == [
        "Live",
        "Lap review",
        "Driver inputs",
        "Engine",
        "Temperatures and pressures",
        "Fuel and electrical",
        "Reliability",
    ]
    for sheet in document["sheets"]:
        placed: set[str] = set()
        # A worksheet without a panel list is built from its preset by the page.
        for panel in sheet.get("panels", []):
            against = panel.get("below") or panel.get("right")
            assert against is None or against in placed, f"{panel['id']} is placed before {against}"
            placed.add(panel["id"])
            # timing.* and lap.* come from the vehicle's lap timing, not the catalog.
            channels = panel.get("channels", [])
            named = {c for c in channels if not c.startswith(("timing.", "lap."))}
            named -= set(history.PIT_CHANNELS)
            # A calculated channel is defined in the display file, from catalog channels.
            calculated = _display().calculated
            for name in named & set(calculated):
                assert {calculated[name].ratio.of, calculated[name].ratio.to} <= catalog
            named -= set(calculated)
            assert named <= catalog, f"{sheet['id']}/{panel['id']}: {named - catalog}"
            assert len(channels) <= (24 if panel["component"] == "readouts" else 8)


@pytest.mark.parametrize(
    "text",
    [
        "limits: { car.rpm: { warn_above: 7000, critical_above: 6500 } }",
        "limits: { car.rpm: {} }",
        'units: { K: { to: "°C", scale: -1 } }',
        "colours: {}",
        "calculated: { oil_per_rpm: { ratio: { of: car.oil_pressure, to: car.rpm } } }",
        "calculated: { calc.a: { ratio: { of: car.rpm, to: car.rpm, over_s: 0 } } }",
        "calculated: { calc.a: { ratio: { of: calc.a, to: car.rpm } } }",
        "units: [",
    ],
)
def test_a_display_file_that_makes_no_sense_stops_the_service(tmp_path, text):
    path = tmp_path / "workbench.yaml"
    path.write_text(text)
    with pytest.raises(DisplayConfigError):
        load_display(path)


def test_live_samples_and_history_show_the_same_value():
    cache = RegistryCache()
    registry = pb.ChannelRegistry(registry_seq=1)
    registry.channels.add(
        id=1, name="car.coolant_temp", units="K", type=pb.ValueType.UINT, scale=0.1
    )
    cache.add_registry(registry)
    display = _display()
    batch = pb.SampleBatch(registry_seq=1, batch_epoch_unix_ms=0, format_version=1)
    batch.samples.add(channel_id=1, t_offset_us=0, u=3631)
    out = array("d")
    append_samples(batch, ChannelTables(cache, display).table(1), {"car.coolant_temp": 0}, out)
    stored = history.shape(
        history.HistoryPlan(history.SOURCE_SECOND, 1000),
        ["car.coolant_temp"],
        [("car.coolant_temp", 0.0, 363.1, 362.1, 364.1)],
        {"car.coolant_temp": display.conversion("car.coolant_temp", "K")},
    )["series"]["car.coolant_temp"]
    assert out[2] == pytest.approx(89.95)
    assert (stored["avg"], stored["min"], stored["max"]) == (
        [pytest.approx(89.95)],
        [pytest.approx(88.95)],
        [pytest.approx(90.95)],
    )


# ---- who may open the WebSocket ---------------------------------------------


@pytest.mark.parametrize(
    ("origins", "hosts", "allowed"),
    [
        ([], ["pit:8091"], True),
        (["http://pit:8091"], ["pit:8091"], True),
        (["http://PIT:8091"], ["pit:8091"], True),
        (["https://pit.example"], ["pit.example"], True),
        (["http://evil.example"], ["pit:8091"], False),
        (["http://pit:3000"], ["pit:8091"], False),
        (["null"], ["pit:8091"], False),
        (["http://pit:8091", "http://evil.example"], ["pit:8091"], False),
        (["http://pit:8091"], [], False),
    ],
)
def test_only_the_services_own_page_may_open_the_websocket(origins, hosts, allowed):
    headers = Headers([("Origin", o) for o in origins] + [("Host", h) for h in hosts])
    assert _same_origin(headers) is allowed


# ---- deployment ---------------------------------------------------------------


def test_the_deployed_service_holds_only_the_read_only_database_role():
    compose = yaml.safe_load((REPO / "deploy/pit-compose.yaml").read_text())
    service = compose["services"]["workbench"]
    assert "env_file" not in service, "the pit's .env holds the owner's password"
    environment = service["environment"]
    assert environment["TIMESCALE_USER"].startswith("${GRAFANA_DB_USER")
    assert environment["TIMESCALE_PASSWORD"].startswith("${GRAFANA_DB_PASSWORD")
    assert not any("TIMESCALE_PASSWORD" in str(value) for value in environment.values())
    assert "workbench-data:/data" in service["volumes"]
    assert "workbench-data" in compose["volumes"]


# ---- the whole service against a real broker and database ----------------------


T0_MS = 1_790_000_000_000


def _telemetry_registry() -> pb.ChannelRegistry:
    registry = pb.ChannelRegistry(registry_seq=1, vehicle_id=VEHICLE)
    registry.channels.add(id=1, name="car.rpm", units="RPM", type=pb.ValueType.UINT)
    registry.channels.add(id=2, name="car.coolant_temp", units="K", type=pb.ValueType.DOUBLE)
    registry.channels.add(id=3, name="lap.number", type=pb.ValueType.UINT)
    registry.channels.add(id=4, name="lap.last_time", units="s", type=pb.ValueType.DOUBLE)
    registry.channels.add(id=5, name="lap.event", type=pb.ValueType.STRING)
    return registry


class _NotifierStub(BaseHTTPRequestHandler):
    """Answers /alerts as the notifier does, with one alert firing."""

    def do_GET(self) -> None:  # noqa: N802
        body = json.dumps(
            {
                "active": [
                    {
                        "fingerprint": "abc",
                        "name": "Oil pressure low",
                        "summary": "under 20 psi",
                        "severity": "critical",
                        "age_s": 12.0,
                        "acked_at": None,
                    }
                ],
                "heartbeat": {"ok": True},
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


def _stub_notifier() -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _NotifierStub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _seed_samples(conn: psycopg.Connection) -> None:
    conn.execute(
        "INSERT INTO channels (vehicle_id, name, units, value_type) "
        "VALUES (%s, 'car.rpm', 'RPM', 1), (%s, 'car.coolant_temp', 'K', 1)",
        (VEHICLE, VEHICLE),
    )
    conn.execute(
        "INSERT INTO samples (time, channel_key, value) "
        "SELECT to_timestamp(%s / 1000.0) + i * interval '100 ms', c.channel_key, "
        "       CASE WHEN c.name = 'car.rpm' THEN 3000 + i ELSE 363.15 END "
        "FROM generate_series(0, 19) i, channels c",
        (T0_MS,),
    )
    # What the strategy service stores: one evaluation before the samples
    # above, one among them, and the empty one written when a session ends.
    conn.execute(
        "INSERT INTO strategy_state "
        "(time, vehicle_id, trigger, rebase_confidence, burn_laps, fuel_remaining_l, "
        " burn_l_per_lap) "
        "SELECT to_timestamp(%s / 1000.0) + step * interval '1 s', %s, 'lap', 'moving', 3, "
        "       fuel, 2.5 "
        "FROM (VALUES (-90, 40.0), (1, 37.5), (1.5, NULL)) AS evaluation(step, fuel)",
        (T0_MS, VEHICLE),
    )
    # Sent once a lap: the newest one is a minute before the samples above.
    conn.execute(
        "INSERT INTO channels (vehicle_id, name, units, value_type) "
        "VALUES (%s, 'lap.number', '', 1)",
        (VEHICLE,),
    )
    conn.execute(
        "INSERT INTO samples (time, channel_key, value) "
        "SELECT to_timestamp(%s / 1000.0) - i * interval '60 s', c.channel_key, 7 - i "
        "FROM generate_series(1, 2) i, channels c WHERE c.name = 'lap.number'",
        (T0_MS,),
    )
    # Lap events: in the pits before the samples above, out among them.
    conn.execute(
        "INSERT INTO channels (vehicle_id, name, units, value_type) "
        "VALUES (%s, 'lap.event', '', 6)",
        (VEHICLE,),
    )
    conn.execute(
        "INSERT INTO samples (time, channel_key, value_text) "
        "SELECT to_timestamp(%s / 1000.0) + step * interval '1 s', c.channel_key, event "
        'FROM channels c, (VALUES (-30, \'{"type":"pit_entry","pit_status":"pit"}\'), '
        '  (1.25, \'{"type":"pit_exit","pit_status":"track"}\')) AS e(step, event) '
        "WHERE c.name = 'lap.event'",
        (T0_MS,),
    )
    conn.execute(
        "INSERT INTO track_sections (track_name, seq, name, kind, start_m, end_m, lap_length_m) "
        "VALUES ('Test-Track', 1, 'T1', 'corner', 100, 250, 1000), "
        "       ('Test-Track', 2, 'Str 1-0', 'straight', 250, 100, 1000)"
    )


async def _until(socket, wanted):
    """The first message ``wanted`` accepts; binary frames come as float triples."""
    async with asyncio.timeout(15):
        while True:
            raw = await socket.recv()
            message = array("d", raw) if isinstance(raw, bytes) else json.loads(raw)
            if wanted(message):
                return message


def test_history_live_replay_and_workbooks_end_to_end(nats_url, timescale_dsn, tmp_path):
    with psycopg.connect(timescale_dsn) as conn:
        apply_migrations(conn)
        _seed_samples(conn)
    port = _free_port()
    notifier = _stub_notifier()
    settings = WorkbenchSettings.from_env(
        {
            "OPENLAPS_VEHICLE_ID": VEHICLE,
            "OPENLAPS_NATS_URL": nats_url,
            "OPENLAPS_LIVE_STREAM": "TELE",
            "OPENLAPS_WORKBENCH_HOST": "127.0.0.1",
            "OPENLAPS_WORKBENCH_PORT": str(port),
            "OPENLAPS_WORKBENCH_DATA": str(tmp_path),
            "OPENLAPS_WORKBENCH_NOTIFIER_URL": f"http://127.0.0.1:{notifier.server_port}",
            "OPENLAPS_WORKBENCH_CONFIG": str(REPO / "deploy/pit-config/workbench.yaml"),
            # The role the deployed service is given.
            "TIMESCALE_DSN": make_conninfo(
                timescale_dsn, user="grafana_ro", password="openlaps-grafana-test"
            ),
        }
    )
    base = f"http://127.0.0.1:{port}"

    def get(path: str) -> dict:
        with urllib.request.urlopen(base + path, timeout=10) as reply:
            return json.load(reply)

    async def scenario() -> None:
        client = await nats.connect(nats_url)
        js = client.jetstream()
        await js.add_stream(name="TELE", subjects=["tele.>"], max_bytes=8 << 20)
        await js.publish(
            f"tele.{VEHICLE}.{REGISTRY_SOURCE_CLASS}",
            _telemetry_registry().SerializeToString(),
            headers={MSG_TYPE_HEADER: MSG_TYPE_REGISTRY},
        )
        stop = asyncio.Event()
        service = asyncio.create_task(run_service(settings, stop))
        try:
            async with asyncio.timeout(20):
                while True:
                    try:
                        assert (await asyncio.to_thread(get, "/health"))["status"] == "ok"
                        break
                    except OSError:
                        assert not service.done(), service.exception()
                        await asyncio.sleep(0.1)

            listed = (await asyncio.to_thread(get, "/api/channels"))["channels"]
            assert [(c["name"], c["units"]) for c in listed] == [
                ("car.coolant_temp", "°C"),
                ("car.rpm", "RPM"),
                ("lap.in_pit", ""),
                ("lap.last_time", "s"),
                ("lap.number", ""),
                ("strategy.fuel_remaining_l", "L"),
                ("strategy.burn_l_per_lap", "L/lap"),
                ("strategy.laps_to_dry", "laps"),
            ]
            assert [(c.get("held"), c.get("format")) for c in listed] == [
                (None, None),
                (None, None),
                (True, None),
                (True, "lap_time"),
                (True, None),
                (True, None),
                (True, None),
                (True, None),
            ]
            assert listed[1]["limits"] == {"warn_above": 6500, "critical_above": 7000}

            query = f"channels=car.rpm,car.coolant_temp&from={T0_MS}&to={T0_MS + 2000}&points=1000"
            series = (await asyncio.to_thread(get, f"/api/history?{query}"))["series"]
            assert series["car.rpm"]["avg"] == [3000 + i for i in range(20)]
            assert series["car.coolant_temp"]["avg"] == [pytest.approx(90.0)] * 20

            # A held channel's value stands until the next: the answer carries
            # the newest sample before the range, and only that one.
            query = f"channels=lap.number,car.rpm&from={T0_MS}&to={T0_MS + 2000}&points=1000"
            series = (await asyncio.to_thread(get, f"/api/history?{query}"))["series"]
            assert series["lap.number"] == {"t": [T0_MS - 60_000], "avg": [6.0]}
            assert len(series["car.rpm"]["t"]) == 20

            # What the pit works out comes from the strategy table: every
            # evaluation in the range and the one standing when it starts.
            query = (
                "channels=strategy.fuel_remaining_l,strategy.laps_to_dry,car.rpm"
                f"&from={T0_MS}&to={T0_MS + 2000}&points=1000"
            )
            series = (await asyncio.to_thread(get, f"/api/history?{query}"))["series"]
            assert series["strategy.fuel_remaining_l"] == {
                "t": [T0_MS - 90_000, T0_MS + 1000, T0_MS + 1500],
                "avg": [40.0, 37.5, None],
            }
            assert series["strategy.laps_to_dry"]["avg"] == [None, None, None]
            assert len(series["car.rpm"]["t"]) == 20

            # After the session has ended, its last figure is not carried in.
            query = (
                f"channels=strategy.fuel_remaining_l&from={T0_MS + 60_000}"
                f"&to={T0_MS + 62_000}&points=1000"
            )
            series = (await asyncio.to_thread(get, f"/api/history?{query}"))["series"]
            assert series["strategy.fuel_remaining_l"] == {"t": [T0_MS + 1500], "avg": [None]}

            # Whether the car is in the pits, read from its lap events.
            query = f"channels=lap.in_pit,car.rpm&from={T0_MS}&to={T0_MS + 2000}&points=1000"
            series = (await asyncio.to_thread(get, f"/api/history?{query}"))["series"]
            assert series["lap.in_pit"] == {"t": [T0_MS - 30_000, T0_MS + 1250], "avg": [1, 0]}
            assert len(series["car.rpm"]["t"]) == 20

            alerts = await asyncio.to_thread(get, "/api/alerts")
            assert alerts == {
                "available": True,
                "reachable": True,
                "watching": True,
                "active": [
                    {
                        "name": "Oil pressure low",
                        "summary": "under 20 psi",
                        "severity": "critical",
                        "age_s": 12.0,
                        "acknowledged": False,
                    }
                ],
            }

            sections = (await asyncio.to_thread(get, "/api/sections?track=Test-Track"))["sections"]
            assert [(s["name"], s["kind"]) for s in sections] == [
                ("T1", "corner"),
                ("Str 1-0", "straight"),
            ]
            # Fractions of the lap; the second section spans the start line.
            assert [(s["start"], s["end"]) for s in sections] == [
                (pytest.approx(0.1), pytest.approx(0.25)),
                (pytest.approx(0.25), pytest.approx(0.1)),
            ]
            assert (await asyncio.to_thread(get, "/api/sections?track=Nowhere"))["sections"] == []

            with pytest.raises(InvalidStatus) as refused:
                async with connect(f"ws://127.0.0.1:{port}/ws", origin="http://evil.example"):
                    pass
            assert refused.value.response.status_code == 403

            async with connect(f"ws://127.0.0.1:{port}/ws", origin=base) as socket:

                async def ask(**request: object) -> None:
                    await socket.send(json.dumps(request))

                await ask(op="channels", channels=["car.coolant_temp"])
                await ask(op="replay", from_ms=T0_MS, rate=20.0)
                frame = await _until(socket, lambda m: isinstance(m, array))
                assert frame[:3].tolist() == [0.0, T0_MS, pytest.approx(90.0)]

                await ask(op="live")
                await _until(socket, lambda m: isinstance(m, dict) and m.get("mode") == "live")
                await asyncio.sleep(0.5)  # the consumer starts at "new"
                batch = pb.SampleBatch(
                    registry_seq=1, batch_epoch_unix_ms=T0_MS + 60_000, format_version=1
                )
                batch.samples.add(channel_id=2, t_offset_us=0, d=353.15)
                await js.publish(f"tele.{VEHICLE}.can0", batch.SerializeToString())
                frame = await _until(
                    socket, lambda m: isinstance(m, array) and m[1] == T0_MS + 60_000
                )
                assert frame.tolist() == [0.0, T0_MS + 60_000, pytest.approx(80.0)]

                # Live, a lap event says whether the car is in the pits.
                await ask(op="channels", channels=["car.rpm", "lap.in_pit"])
                await _until(socket, lambda m: isinstance(m, dict) and m["type"] == "channels")
                batch = pb.SampleBatch(
                    registry_seq=1, batch_epoch_unix_ms=T0_MS + 61_000, format_version=1
                )
                batch.samples.add(channel_id=5, t_offset_us=0, s='{"pit_status":"pit"}')
                await js.publish(f"tele.{VEHICLE}.derived", batch.SerializeToString())
                frame = await _until(socket, lambda m: isinstance(m, array))
                assert frame.tolist() == [1.0, T0_MS + 61_000, 1.0]

                # A strategy evaluation stored while the page is live reaches it.
                await ask(op="channels", channels=["car.rpm", "strategy.fuel_remaining_l"])
                await _until(socket, lambda m: isinstance(m, dict) and m["type"] == "channels")

                def evaluate(trigger: str, fuel: float | None) -> None:
                    with psycopg.connect(timescale_dsn) as conn:
                        conn.execute(
                            "INSERT INTO strategy_state (time, vehicle_id, trigger, "
                            "rebase_confidence, burn_laps, fuel_remaining_l) "
                            "VALUES (now(), %s, %s, 'moving', 3, %s)",
                            (VEHICLE, trigger, fuel),
                        )

                await asyncio.to_thread(evaluate, "lap", 31.5)
                frame = await _until(socket, lambda m: isinstance(m, array) and m[0] == 1.0)
                assert frame[2] == 31.5
                # So does the end of the session, as no value.
                await asyncio.to_thread(evaluate, "idle", None)
                frame = await _until(socket, lambda m: isinstance(m, array) and m[0] == 1.0)
                assert math.isnan(frame[2])

                # A replay that starts in a stretch with nothing in it goes on
                # to the first sample after, and plays from there.
                await ask(op="channels", channels=["lap.number"])
                await _until(socket, lambda m: isinstance(m, dict) and m["type"] == "channels")
                await ask(op="replay", from_ms=T0_MS - 600_000, rate=20.0)
                played: list[float] = []
                while len(played) < 6:
                    played.extend(await _until(socket, lambda m: isinstance(m, array)))
                assert played[:6] == [0.0, T0_MS - 120_000, 5.0, 0.0, T0_MS - 60_000, 6.0]

                # A replay of the pits alone crosses the stretch between two events.
                await ask(op="channels", channels=["lap.in_pit"])
                await _until(socket, lambda m: isinstance(m, dict) and m["type"] == "channels")
                await ask(op="replay", from_ms=T0_MS - 300_000, rate=20.0)
                played = []
                while len(played) < 6:
                    played.extend(await _until(socket, lambda m: isinstance(m, array)))
                assert played[:6] == [0.0, T0_MS - 30_000, 1.0, 0.0, T0_MS + 1250, 0.0]

                # A replay plays the same evaluations, the end included, and
                # goes on to later ones with no samples from the car between.
                await ask(op="channels", channels=["strategy.fuel_remaining_l"])
                await _until(socket, lambda m: isinstance(m, dict) and m["type"] == "channels")
                await ask(op="replay", from_ms=T0_MS, rate=20.0)
                played = []
                while len(played) < 12:
                    frame = await _until(socket, lambda m: isinstance(m, array))
                    played.extend(frame)
                assert played[1:5:3] == [T0_MS + 1000, T0_MS + 1500]
                assert played[2:12:3] == pytest.approx(
                    [37.5, math.nan, 31.5, math.nan], nan_ok=True
                )

                await ask(op="workbook.save", id="mine", ref=1, document=_workbook("Mine"))
                reply = await _until(socket, lambda m: isinstance(m, dict) and m["type"] == "reply")
                assert reply["ok"], reply
            names = [
                w["name"] for w in (await asyncio.to_thread(get, "/api/workbooks"))["workbooks"]
            ]
            assert names == ["Default", "Mine"]
        finally:
            stop.set()
            await service
            await client.close()

    asyncio.run(scenario())
