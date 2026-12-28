"""Decoding and pacing for the workbench's sample feed.

The browser gets samples as flat binary frames: 64-bit floats in groups of
three, ``[channel index, capture time in epoch ms, value]``. The index is
the channel's position in the list the page last asked for, so a frame
needs no names and the page reads it with one ``Float64Array``.

Only the channels a page has asked for are decoded to values. A batch is
parsed once; samples of other channels cost one dictionary miss each.
"""

from __future__ import annotations

from array import array

from core.pb import telemetry_pb2 as pb
from pit.registry_cache import SUPPORTED_FORMAT_VERSIONS, RegistryCache
from pit.workbench.display import Conversion, DisplayConfig
from pit.workbench.history import IN_PIT_CHANNEL, LAP_EVENT_CHANNEL, in_pit

FRAME_FIELDS = 3


# Channel name, wire scale and offset, and how the page shows it.
Entry = tuple[str, float, float, Conversion | None]


class ChannelTables:
    """Per registry generation: channel id to its `Entry`."""

    def __init__(self, cache: RegistryCache, display: DisplayConfig | None = None) -> None:
        self._cache = cache
        self._display = display or DisplayConfig()
        self._tables: dict[int, dict[int, Entry]] = {}

    def table(self, registry_seq: int) -> dict[int, Entry] | None:
        """The table for one generation, or None while that registry is unknown."""
        table = self._tables.get(registry_seq)
        if table is None:
            registry = self._cache.registry(registry_seq)
            if registry is None:
                return None
            table = {
                c.id: (c.name, c.scale, c.offset, self._display.conversion(c.name, c.units))
                for c in registry.channels
            }
            self._tables[registry_seq] = table
        return table


def append_samples(
    batch: pb.SampleBatch,
    table: dict[int, Entry],
    wanted: dict[str, int],
    out: array,
) -> int:
    """Append the wanted numeric samples of one batch to ``out``; returns how many.

    A lap event is text; what it says of the pits is sent as `IN_PIT_CHANNEL`.
    """
    if batch.format_version not in SUPPORTED_FORMAT_VERSIONS:
        return 0
    epoch = float(batch.batch_epoch_unix_ms)
    count = 0
    for sample in batch.samples:
        entry = table.get(sample.channel_id)
        if entry is None:
            continue
        if entry[0] == LAP_EVENT_CHANNEL:
            index = wanted.get(IN_PIT_CHANNEL)
            value = in_pit(sample.s) if index is not None else None
            if value is not None:
                out.extend((float(index), epoch + sample.t_offset_us / 1000.0, value))
                count += 1
            continue
        index = wanted.get(entry[0])
        if index is None:
            continue
        kind = sample.WhichOneof("value")
        if kind is None or kind == "s":
            continue
        value = float(getattr(sample, kind))
        if entry[1] and kind != "b":
            # Fixed-point convention: physical = wire * scale + offset.
            value = value * entry[1] + entry[2]
        if entry[3] is not None:
            value = entry[3].apply(value)
        out.append(float(index))
        out.append(epoch + sample.t_offset_us / 1000.0)
        out.append(value)
        count += 1
    return count


class ReplayPacer:
    """When to release each recorded batch so a replay runs at a chosen speed.

    Batches are released against their own capture times divided by
    ``rate``. A silence in the recording longer than ``max_gap_ms`` (the car
    was off) is skipped: playback continues with the next batch at once.
    """

    def __init__(self, rate: float, max_gap_ms: float = 5_000.0) -> None:
        if rate <= 0:
            raise ValueError("replay rate must be greater than zero")
        self.rate = rate
        self.max_gap_ms = max_gap_ms
        self._anchor_epoch_ms: float | None = None
        self._anchor_mono = 0.0
        self._last_epoch_ms = 0.0

    def delay(self, epoch_ms: float, now_mono: float) -> float:
        """Seconds to wait before releasing a batch captured at ``epoch_ms``."""
        if (
            self._anchor_epoch_ms is None
            or epoch_ms - self._last_epoch_ms > self.max_gap_ms
            or epoch_ms < self._anchor_epoch_ms
        ):
            self._anchor_epoch_ms = epoch_ms
            self._anchor_mono = now_mono
        self._last_epoch_ms = epoch_ms
        due = self._anchor_mono + (epoch_ms - self._anchor_epoch_ms) / 1000.0 / self.rate
        wait = due - now_mono
        if wait < -1.0:
            # Fallen behind by more than a second (a slow client, a busy
            # host): start again from here instead of racing to catch up.
            self._anchor_epoch_ms = epoch_ms
            self._anchor_mono = now_mono
            return 0.0
        return max(wait, 0.0)
