# Monitoring

Status: options, nothing built. This document collects how DashQL could learn which devices people use it on and for
how long, in the web app (dashql.app on Cloudflare Pages) and in the Tauri app. The facts about Cloudflare come from
its docs as of 2026-11-28 and change, check them again before building.

## What we want to know

- **Devices**: the platform (`web`, `tauri-macos`, later `tauri-ios`), the OS, the width class of the window
  (`compact` or `expanded`, [narrow_layouts.md](../design/narrow_layouts.md)) and the version of the app.
- **Time**: how many sessions there are and how long they last, per platform and width class.

No cookies and no lasting identity: a session is one launch of the app or one tab, with a random id that is never
stored.

## Option 1: Cloudflare Web Analytics

The beacon of Cloudflare Pages. The policies of `index.html`, `shell.html`, `demos.html`, `oauth.html` and `tools.html`
already allow `https://static.cloudflareinsights.com` ([app_csp.md](../design/app_csp.md)), and Pages injects the
beacon when Web Analytics is on for the project.

- **Gives**: page views, visits, referrers, countries, the type of the device, the browser, the OS, Core Web Vitals.
- **Lacks**: the time people spend. The beacon has no sessions and no users, so it cannot measure them.
- **Routes**: it follows route changes of the History API. Routes after a `#`, such as `tools.html#/<id>`, are
  probably not counted as pages of their own.
- **Tauri**: Pages injects the beacon only into the pages it serves. The Tauri app loads its pages from loopback
  HTTPS ([tauri_origin.md](../design/tauri_origin.md)) and never gets it. Embedding the snippet by hand would load a
  remote script into the app at runtime, report a `127.0.0.1:<port>` host and fail offline.

It answers the question of devices for the web app and nothing else. It costs nothing and needs no code.

## The heartbeat (options 2 and 3)

Both other options take the same events from the app, a heartbeat:

- One module, shared by the web app and the Tauri app, creates a random `launchId` when the app starts.
- Every 60 s while `document.visibilityState === 'visible'` it sends one event with `navigator.sendBeacon`:
  `{ launchId, platform, os, widthClass, version, seconds: 60, first }`. `first` is `1` on the first event of a launch,
  `0` after it.
- The time of a session is the number of its heartbeats times 60 s, the number of sessions the sum of `first`.
  Heartbeats survive what an event at the end of a session does not: iOS stops apps without notice, and a closed tab
  often sends nothing.
- A heartbeat that cannot be sent is lost, there is no queue. Offline time is not counted.
- The web app sends to its own origin or to the endpoint of the stream. The Tauri app sends across origins, a beacon
  as `text/plain` needs no CORS preflight and the app does not read the response. `connect-src` already allows
  `https:`.

## Option 2: Workers Analytics Engine

A dataset of time series that a Worker writes to and the SQL API reads from.

**Writing.** A Worker, or a Pages Function if they support the binding (not confirmed), takes the heartbeat and
writes one data point:

```toml
[[analytics_engine_datasets]]
binding = "USAGE"
dataset = "dashql_usage"
```

```ts
env.USAGE.writeDataPoint({
    indexes: [platform],
    blobs: [platform, widthClass, os, version, launchId],
    doubles: [60, first],
});
```

- A data point has at most 20 blobs (16 KB together), 20 doubles and exactly 1 index (96 bytes). The fields are
  positional, `blob1…blob20`, `double1…double20`, `index1`, plus a `timestamp`.
- A Worker request writes at most 250 data points. `writeDataPoint` does not need an `await`.
- The dataset is created on the first write.

**Sampling.** When many data points arrive for one value of the index, Cloudflare keeps a sample of them, and a
complex query reads a sample too. Each row carries `_sample_interval`, the number of events it stands for.

- Counts are `SUM(_sample_interval)`, sums `SUM(_sample_interval * double1)`, never `COUNT()` or a plain `SUM`.
- Unique counts are exact only on the index. Sessions are therefore counted with `first`, not with
  `count(DISTINCT launchId)`.
- The index is the key of the sampling: `platform` keeps the web app from crowding out the Tauri app. A value unique
  per row slows the queries down.

**Reading.** `POST https://api.cloudflare.com/client/v4/accounts/<id>/analytics_engine/sql` with a token of the
permission Account Analytics Read. The dialect is close to ClickHouse, and Grafana has an integration.

```sql
SELECT blob1 AS platform, blob2 AS width,
       SUM(_sample_interval * double2)      AS sessions,
       SUM(_sample_interval * double1) / 60 AS minutes,
       minutes / sessions                   AS avg_minutes
FROM dashql_usage
WHERE timestamp > NOW() - INTERVAL '30' DAY
GROUP BY platform, width
ORDER BY minutes DESC
```

**Limits and cost.** Workers Free includes 100,000 writes and 10,000 reads (a read is one request to the SQL API)
per day. Workers Paid includes 10 million writes and 1 million reads per month, then $0.25 and $1.00 per million.
Cloudflare does not bill Analytics Engine yet. Data is kept for three months, longer only on request, and there is
no way to delete it.

## Option 3: Basin Pipelines into an Iceberg table

Cloudflare renamed Pipelines to Basin Pipelines, R2 Data Catalog to Basin Catalog and R2 SQL to Basin SQL. All three
are GA.

**Writing.** No code on the server:

1. A **stream** takes JSON arrays at `POST https://{stream-id}.ingest.cloudflare.com`. Authentication is optional and
   off by default. The docs do not describe CORS, the CLI asks for origins. A Worker can send through a binding
   (`env.STREAM.send(records)`) instead.
2. A **schema** of the stream, `{"fields":[{"name":"platform","type":"string","required":true}, …]}`. Events that do
   not match it are accepted and dropped without notice.
3. A **pipeline** of one statement, `INSERT INTO usage_sink SELECT * FROM usage_stream`.
4. A **sink** into Basin Catalog writes Parquet into an Iceberg table that it creates itself; it cannot write into a
   table that exists. It writes a file every 300 s by default, at most every 60 s, so an event shows up after one to
   five minutes.
5. **Basin Catalog** compacts the small files on its own and expires snapshots older than 30 days, keeping the last 5
   (both configurable). Files left behind by compaction are not removed. The data stays as long as we keep it.

Clients never write the Iceberg table themselves: commits from many clients at once, credentials to write in a page
and one tiny file per heartbeat rule it out. The pipeline is the buffer between them.

**Reading.** Engines read the table through the Iceberg REST API of the catalog with a token of "Admin Read". The
catalog hands out SigV4 credentials for the data files. Its docs cover DuckDB, Polars, PyIceberg, Snowflake, Spark,
StarRocks and Trino. Basin SQL queries it from `wrangler basin sql query`.

**Reading with hyperdb-wasm.** The idea is a workbook that reads the table in the browser. Two things stand in the way:

- **Finding the table.** Over plain HTTP nobody can list the bucket, so only the catalog knows the current metadata
  file. Its token must never be in what dashql.app serves, anyone holding it reads the data.
- **What Hyper reads in the browser.** hyperdb-wasm writes and reads Iceberg in folders mounted from OPFS
  (`packages/dashql-app/src/host/hyperdb/integration/iceberg.test.ts`). No code of the app reads Iceberg over HTTP or
  S3 or through a REST catalog. That is the first thing to find out.

Ways around them:

- A workbook in the desktop app with the token in a private connection.
- A small Worker behind Cloudflare Access that serves the files of the table read-only on our own origin and names
  the current metadata file. The page holds no token and needs no CORS, Hyper reads
  `external(…, format => 'iceberg')` over HTTP.
- DuckDB, PyIceberg or Trino against the REST catalog, which works today without any change to DashQL.

**Cost.** Workers Paid ($5 per month) and an R2 subscription. Ingress is free. 50 GB a month of transforms and of sink
output are included, then $0.04 and $0.06 per GB. The catalog includes 1 million operations a month, R2 stores a
GB-month for $0.015. At the volume of heartbeats, the plan is the whole cost.

## Comparison

| | Web Analytics | Analytics Engine | Pipelines into Iceberg |
|---|---|---|---|
| Devices on the web | yes | yes | yes |
| Tauri | no | yes | yes |
| Time spent | no | yes | yes |
| Code on the server | none | a Worker of about 20 lines | none |
| Plan | Free | Free | Workers Paid |
| Retention | Cloudflare's | 3 months | ours |
| Accuracy | sampled | sampled, weighted queries | every event |
| Delay | minutes | seconds | 1 to 5 minutes |
| Reading | dashboard | SQL API, Grafana | any Iceberg engine, DashQL later |

## Leaning

Pipelines into an Iceberg table. It needs no code on the server and leaves a real Iceberg table, which DashQL should be
able to read anyway. Read it with DuckDB or the desktop app first, and in the browser once hyperdb-wasm reads Iceberg
over HTTP. Web Analytics can stay on next to it for the Web Vitals.

## Open

- A line in the privacy notice, and a switch to turn the heartbeat off in the desktop app.
- CORS of the ingest endpoint for the Tauri app, and whether an endpoint without authentication needs a limit against
  junk.
- Whether hyperdb-wasm reads Iceberg over HTTP, and how it learns the current metadata file.
