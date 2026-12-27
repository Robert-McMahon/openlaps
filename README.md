# openlaps

Open-source racing telemetry from vehicle to pit: multi-CAN and serial
collection, vehicle-side lap timing, loss-tolerant NATS JetStream transport,
TimescaleDB storage, Grafana dashboards, strategy and alerts.

The car is configuration. Profiles define buses, DBCs, sensors and canonical
channels; hardware targets define the vehicle computer and its device paths.

## What it looks like

The workbench is the pit's page for live traces, readouts and lap review.
Here it replays a lap at twice real time:

![The workbench's Live worksheet replaying a lap: readouts, engine and pressure traces, track map and g-g plot](docs/assets/workbench-live.webp)

Lap review puts one lap against a reference lap, by distance round the track:

![The workbench's Lap review worksheet: speed, driver and engine traces for two laps, a corner table, the track map with corner numbers and a g-g plot](docs/assets/workbench-lap-review.png)

Read the documentation site:

- [Documentation home](https://robert-mcmahon.github.io/openlaps/)
- [Getting started](https://robert-mcmahon.github.io/openlaps/getting-started/)
- [Architecture](https://robert-mcmahon.github.io/openlaps/ARCHITECTURE/)
- [Deployment](https://robert-mcmahon.github.io/openlaps/operations/)
- [Project status](https://robert-mcmahon.github.io/openlaps/status/)

## License

Apache-2.0 — see [LICENSE](LICENSE).

## Development

```bash
uv sync --all-extras --extra docs
uv run pytest
uv run ruff check .
uv run mkdocs build --strict
pre-commit install
```
