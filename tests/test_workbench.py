"""The workbench's pure parts: history planning, frame encoding, replay pacing."""

from __future__ import annotations

from array import array

import pytest

from core.pb import telemetry_pb2 as pb
from pit.registry_cache import RegistryCache
from pit.workbench import history
from pit.workbench.feed import ChannelTables, ReplayPacer, append_samples
from pit.workbench.workbooks import WorkbookError, WorkbookStore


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


def test_shipped_default_workbook_is_listed_first_and_read_only(tmp_path):
    store = WorkbookStore(tmp_path)
    store.save("zebra", _workbook("Zebra"))
    listed = store.list()
    assert listed[0] == {"id": "default", "name": "Default", "readonly": True}
    assert listed[1] == {"id": "zebra", "name": "Zebra", "readonly": False}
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
