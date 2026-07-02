# dogtail

Watch a datadog dashboard in your terminal. `tail -f`, but for your dashboards.

Point it at a dashboard id and it draws the whole thing in ascii: the charts,
the grid layout, and refreshing in place. No browser, no alt-tabbing away from
your terminal to check if prod is on fire.

![dogtail rendering a dashboard in the terminal](dogtail.png)

## Setup

Requires node 22+.

```
pnpm install
```

You need **two** datadog keys. An API key _and_ an app key. The API key says
which org, the app key says which user (and carries the permissions, so it needs
`dashboards_read`).

```
DD_API_KEY=...              # the plain hex one
DD_APP_KEY=ddapp_...        # the one that starts with ddapp_
DD_SITE=datadoghq.eu        # your region. wrong site = 403
```

`datadoghq.com` is the default. EU is `datadoghq.eu`, then there's
`us3`/`us5`/`ap1.datadoghq.com`. If everything 403s, this is almost always why.

## Use

```
npx dogtail <dashboard_id> [range] [refresh]
```

- **range** — `30m`, `4h`, `2d`, `1w`. A bare number means hours. Defaults to
  `1h`.
- **refresh** — Seconds between refreshes. Defaults to `30`. `0` = draw once and
  sit there.

```
npx dogtail pol-ows-s4r          # last hour, refresh every 30s
npx dogtail pol-ows-s4r 4h 10    # last 4h, refresh every 10s
```

`r` refreshes now, `q` (or ctrl-c) quits. The header counts down to the next
refresh so you know it's alive.

## Snapshot / piping

Pipe it anywhere and it ditches the full-screen UI, renders one frame, and
exits. good for cron, logs, dumping to a file, whatever.

```
npx dogtail pol-ows-s4r 4h > snap.txt
npx dogtail pol-ows-s4r 4h --snapshot | cleen datadog.png
```

It auto-detects a pipe. `--snapshot` forces it even on a real terminal.

## What it draws

| widget            | how                            |
| ----------------- | ------------------------------ |
| timeseries        | line charts (asciichart)       |
| toplist / treemap | ranked bars                    |
| query value       | the number, big                |
| table             | aligned columns                |
| point plot        | density scatter — time × value |
| group             | nested, grid respected         |

It talks to datadog's v2 query API, so metrics, spans (APM), errors, logs — they
all work, not just metrics.

**units:** it guesses, because the API doesn't hand them over. Bytes for
memory/storage, `ms`/`s` for span durations, and counts get _summed_ over the
window instead of averaged so they line up with what datadog shows. The guessing
is name-based, when it's not sure it shows a plain number rather than a
confidently-wrong unit.

## Caveats, because everything has them

- Widgets that aren't metric/span/log queries (raw log streams, service maps,
  notes...) show `(widget type not supported)`. They don't go through the query
  API, so there's nothing to chart.
- Bytes are decimal SI (`GB` = 1000³), not binary (`GiB`). Easy to flip if you
  care.
- Unit inference is a heuristic. An oddly-named metric might slip through
  unlabelled.
- It's a viewer. One dashboard, read-only. It doesn't manage anything.
