# Workbench

The workbench is a web page for looking at the car's data, at
`http://<pit-host>:8091`. It draws every sample the pit receives, without a
refresh interval, and compares laps by distance.

It runs beside Grafana and does not replace it yet. See
[What moves from Grafana](#what-moves-from-grafana).

## Using it

A **worksheet** is a set of panels that share one view and one crosshair. The
view is one of:

| View | Shows |
| --- | --- |
| Live | The car as data arrives, or a replay from any past time at 0.25× to 20× |
| Time range | A fixed stretch of time, or a whole session |
| Lap | One lap against a reference lap, by distance or by time |

**Session**, beside the view, chooses what to look at by name and not by date.
A session is named by its type, days, track and number of laps, and is offered
once its first lap is complete.

| In this view | Choosing a session |
| --- | --- |
| Live | Replays it from its start. **Lap** then shows the lap being replayed, and goes to any stint or lap. **Car now**, or **Now**, goes back to the car |
| Time range | Shows all of it. **Whole session** does so again after zooming in |
| Lap | Offers its laps |

**Replay from** starts a replay at an exact time.

A pit stop separates two laps:

| Lap | Runs | Time | Driver and stint |
| --- | --- | --- | --- |
| in lap | From the start/finish line to the pit entry | None | The driver going into the pits |
| stop + out lap | From the pit entry to the next crossing of the line | The stop and the out lap together | The driver coming out |

Where the pit lane crosses the line, laps end at the line in the pits as well.
The Grafana dashboards count a stop and the laps either side of it as one lap,
so after the first stop their lap numbers are lower than the workbench's.

### Live against a reference lap

In the Live view, **Axis: Distance** draws the lap being driven against a
reference lap, by distance around the lap. It works for the car and for a
replay. **Whole lap** goes back to the full lap after zooming in.

| Reference | Compares with |
| --- | --- |
| Fastest clean lap so far | The fastest clean lap of the session that had finished by then. In a replay, laps still to come do not count |
| Previous lap | The lap before this one |
| A lap by number | That lap |
| None | Nothing |

At the start/finish line a new lap begins. The lap before stays, faint, ahead
of the car until the new lap reaches it. It is left out when it is already the
reference lap.

The reference lap and `lap.delta` are shown only where comparing makes sense.
Otherwise the panels say why:

| Panels say | When |
| --- | --- |
| In pit | From the pit entry line. The rest of the lap is not compared |
| Out lap | From the pit exit to the next crossing of the start/finish line |
| Part lap | The timing did not start at the start/finish line, for example after the car's computer restarted |
| Stopped | The lap has gone on for more than 30 minutes without a pit stop |
| Waiting for the start/finish line | No lap has started yet |
| No clean lap yet | The session has no clean lap to compare with |
| Reading the start of the lap | The page was opened, or the replay started, part-way round, and the lap so far is being read from the history |

**Reference**, a tickbox on each trace, track map, g-g and readouts panel,
shows or hides the reference lap in that panel. It is on to begin with, except
in readouts, and is saved in the workbook. It works in the Lap view too.

Laps are lined up by where the car was on the track, from its GPS position, and
not by the distance it had driven: two laps on different lines differ in length
by several metres. Where the car is more than 15 m from the reference lap's
line, distance driven is used until it is back. The Lap view does the same, so
both views give the same delta.

### Panels

| Panel | Shows |
| --- | --- |
| Traces | Up to 8 channels, one lane per unit. A channel without a unit has its own lane |
| Readouts | Up to 24 channels as large values, coloured by their limits |
| Track map | The line driven. In a lap view each corner is named beside it, wherever the car has got to |
| g-g | Cornering g across, acceleration up and braking down, a point per tenth of a second |
| Corners | Each section of the lap: time lost to the reference lap, and entry, minimum and exit speed. Click a row to show that section |
| Car camera, session control | The other pit pages, embedded |

In a lap view colour says which lap: the lap is blue and the reference lap
orange in every panel, and channels that share a lane take lighter and darker
shades. The traces name the track's sections under the axis and shade the
corners. Sections come from the track's JSON sidecar, loaded with
`tools/track_sections.py`; a track without any has no names and an empty
corner table.

**Panels**, at the right of the toolbar, adds a panel to the worksheet or puts
its layout back as it started.

Scroll to zoom, drag to pan, double-click to go back to the newest data or the
whole lap. A readout shows a dash when its channel has sent nothing for 30 s,
unless the channel is one that is only sent when it changes (see below).

`lap.in_pit` is 1 from the pit entry line to the pit exit line and 0 elsewhere.
The workbench works it out from the car's lap events.

Three channels come from the pit's strategy service and not from the car:
`strategy.fuel_remaining_l`, `strategy.burn_l_per_lap` and
`strategy.laps_to_dry`. Each has one value per strategy evaluation (a lap, a
pit stop), which stands until the next. When the session ends, or strategy has
no figure to give, the readout shows a dash and the trace stops.

The page header says what the page is following, with a green dot while data
arrives and an amber one when it does not or the history cannot be read. Click
it for the sample rate, drawing time, frame rate and where the history came
from.

The header also shows what is firing: the number of alerts and the first two
names, amber for warnings and red when any is critical. Hover for the full
list. It reads the notifier every 5 s and says so when the notifier does not
answer or the alert rules have stopped reporting in. Click it to open the
alerts page, where alerts are acknowledged; the workbench does not acknowledge
them. The strip is hidden when `OPENLAPS_WORKBENCH_NOTIFIER_URL` is not set.

A **workbook** is a set of worksheets, saved on the pit so that every screen
can open it. One ships with openlaps and cannot be changed: *Default*. Use
**Save as** to make your own from it.

| Worksheet of *Default* | Shows |
| --- | --- |
| Live | Readouts, engine speed and pressures, the car camera and session control |
| Lap review | One lap against a reference lap: traces, corner table, track map and g-g |
| Driver inputs, Engine, Temperatures and pressures, Fuel and electrical | Live traces |
| Reliability | Oil pressure per 1000 rpm, knock, lambda, manifold pressure, engine protection and the check-engine light, over 30 minutes |

## Units and limits

`deploy/pit-config/workbench.yaml` sets the units channels are shown in and the
values at which a readout turns amber or red. Restart the service after
editing it:

```bash
docker compose -f deploy/pit-compose.yaml restart workbench
```

The same file also sets:

| Key | Does |
| --- | --- |
| `held` | Channels sent when they change and not at a rate, such as the lap number and last lap time. Their value stands until the next one |
| `lap_times` | Channels in seconds that a readout shows as a lap time (1:24.40) |
| `calculated` | Channels the page works out from others, named `calc.<name>` |

A calculated channel is a ratio: one channel divided by another, both in the
units shown and averaged over the same interval first. It is drawn, read out
and compared between laps like any other channel, but only the workbench has
it: it is not stored and alerts cannot use it.

```yaml
calculated:
  calc.oil_pressure_per_1000_rpm:
    units: "psi per 1000 rpm"
    ratio: { of: car.oil_pressure, to: car.rpm, scale: 1000, over_s: 1, to_at_least: 500 }
```

Limits are written in the units shown. They only colour the page: alerts come
from the profile's `alarms.yaml`.

## Access

There is no login. Anyone on the pit network can read the car's data and save
or delete workbooks. The service connects to the database as the read-only
Grafana role, and refuses a WebSocket opened by a page from another site.

Saved workbooks are in the `workbench-data` volume.

## What moves from Grafana

Grafana keeps every dashboard until its replacement has been used at an event.
Then the dashboard is removed in its own change.

| Dashboard | Worksheet of *Default* | State |
| --- | --- | --- |
| Car: traces | Driver inputs, Engine, Temperatures and pressures, Fuel and electrical | Ready to try, with fuel remaining, burn per lap and laps to dry from the strategy service |
| Car: live | Live | Readouts ready to try, with lap number, last and best lap, fuel remaining, and firing alerts in the page header |
| Driver | Lap review | Ready to try: traces with section names, time lost, track map, g-g and the corner table |
| Reliability | Reliability | Ready to try. Knock is shown as its level, not as a count |
| Pit wall, Strategy, Session report, System status | None | Stay in Grafana: they are tables, clocks and status, not traces |

Alert rules stay in Grafana (ADR 0011).

## Development

```bash
(cd web && npm ci && npm run build)   # and again after a front-end change
tools/workbench_dev.sh                # against a running pit stack
```

The page is in `web/` and builds into `src/pit/workbench/static/`, which is not
committed. The image builds it. `npm test` runs the front end's tests and
`npm run dev` serves it with reload, passing API calls to a workbench on port
8091.
