"""Trace history for the workbench, read from TimescaleDB at screen resolution.

A chart asks for a time range and how many points it can draw. The answer
comes from the coarsest relation that still gives one bucket per point:
one-minute aggregates for long ranges, one-second aggregates for medium
ones, raw samples bucketed in SQL for short ones, and raw samples as they
are once the range is short enough that bucketing would change nothing.

Every bucket carries its minimum and maximum as well as its average, so a
spike narrower than a bucket still reaches the screen.
"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from pit.workbench.display import Conversion

MAX_POINTS = 4000
MAX_CHANNELS = 32
# A request that asks for raw rows is capped, so a mistaken range cannot
# pull an afternoon of 100 Hz data into a browser tab.
RAW_ROW_LIMIT = 400_000

SOURCE_MINUTE = "1m"
SOURCE_SECOND = "1s"
SOURCE_RAW_BUCKETED = "raw-bucketed"
SOURCE_RAW = "raw"

# Below this bucket width a 100 Hz channel has at most one sample per
# bucket, and bucketing only costs time.
_RAW_BUCKET_FLOOR_MS = 20.0
# The shortest interval between two samples of one channel (100 Hz).
_FASTEST_SAMPLE_MS = 10.0


@dataclass(frozen=True, slots=True)
class HistoryPlan:
    """Which relation answers a request, and at what bucket width."""

    source: str
    bucket_ms: float


def plan(from_ms: float, to_ms: float, points: int) -> HistoryPlan:
    """Choose the relation and bucket width for one request."""
    if to_ms <= from_ms:
        raise ValueError("history range is empty")
    if not 1 <= points <= MAX_POINTS:
        raise ValueError(f"points must be between 1 and {MAX_POINTS}")
    bucket_ms = (to_ms - from_ms) / points
    if bucket_ms >= 60_000:
        return HistoryPlan(SOURCE_MINUTE, math.ceil(bucket_ms / 60_000) * 60_000)
    if bucket_ms >= 1_000:
        return HistoryPlan(SOURCE_SECOND, math.ceil(bucket_ms / 1_000) * 1_000)
    if bucket_ms >= _RAW_BUCKET_FLOOR_MS:
        return HistoryPlan(SOURCE_RAW_BUCKETED, float(math.ceil(bucket_ms)))
    return HistoryPlan(SOURCE_RAW, 0.0)


def plan_detail(from_ms: float, to_ms: float, channels: int) -> HistoryPlan:
    """The finest plan whose answer stays under the raw row limit.

    Used for one lap, where the page maps every sample to a distance: raw
    samples when the lap is short enough, otherwise the narrowest buckets
    that keep the whole answer within `RAW_ROW_LIMIT` rows.
    """
    if to_ms <= from_ms:
        raise ValueError("history range is empty")
    if channels < 1:
        raise ValueError("name at least one channel")
    per_channel = RAW_ROW_LIMIT * 0.75 / channels
    duration_ms = to_ms - from_ms
    if duration_ms / _FASTEST_SAMPLE_MS <= per_channel:
        return HistoryPlan(SOURCE_RAW, 0.0)
    bucket_ms = max(math.ceil(duration_ms / per_channel), _RAW_BUCKET_FLOOR_MS)
    return HistoryPlan(SOURCE_RAW_BUCKETED, float(bucket_ms))


_AGGREGATE_SQL = """
SELECT channel,
       (extract(epoch FROM time_bucket(%(bucket)s, time)) * 1000)::float8 AS t,
       (sum(avg * count) / sum(count))::float8 AS avg,
       min(min)::float8 AS min,
       max(max)::float8 AS max
FROM {view}
WHERE vehicle_id = %(vehicle)s
  AND channel = ANY(%(channels)s)
  AND time >= %(start)s AND time < %(stop)s
GROUP BY 1, 2
ORDER BY 1, 2
"""

_RAW_BUCKETED_SQL = """
SELECT channel,
       (extract(epoch FROM time_bucket(%(bucket)s, time)) * 1000)::float8 AS t,
       avg(value)::float8 AS avg,
       min(value)::float8 AS min,
       max(value)::float8 AS max
FROM v_samples_named
WHERE vehicle_id = %(vehicle)s
  AND channel = ANY(%(channels)s)
  AND time >= %(start)s AND time < %(stop)s
  AND value IS NOT NULL
GROUP BY 1, 2
ORDER BY 1, 2
"""

_RAW_SQL = f"""
SELECT channel,
       (extract(epoch FROM time) * 1000)::float8 AS t,
       value::float8 AS avg,
       value::float8 AS min,
       value::float8 AS max
FROM v_samples_named
WHERE vehicle_id = %(vehicle)s
  AND channel = ANY(%(channels)s)
  AND time >= %(start)s AND time < %(stop)s
  AND value IS NOT NULL
ORDER BY 1, 2
LIMIT {RAW_ROW_LIMIT}
"""


# A held channel's value stands until its next sample, so the newest sample
# before the range is part of the answer. Bounded, so a channel that has
# been silent for days is not searched for through every chunk.
CARRY_IN_LOOKBACK = timedelta(hours=12)
CARRY_IN_SQL = """
SELECT DISTINCT ON (channel)
       channel,
       (extract(epoch FROM time) * 1000)::float8 AS t,
       value::float8 AS avg,
       value::float8 AS min,
       value::float8 AS max
FROM v_samples_named
WHERE vehicle_id = %(vehicle)s
  AND channel = ANY(%(channels)s)
  AND time >= %(earliest)s AND time < %(start)s
  AND value IS NOT NULL
ORDER BY channel, time DESC
"""


def carry_in_parameters(vehicle: str, channels: list[str], from_ms: float) -> dict[str, object]:
    """Bind values for `CARRY_IN_SQL`."""
    start = datetime.fromtimestamp(from_ms / 1000.0, UTC)
    return {
        "vehicle": vehicle,
        "channels": channels,
        "earliest": start - CARRY_IN_LOOKBACK,
        "start": start,
    }


# Channels the pit works out, not the car: the strategy service's fuel
# figures, one row per evaluation (a lap, a pit stop, the end of a session).
# Name, then the column of v_strategy_history and its units. A NULL is part
# of the answer: it says the value before it no longer stands.
PIT_CHANNELS: dict[str, tuple[str, str]] = {
    "strategy.fuel_remaining_l": ("fuel_remaining_l", "L"),
    "strategy.burn_l_per_lap": ("burn_l_per_lap", "L/lap"),
    "strategy.laps_to_dry": ("laps_to_dry_lo", "laps"),
}
_PIT_VALUES = ", ".join(f"('{name}', s.{column})" for name, (column, _) in PIT_CHANNELS.items())
_PIT_FROM = f"""
FROM v_strategy_history s
CROSS JOIN LATERAL (VALUES {_PIT_VALUES}) AS c(channel, value)
WHERE s.vehicle_id = %(vehicle)s
  AND c.channel = ANY(%(channels)s)
"""
_PIT_COLUMNS = """c.channel,
       (extract(epoch FROM s.time) * 1000)::float8 AS t,
       c.value::float8 AS avg,
       c.value::float8 AS min,
       c.value::float8 AS max"""
# Every evaluation in the range: there are a few a lap, so none are bucketed.
PIT_SQL = f"""
SELECT {_PIT_COLUMNS}
{_PIT_FROM}
  AND s.time >= %(start)s AND s.time < %(stop)s
ORDER BY 1, 2
"""
PIT_CARRY_IN_SQL = f"""
SELECT DISTINCT ON (c.channel) {_PIT_COLUMNS}
{_PIT_FROM}
  AND s.time >= %(earliest)s AND s.time < %(start)s
ORDER BY c.channel, s.time DESC
"""
# Where a replay goes on after a stretch with nothing in it.
PIT_NEXT_SQL = f"""
SELECT (extract(epoch FROM min(s.time)) * 1000)::float8
{_PIT_FROM}
  AND s.time >= %(start)s
"""


# Whether the car is in the pits: 1 from the pit entry line to the exit line,
# otherwise 0. The car says so in every lap event, which is text and so is not
# itself a channel the page can show. The text is read here and not cast in
# SQL, where the planner may apply a cast to another channel's text.
LAP_EVENT_CHANNEL = "lap.event"
IN_PIT_CHANNEL = "lap.in_pit"
IN_PIT_SQL = """
SELECT (extract(epoch FROM time) * 1000)::float8, value_text
FROM v_samples_named
WHERE vehicle_id = %(vehicle)s AND channel = 'lap.event'
  AND time >= %(start)s AND time < %(stop)s
  AND value_text IS NOT NULL
ORDER BY time
"""
IN_PIT_CARRY_IN_SQL = """
SELECT (extract(epoch FROM time) * 1000)::float8, value_text
FROM v_samples_named
WHERE vehicle_id = %(vehicle)s AND channel = 'lap.event'
  AND time >= %(earliest)s AND time < %(start)s
  AND value_text IS NOT NULL
ORDER BY time DESC
LIMIT 1
"""
IN_PIT_NEXT_SQL = """
SELECT (extract(epoch FROM time) * 1000)::float8
FROM v_samples_named
WHERE vehicle_id = %(vehicle)s AND channel = 'lap.event'
  AND time >= %(start)s
  AND value_text IS NOT NULL
ORDER BY time
LIMIT 1
"""


def in_pit(event: str) -> float | None:
    """`IN_PIT_CHANNEL`'s value in one lap event, or None when it does not say."""
    try:
        status = json.loads(event).get("pit_status")
    except (ValueError, AttributeError):
        return None
    return {"pit": 1.0, "track": 0.0}.get(status) if isinstance(status, str) else None


def in_pit_rows(rows: list[tuple]) -> list[tuple]:
    """Lap events as history rows: channel, time, average, minimum, maximum."""
    values = ((t_ms, in_pit(event)) for t_ms, event in rows)
    return [(IN_PIT_CHANNEL, t_ms, v, v, v) for t_ms, v in values if v is not None]


def pit_parameters(
    vehicle: str, channels: list[str], from_ms: float, to_ms: float
) -> dict[str, object]:
    """Bind values for `PIT_SQL` and `PIT_CARRY_IN_SQL`."""
    values = carry_in_parameters(vehicle, channels, from_ms)
    values["stop"] = datetime.fromtimestamp(to_ms / 1000.0, UTC)
    return values


def statement(chosen: HistoryPlan) -> str:
    """The SQL for a plan. Every relation named here is a stable view."""
    if chosen.source == SOURCE_MINUTE:
        return _AGGREGATE_SQL.format(view="v_samples_1m_named")
    if chosen.source == SOURCE_SECOND:
        return _AGGREGATE_SQL.format(view="v_samples_1s_named")
    if chosen.source == SOURCE_RAW_BUCKETED:
        return _RAW_BUCKETED_SQL
    return _RAW_SQL


def parameters(
    chosen: HistoryPlan, vehicle: str, channels: list[str], from_ms: float, to_ms: float
) -> dict[str, object]:
    """Bind values for `statement`."""
    return {
        "bucket": timedelta(milliseconds=chosen.bucket_ms or 1.0),
        "vehicle": vehicle,
        "channels": channels,
        "start": datetime.fromtimestamp(from_ms / 1000.0, UTC),
        "stop": datetime.fromtimestamp(to_ms / 1000.0, UTC),
    }


def shape(
    chosen: HistoryPlan,
    channels: list[str],
    rows: list[tuple],
    conversions: Mapping[str, Conversion | None] | None = None,
) -> dict[str, object]:
    """Rows in time order within each channel, as the per-channel arrays the page reads.

    Values are put into display units by ``conversions``, by channel name.
    A `PIT_CHANNELS` value of None is kept: the page shows nothing from then
    until the next value.

    Raw samples carry no ``min`` and ``max``: both equal ``avg``, and the
    page reads them so.
    """
    spread = chosen.source != SOURCE_RAW
    names = ("t", "avg", "min", "max") if spread else ("t", "avg")
    series: dict[str, dict[str, list[float | None]]] = {
        name: {column: [] for column in names} for name in channels
    }
    for channel, t, avg, low, high in rows:
        columns = series.get(channel)
        if columns is None or (avg is None and channel not in PIT_CHANNELS):
            continue
        conversion = conversions.get(channel) if conversions else None
        if conversion is not None and avg is not None:
            avg, low, high = (conversion.apply(value) for value in (avg, low, high))
        columns["t"].append(t)
        columns["avg"].append(avg)
        if spread:
            columns["min"].append(low)
            columns["max"].append(high)
    return {"source": chosen.source, "bucket_ms": chosen.bucket_ms, "series": series}
