"""How channels are shown: display units, and the limits that colour a readout.

The car reports in its own units (the example ECU sends Kelvin and kPa), and
that is what the stream and the database hold. The page shows what the crew
reads. The conversion is applied in one place, here, to everything the
service sends, so a live sample, a replayed one and a history bucket of the
same moment agree, and limits are written in the units on the screen.

The rules come from a YAML file (``deploy/pit-config/workbench.yaml``).
Without one, channels are shown as the car reports them.
"""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

_FINITE = Annotated[float, Field(allow_inf_nan=False)]


class DisplayConfigError(ValueError):
    """The display file could not be read or makes no sense."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Conversion(_Strict):
    """``shown = value * scale + offset``, in the units ``to``.

    The scale is positive, so a bucket's minimum stays its minimum.
    """

    to: str
    scale: Annotated[float, Field(gt=0, allow_inf_nan=False)] = 1.0
    offset: _FINITE = 0.0

    def apply(self, value: float) -> float:
        return value * self.scale + self.offset


class Limits(_Strict):
    """Where a readout changes colour, in display units."""

    warn_below: _FINITE | None = None
    warn_above: _FINITE | None = None
    critical_below: _FINITE | None = None
    critical_above: _FINITE | None = None

    @model_validator(mode="after")
    def _ordered(self) -> Limits:
        low = [self.critical_below, self.warn_below, self.warn_above, self.critical_above]
        given = [value for value in low if value is not None]
        if not given:
            raise ValueError("give at least one limit")
        if given != sorted(given):
            raise ValueError(
                "limits must rise in the order critical_below, warn_below, "
                "warn_above, critical_above"
            )
        return self


class Ratio(_Strict):
    """One channel divided by another, both averaged over ``over_s`` first.

    Both are taken in the units shown. ``to_at_least`` leaves out the
    intervals in which the divisor says nothing: an engine that is not
    turning has no oil pressure per 1000 rpm.
    """

    of: str
    to: str
    scale: Annotated[float, Field(gt=0, allow_inf_nan=False)] = 1.0
    over_s: Annotated[float, Field(gt=0, le=60, allow_inf_nan=False)] = 1.0
    to_at_least: _FINITE = 0.0


class Calculated(_Strict):
    """A channel the page works out from others (`web/src/calc.ts`)."""

    units: str = ""
    ratio: Ratio


class DisplayConfig(_Strict):
    """Conversions by the unit a channel reports, exceptions by name, and limits.

    ``calculated`` defines channels the page works out. ``held`` names
    channels that are sent when they change and not at a rate (a lap number,
    the last lap time): their value stands until the next one. ``lap_times``
    names channels in seconds that are shown as a lap time.
    """

    units: dict[str, Conversion] = {}
    channels: dict[str, Conversion] = {}
    limits: dict[str, Limits] = {}
    held: frozenset[str] = frozenset()
    lap_times: frozenset[str] = frozenset()
    calculated: dict[str, Calculated] = {}

    @model_validator(mode="after")
    def _calculated_names(self) -> DisplayConfig:
        for name, rule in self.calculated.items():
            # Their own prefix, so one can never be taken for a channel the car sends.
            if not name.startswith("calc."):
                raise ValueError(f"calculated channel {name!r} must be named calc.<something>")
            if rule.ratio.of in self.calculated or rule.ratio.to in self.calculated:
                raise ValueError(f"{name}: a calculated channel cannot be made from another")
        return self

    def conversion(self, channel: str, units: str) -> Conversion | None:
        """The rule for one channel, or None to show it as reported."""
        return self.channels.get(channel) or self.units.get(units)


def load_display(path: str | Path | None) -> DisplayConfig:
    """Read the display file; no path means no conversions."""
    if path is None:
        return DisplayConfig()
    try:
        document = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
        return DisplayConfig.model_validate(document or {})
    except OSError as exc:
        raise DisplayConfigError(f"{path}: {exc.strerror or exc}") from exc
    except (yaml.YAMLError, ValidationError) as exc:
        raise DisplayConfigError(f"{path}: {exc}") from exc
