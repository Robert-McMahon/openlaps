# Verify the stack

Run these checks after installation, upgrades and configuration changes.

## Container state

```bash
docker compose -f deploy/pit-compose.yaml ps
```

Long-lived services should be running and healthy. `migrate` and
`provision-streams` should have exited successfully.

## Leafnode and sourced stream

```bash
curl -fsS http://127.0.0.1:8222/leafz
nats --server nats://127.0.0.1:4222 stream report
```

The pit should report one leafnode. `TELE_VEHICLE` should exist, declare no
subjects, and advance toward the vehicle's `TELE` sequence.

With the link tunnel enabled, the leafnode's `ip` in `/leafz` is `127.0.0.1`
(the tunnel's local port). Any other address means the leafnode is outside
the tunnel. The tunnel logs the path it connected over and a line of
statistics every 30 s:

```bash
docker compose -f deploy/pit-compose.yaml logs --since 2m link
journalctl -u openlaps-link --since -2min   # on the vehicle
```

## Application health

```bash
for port in 8080 8081 8082 8083 8084 8085 8086 8088 8089 8090 8091; do
  printf '%s ' "$port"
  curl -fsS "http://127.0.0.1:$port/health" || true
  printf '\n'
done
curl -fsS http://127.0.0.1:8087/v1/health
curl -fsS http://127.0.0.1:3000/api/health
```

Port `8083` may be unavailable when NTRIP is intentionally disabled.

| Port | Service |
| ---: | --- |
| 8080 | session-control |
| 8081 | ingest-writer |
| 8082 | live-decoder |
| 8083 | ntrip-client |
| 8084 | timing-extrapolator |
| 8085 | pit-monitor |
| 8086 | notifier |
| 8087 | ntfy |
| 8088 | strategy |
| 8089 | timing-feed |
| 8090 | watch |
| 8091 | workbench |

## Decode and storage

```bash
uv run tools/decode.py \
  --server nats://127.0.0.1:4222 \
  --stream TELE_VEHICLE --watch
```

```bash
docker compose -f deploy/pit-compose.yaml exec timescaledb \
  psql -U openlaps -d openlaps \
  -c "SELECT count(*), max(time) FROM v_samples_named;"
```

## Live and dashboards

```bash
mosquitto_sub -h 127.0.0.1 -p 1883 -t 'openlaps/#' -v
```

With `OPENLAPS_LIVE_SOURCE=direct`, the live-decoder's health endpoint shows
where the gauges are coming from:

```bash
curl -fsS http://127.0.0.1:8082/health
```

`live_frames` should rise while a dashboard with live panels is open.
`live_fallback` should be `false`; `true` means no frames have arrived and
the gauges are reading the pit's copy of the stream. `live_selected` is the
number of channels being asked for, and `live_idle` the number left out
because nothing is showing them.

Confirm both Grafana data sources are healthy and dashboards show current data.
Provisioned dashboards query stable database views and use MQTT only for live
panels.

## Control path

Start a test session through session-control, then inspect the vehicle `CMD`
stream and a resulting lap event. This proves pit-to-vehicle control separately
from vehicle-to-pit telemetry.
