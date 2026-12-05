# Telemetry

Status: local recording built, the upload to the clouds not yet. DashQL records anonymous telemetry events in the OPFS of
the app and will upload them to the clouds that it connects to. A client learns from the cloud which of its events the
cloud lacks and sends only those. The upload runs in the background, and a tab of the internals shows how far it got.
This doc collects the decisions and what is still open. [monitoring.md](monitoring.md) weighs heartbeats to Cloudflare
for the web app. Telemetry needs no server of ours: the events go to the clouds of the user
([cloud.md](../design/cloud.md)), next to the published workbooks.

## What we want to know

- **Setup.** How long an app instance takes to start, step by step: the core, the migrations, the restore, the
  embedded Hyper. Per platform, browser and width class.
- **Workbooks.** How often workbooks are opened, imported, created, published and opened from a cloud, and how large
  they are (counts of scripts, attachments, results).
- **Runs.** Single scripts and Execute All: how long they take, how many scripts run, fail, are cancelled or are served
  from stored results, and how large the results are (rows and bytes). Per kind of connector.
- **Connections.** Logins and catalog refreshes per connector, their duration and outcome.
- **Time.** How long instances live and how long they are visible.
- **Errors.** Which kinds of failures happen, by code, never by message.

## What never goes in

An event holds ids, kinds, counts, sizes and durations. It never holds:

- the text of a script or of a statement, the names of scripts, workbooks, folders, attachments, tables or columns;
- the values of inputs or of results;
- hosts, URLs, ports, accounts, logins, tokens or the params of connections;
- the text of an error. An error becomes a code that the core gives it (the kind of the error, the connector, the
  phase), a message may carry SQL or names;
- the ids of scripts or connections. Workbooks are the exception: their ids are random UUIDs that say nothing about the
  workbook, an event names its workbook by its local id (`workbook_id`) and a published one by the ids of its cloud.

The kinds and attributes of the events are a fixed list in the core (below). A new attribute is a change of the code,
reviewed against this list, not a free-form field that a caller fills.

## Ids

- **The client.** A UUID that stays with the OPFS of the origin: every tab and every launch of the app on one browser
  profile, or of one desktop app, shares it. It is created once, a v4 UUID, and kept in `telemetry/client.json`. It is not
  in the manifest: "Clear all data" keeps it unless the user asks to forget the telemetry too (Open).
- **The instance.** A UUIDv7 per instance, i.e. per page load of a tab and per window of the desktop app. v7 starts with
  the milliseconds of its creation, so the ids of a client sort by time and the files of the telemetry folder list in the
  order of the instances. The instance folder of the embedded Hyper (`instances/<uuid>/`, a v4 from
  `crypto.randomUUID()` in `hyperdb_opfs_instance.ts`) has an id of its own for now; one id for both is open.
- **The index.** Every event of an instance carries `event_index`, counting from 0 without gaps in the order the rows
  are written. `(instance_id, event_index)` is the key of an event, here and in the cloud. The sync relies on the order:
  what the cloud holds up to its `max(event_index)` is complete, because no row with a smaller `event_index` is written
  later.
- **Traces and spans.** Every event is a span of a trace, with the ids of the W3C trace context (see Spans).

`crypto.randomUUID()` gives only v4. A v7 is 48 bits of `Date.now()`, the version and variant bits and 74 random bits
of `crypto.getRandomValues`: `uuidv7` of `platform/telemetry/telemetry_folder.ts`, no package. The page creates it before the
runtime, which takes the ids with its platform. The client id needs no order and stays a v4.

## Events

An event is one row of a single schema: a fixed envelope, the duration and the outcome that every event has, and named
attributes from the fixed list of its kind.

| Column | Arrow type | |
|--------|------------|-|
| `client_id` | `FixedSizeBinary(16)`, extension `arrow.uuid` | the client |
| `instance_id` | `FixedSizeBinary(16)`, extension `arrow.uuid` | the instance |
| `event_index` | `UInt32` | the number of the event in its instance |
| `trace_id` | `FixedSizeBinary(16)` | the trace: one per action at the top, e.g. Execute All, opening a workbook, the setup |
| `span_id` | `FixedSizeBinary(8)` | the span of the event, random, given when it begins |
| `parent_span_id` | `FixedSizeBinary(8)`, nullable | the span that this one is a part of, null at the top |
| `event_timestamp` | `Timestamp(ms, UTC)` | when the event began, milliseconds since the Unix epoch |
| `app_version` | `Utf8` | `DASHQL_VERSION` |
| `build_mode` | `Utf8` | `DASHQL_BUILD_MODE`: `production` or `development`, the dev server and test runs |
| `platform` | `Utf8` | `web`, `tauri-macos`, `tauri-ios`, `electron` |
| `kind` | `Utf8` | e.g. `script_run` |
| `workbook_id` | `FixedSizeBinary(16)`, extension `arrow.uuid`, nullable | the local workbook that the event belongs to |
| `elapsed` | `Float64` | how long the event took in seconds, with the fraction; 0 for an event without a duration |
| `outcome` | `Utf8`, nullable | `ok`, `failed` or `cancelled`; null for an event that can't fail |
| `error_code` | `Utf8`, nullable | why it failed, e.g. `connection.auth`, `query.syntax`, `query.timeout`; null unless `failed` |
| `attributes` | `Utf8`, extension `arrow.json`, nullable | a JSON object of the other attributes of the kind, by name: `{"rows": 48211, "result_bytes": 3145728}` |

A row of a file is a row of the cloud table without `uploaded_at`: the file needs neither its name nor its first event
to be read, and the upload copies the rows. The ids and the context repeat in every row, some 90 bytes per event.

- **The context.** `app_version`, `build_mode` and `platform` are the same for every event of an instance and nearly
  every query slices by them, so they are columns of every row rather than attributes of `instance_started` that a
  query joins back to. In a column store they compress to nothing. `build_mode` keeps our own development and the test
  runs out of the numbers.
- **Spans.** The events of an action form a tree, as the spans of a trace in OpenTelemetry: the `script_run`s of a
  `run`, the `setup_step`s of `setup_done`. A span gets its id when it begins and its row when it ends, so a parent is
  written after its children, which name it already. That is why the tree doesn't use `event_index`: an `event_index`
  given at the beginning would be written out of order and break the sync. An event without a duration is a span of
  length zero, its parent the span that is open, if any. A span at the top starts a trace, its children share its
  `trace_id`, so "everything of this Execute All" is `WHERE trace_id = ...` without a walk of the tree.
- **Across processes.** The ids are those of `traceparent` (W3C Trace Context): the harness of an agent in the desktop
  app can hand a `traceparent` to the page with its call, so the question and the runs it causes share a trace. An
  export to an OpenTelemetry backend maps the rows as they are.

- **The timestamp.** `Timestamp(ms, UTC)` is an `Int64` of milliseconds since the epoch that readers know as a time,
  Hyper and `apache-arrow` read it without a conversion. An event with a duration is stamped when it began, `elapsed`
  says how long it took in seconds, so its end is `event_timestamp + elapsed * interval '1 second'`. The page takes the
  time from `performance.timeOrigin + performance.now()`, which doesn't jump with the clock of the system during an
  instance.
- **The ids.** The client and the instance as the canonical UUID type of Arrow, 16 bytes. The upload writes them as
  text, as the store does with every id. The ids of traces and spans are bytes.

A first list of kinds:

| Kind | Duration | Attributes |
|------|----------|------------|
| `instance_started` | | `browser`, `browser_version` (major), `os`, `width_class`, `cores`, `memory_gb` (rounded), `storage_version` |
| `setup_step` | the step | `step` (the steps of the app setup page: core, migrations, restore, hyper, …) |
| `setup_done` | from the start of the navigation | `workbooks` restored |
| `visible` | visible since the last one | sent with the next flush, so the time of an instance is the sum |
| `workbook_opened` | until it is shown | `origin` (`local`, `native`, `import`, `cloud_preview`), `scripts`, `attachments`, `results`, `cloud_workbook_id` and `cloud_version_id` of a preview |
| `workbook_created`, `workbook_deleted` | | |
| `workbook_imported`, `workbook_exported` | the import or export | `format`, `file_bytes`, `scripts`, `attachments`, `results`, `cloud_workbook_id` and `cloud_version_id` of an import from a cloud |
| `workbook_published` | the publish | `data_bytes`, `results_included`, `cloud_workbook_id`, `cloud_version_id` |
| `run` | the run | `trigger` (`script`, `execute_all`, `input`, `agent`, `open`: the run on the embedded Hyper when a workbook is shown), `scripts`, `ok`, `failed`, `cancelled`, `cached`, `not_run` |
| `script_run` | the script | `connector`, `statements`, `rows`, `result_bytes`, `cached` (served from the stored result) |
| `connection_login` | the login | `connector` |
| `catalog_refresh` | the refresh | `connector`, `tables`, `columns` |
| `view_shown` | | `view` (`feed`, `dashboard`, `dataflow`, `cloud_overview`, `internals`, …) |
| `agent_question` | until the answer | `tool_calls` (a count, never the question) |
| `telemetry_synced` | the sync | `events`, `statements`, the cloud as an ordinal |

`outcome` is set for every event that can fail, `error_code` for every one that failed. A count or a size is named for
what it counts, also when two kinds count the same thing: `scripts` of a `run` and of `workbook_opened`, never a generic
`n`.

The `script_run` events of a run name the span of its `run` event as their `parent_span_id`.

### Workbooks and clouds

`workbook_id` is the id of the local workbook, the one that the storage of the app keeps. It stays the same for the life
of the workbook, whichever clouds it goes to. In the tables of a cloud `workbook_id` means a published workbook, which
has an id of its own; the two never match, so a join of the telemetry with `dashql.workbooks` by `workbook_id` finds
nothing rather than something wrong.

A workbook may be published to several clouds, each with its own id, and every cloud receives all events. So no row
names a published workbook in a column: the events that link a local workbook to a cloud carry the ids of the cloud in
their attributes, `cloud_workbook_id` and `cloud_version_id`: a publish, the import of a published workbook and the
opening of a preview (a preview is a fresh local workbook every time it opens). A cloud finds its own links by the ids
that are in its tables, the ids of other clouds are in none of them:

```sql
WITH links AS (
    SELECT DISTINCT u.client_id, u.workbook_id,
           (u.attributes->>'cloud_workbook_id')::uuid AS cloud_workbook_id
    FROM dashql.telemetry_events u
    WHERE u.attributes->>'cloud_workbook_id' IS NOT NULL
      AND (u.attributes->>'cloud_workbook_id')::uuid IN (SELECT workbook_id FROM dashql.workbooks)
)
SELECT l.cloud_workbook_id, count(*) AS runs
FROM dashql.telemetry_events u JOIN links l USING (client_id, workbook_id)
WHERE u.kind = 'run'
GROUP BY 1
```

A view `telemetry_workbook_links` may keep the links for the queries of the telemetry.

A kind keeps its meaning: what its duration spans and what its attributes say. A change of the meaning is a
new kind (`script_run_2`), never a silent change of the old one, so a query over many app versions doesn't mix them.
New attributes may be added to a kind, readers of older rows see them as missing.

Where they come from:

- **The core.** Runs, scripts, workbooks, imports, exports and catalog refreshes are the state of the runtime
  ([core_first.md](../agents/core_first.md)): the runtime records their events where it reports them. The recorder
  (`telemetry.rs` of the core runtime: the kinds, the spans, the encoding) lives in the runtime of the bindings
  (`runtime/telemetry.rs`), which flushes it to the platform. The runs record a `run` with a `script_run` per script that
  ran or reused its stored result, from the events of the scripts of the run (`RunTelemetry` of `runtime/telemetry.rs`, fed by
  `script_event` of the host of a run in `runtime/runs.rs`); a script that never started is an event without a duration. A run that the shutdown
  stops records its started scripts and itself as cancelled at once, the flush of the shutdown takes them. The other
  kinds of the core are not recorded yet.
- **The host.** What only the page knows, the setup steps before the core exists, visibility, the width class and the
  views, goes to the recorder through the commands of the runtime (`runtime.telemetry.record` and `beginSpan`, the methods
  `recordTelemetry` and `beginTelemetrySpan` of the module) with a kind and attributes of the fixed list. The core refuses a
  kind that isn't one, the facade logs it, and drops the attributes that the kind doesn't have and any value that is no
  string, number or boolean. The app records `instance_started` when its runtime starts, `visible` whenever the page
  is hidden, and the setup once it opened a workbook: the loading page notes when its steps start and end
  (`noteAppSetupStatus` of `telemetry/app_telemetry.tsx`), and `recordAppSetup` records a `setup_done` from the start of the
  navigation with a `setup_step` per step as its children. `view_shown` is not recorded yet.

## The telemetry folder

```
<OPFS root>
└── telemetry/
    ├── client.json                  { "clientId": "<uuid>" }
    ├── <instance>.<segment>.arrows  the events of an instance, segments of 1 MiB, each an Arrow IPC stream
    └── sync.json                    what the clouds hold, see Sync (not yet)
```

- **Segments of an instance, one writer per segment.** Only the instance writes its segments, so tabs never share a
  file and no lock guards the appends. The appends of an instance land in the order of their calls
  (`createRuntimeTelemetry` of `platform/telemetry/telemetry_folder.ts` chains them). A segment that reached 1 MiB
  (`TELEMETRY_SEGMENT_BYTES` of the core) is done: the next flush starts the next segment with the schema, `event_index`
  goes on across them. A file without a segment in its name, `<instance>.arrows` of the first version, is segment 0.
- **The provider.** `AppTelemetryProvider` of the app reads the client id (`readTelemetryClientId`) and creates the id of the
  instance once per page load; the runtime waits for it. A folder that can't be read leaves the app without telemetry. A
  test that renders the runtime without the provider records nothing.
- **The format.** An Arrow IPC stream (`.arrows`, the media type `application/vnd.apache.arrow.stream`): the schema
  message, then record batches, each an encapsulated message (`0xFFFFFFFF`, the length of the metadata, the FlatBuffer,
  the body). Appending a batch appends its message, nothing before it changes. A file holds no end-of-stream marker: a
  stream may end without one, and a marker would have to be cut off before the next append.
- **No dictionaries.** A dictionary of a stream file can only grow by delta batches, which not every reader takes. The
  strings of an event are short and few, `Utf8` columns cost little.
- **One schema per file.** The schema of a segment is the one of the app version of its instance, an instance never
  changes it. A newer app adds columns at the end and reads older files by the names of their columns, a missing
  column reads as null.
- **Debounced appends.** The recorder buffers events and flushes them as one batch 5 s after the first event since the
  last flush (`TELEMETRY_FLUSH_DELAY_MS`), and right away when the page is hidden, when the desktop app closes a window and
  when the runtime shuts down (`runtime.telemetry.flush()`). `pagehide` gets no time for an append, the events after the
  last flush of a closed tab are lost; hiding the page flushes first in most cases. An append that fails loses its
  events, the status counts it.
- **Torn appends.** A write that stopped halfway leaves a partial message at the end. Readers take the batches up to
  the first message that doesn't read, the rest of the file is ignored. Only a file whose instance ended can have a
  torn end, nobody appends to it again.
- **Retention and budget.** The folder keeps below 16 MiB (`TELEMETRY_BUDGET_BYTES`) and 90 days
  (`cleanUpTelemetryFolder`, `telemetryFilesToRemove`): the segments of instances that started more than 90 days ago go, by
  the time of their UUIDv7, then the oldest segments, by instance and segment, until the rest fits. The segment that a
  running instance appends to stays: an instance holds the Web Lock `dashql-telemetry-<instance>` while its page lives
  (`holdTelemetryLock`), and the latest segment of an instance whose lock is held is never removed. The cleanup runs when
  an instance starts and whenever it starts a new segment, so a window that stays open for weeks keeps the folder
  small too. With the sync it will also remove the segments that every cloud known to `sync.json` holds completely. An
  event is some 150 bytes, a segment some 7000 events.

### Writing Arrow

The core has `arrow-ipc` already (`executor/ipc.rs`, `workbook_format/tables.rs`), so the core encodes and the page only
moves bytes ([core_first.md](../agents/core_first.md)):

- The first flush of an instance returns the schema message and the first batch, each later one a batch message. With
  `arrow_ipc::writer::IpcDataGenerator::encoded_batch` and `write_message` the core encodes one message at a time into a
  `Vec<u8>`, without a `StreamWriter` that would hold the stream open between flushes. The `StreamWriter` would do as
  well: it writes the schema when it is created and a batch on each `write`, and the bytes after the last flush are the
  new message, `finish` is never called.
- The page appends the bytes: `createWritable({ keepExistingData: true })`, `seek(size)`, `write`, `close`
  (`directory_files.ts` writes the other files of the app the same way). Chromium copies the file into a swap file
  `<name>.crswap` on every `createWritable` and moves it back on `close`, so an append costs the size of the file: fine
  for a file per instance, it would not be for one file of all instances. A `FileSystemSyncAccessHandle` in a worker
  appends in place, but needs a worker and holds an exclusive lock, there's no need for it at this size.

In TypeScript alone, `apache-arrow` (21.2, already a dependency) could do it: `tableToIPC(table, 'stream')` of a table
of the new events is the schema message, the batch and the end-of-stream marker; the batch is that minus the bytes of
`tableToIPC` of an empty table of the same schema (schema and marker) and minus the 8 bytes of the marker. It works, but
puts the schema of the events into TypeScript, a second copy of what the core knows.

Reading: `arrow_ipc::reader::StreamReader` returns the batches one by one and ends at the end of the bytes without a
marker; a torn message is an error after the batches before it. `apache-arrow`'s `RecordBatchReader` does the same in
the internals tab, which shows the events of a file.

## The cloud table

The fourth migration of the cloud store (`CLOUD_MIGRATIONS` of `cloud/cloud_store_schema.ts`) adds one table:

```
dashql.dashql.telemetry_events
```

| Column | Type | |
|--------|------|-|
| `client_id` | `uuid` | |
| `instance_id` | `uuid` | |
| `event_index` | `integer` | |
| `trace_id` | `bytea`, or `text` of 32 hex | |
| `span_id` | `bytea`, or `text` of 16 hex | |
| `parent_span_id` | `bytea`, or `text` of 16 hex | |
| `event_timestamp` | `timestamptz` | when the event began |
| `app_version` | `text` | |
| `build_mode` | `text` | |
| `platform` | `text` | |
| `kind` | `text` | |
| `workbook_id` | `uuid` | the local workbook, not a published one |
| `elapsed` | `double precision` | seconds |
| `outcome` | `text` | |
| `error_code` | `text` | |
| `attributes` | `json` | read with `attributes->>'connector'` |
| `uploaded_at` | `timestamptz` | when the cloud received it |

- **A flexible schema.** The envelope, the duration, the outcome and the workbook are what nearly every event has, the
  rest is JSON under names that say what it is: `(attributes->>'rows')::bigint`. A new kind or a new attribute needs no
  migration. A migration adds a column only for an attribute that many queries need as a column, and clients fill it and
  `attributes` both from then on. The migrations of the store only add tables and nullable columns
  ([cloud.md](../design/cloud.md#evolving-the-tables)), which this follows.
- **JSON in Hyper.** Hyper has a `json` type with `->`, `->>` and `json_array_length`
  (`host/hyperdb/integration/iceberg.test.ts`). The upload inserts the text of the object cast to `json`, so a cloud
  refuses an object that isn't JSON. Whether Database.com and a Hyper server do the same is to check (Open).
- **The instances.** The context of an instance is in every row, the rest of its attributes (browser, OS, width class)
  in its `instance_started` event. No second table to keep.
- **Ids as text.** Like the other tables of the store, the ids are `uuid` and selected as text
  ([cloud.md](../design/cloud.md#published-workbooks)).
- **Duplicates.** An `INSERT` whose answer got lost may have landed, the next sync sends its events again. Queries count
  `DISTINCT (instance_id, event_index)`, or a cleanup of the cloud setup removes duplicates. No unique key: Hyper has
  none to enforce it.
- **Readers.** A cloud is the place to read telemetry: a workbook of queries over `telemetry_events` is the dashboard, published
  to the cloud like any workbook.

## Sync

Whenever a cloud comes online and its tables are current (`CloudStateProvider`), and every 10 minutes while it stays
online, the sync of that cloud runs in the background:

1. **Ask the cloud.** `SELECT instance_id::text, max(event_index) FROM dashql.telemetry_events WHERE client_id = $client
   GROUP BY instance_id`: what the cloud holds of this client, one row per instance. A cloud without the table (the
   tables are older than the fourth migration) is skipped, the installer offers the update as for any migration.
2. **Compare.** For every file of the telemetry folder, the events after the `max(event_index)` of its instance are missing,
   all of them for an instance that the cloud doesn't list. The events of the running instance count up to its last
   flush.
3. **Upload.** The missing events, in the order of their instance and index, as `INSERT INTO ... SELECT CAST(...) FROM
   (VALUES ...)` statements of at most 512 KiB, the way the store inserts rows (`cloud_sql.ts`). Statements run one at a
   time, each lands whole or not at all, and the `max(event_index)` of the next sync starts after the last one that
   landed.
4. **Remember.** `sync.json` keeps per cloud connection the `max(event_index)` per instance that the cloud answered or
   that the upload reached, and when the sync ran. It only saves work: step 1 is the truth, a lost `sync.json` costs a
   full comparison, not a duplicate.

- **One tab syncs.** The sync of a cloud holds the Web Lock `dashql-telemetry-sync-<connection-id>`, a tab that doesn't get
  it skips the round.
- **All clouds.** Every cloud with the table gets the events of the client, each compared on its own.
- **The cost.** Step 1 is a scan of the client's rows: a client of years has some 10⁵–10⁶ events, `max` over them is
  cheap for Hyper. The upload of an instance is a few statements.
- **Which code.** The comparison and the statements are rules of the runtime, the core reads the files (bytes the page
  hands it) and the answer of step 1 and returns the statements. The page runs them through the query executor like
  every statement of the store, so they show in the queries viewer. Today the store is TypeScript of the app
  (`cloud/`); the sync starts next to it and moves into the core with it.
- **Turning it off.** `telemetry` of the app settings, on by default (not built yet): off stops recording and
  syncing, the folder stays until it ages out. A cloud can refuse telemetry by not having the table: the installer offers
  the fourth migration as optional (Open).

## The internals tab

A tab Telemetry in the internals overlay (`diagnostics/telemetry_view.tsx`), next to the logs and built like them:

- The list of the events of an instance, the segments in order, read with `apache-arrow` up to an append that stopped
  halfway: time, kind, elapsed, outcome and attributes; a click shows an event as JSON. It shows this instance and
  follows its appends (`runtime.telemetry.status()`, read every second while shown), the arrows of the header step to the
  newer and older instances of the folder: what is recorded is visible to the user.
- Later, per cloud: whether it has the table, when it last synced, the state of the running sync (asking, uploading
  `k / n` statements), the last error, and per instance how many events it holds of how many. A button syncs now.

## Prior art

What others put into an event, and what this design takes from them. From memory of their docs, check before relying
on a detail.

- **Mozilla Glean** (Firefox): a `client_id` per profile, pings with a `seq` per kind of ping so the server sees gaps,
  `start_time` and `end_time`, and a `client_info` of every ping (app build, channel, OS). Every metric is declared in a
  reviewed `metrics.yaml` with a data review. Closest to this design: the numbered events and the context, the fixed
  list of kinds.
- **OpenTelemetry** logs and spans: the context of a process as resource attributes (`service.version`, `os.type`), an
  event name, attributes as key-value pairs, and a span id with a parent, the tree of the spans here.
- **Segment, RudderStack, PostHog**: an anonymous id, a message id for deduplication, `event` and free `properties`, a
  `context` object (app version, OS, locale) on every event, and the times `originalTimestamp`, `sentAt` and
  `receivedAt`, from which the server corrects the clock of the device. Here `(instance_id, event_index)` is the message
  id, and durations come from the monotonic clock of the page, so a wrong clock only moves the day an event counts for.
- **Snowplow**: every event is self-describing, `iglu:vendor/name/jsonschema/1-0-0`; a change of its meaning is a new
  version of the schema. Here a new kind does the same job without a registry.
- **VS Code**: `machineId` and `sessionId`, common properties on every event, and every event splits its fields into
  `properties` (strings) and `measurements` (numbers), each named for what it is. Every field is
  classified (system metadata, call stack, …) in the code.

## Plan

1. Done: the recorder in the core, the schema, the kinds, the spans, the encoding of flushes, the reader of torn files
   (`tests/telemetry_test.rs` of the core runtime).
2. Done: the telemetry folder in `@akohn/dashql`, the client id, the appends, the retention (`telemetry_folder.test.ts`,
   `runtime_telemetry.test.ts`).
3. Partly done: the runs and scripts of the core, the instance, the setup and visibility of the page. Open: workbooks,
   imports, exports, catalogs, logins, views, agent questions, and the rows and bytes of a `script_run`.
4. Done: the internals tab with the local files (`telemetry_view.test.tsx`).
5. The fourth cloud migration, the sync, its state in the internals tab. Tests against the embedded Hyper like
   `cloud_store.test.ts`.
6. A workbook of telemetry queries, published to the local cloud in the examples.

## Open

- **Clear all data.** Whether it removes `telemetry/` and the client id with the rest, or keeps the client so its history
  in the clouds goes on. Leaning: remove both, a user who clears the data starts fresh.
- **Consent.** A line in the privacy notice. Whether recording is on by default in the web app and the desktop app, and
  whether the first cloud that has the table asks before the first upload.
- **Whose cloud.** A cloud of a company receives the telemetry of personal workbooks of the same browser profile. The
  events hold no names, but the counts and times are still the user's. Opt-in per cloud may be the cleaner rule.
- **Optional migration.** The store's migrations run in order and all of them; a cloud that wants no telemetry table needs
  either an optional migration, the first of its kind, or the table outside `CLOUD_MIGRATIONS`, created on request.
- **Span ids in Hyper.** Whether `bytea` reads back as Arrow from Hyper, or the ids are better kept as lowercase hex
  `text` like the UUIDs.
- **JSON across hosts.** A `json` column on Database.com and a Hyper server, and how Hyper returns `json` as Arrow:
  as `Utf8`, with the extension `arrow.json` or without. Readers of the cloud parse the text either way.
- **Error codes.** The core has no stable codes of errors yet, `error_code` needs a short list per connector and phase.
- **Timing of setup.** The steps before the core loads (fetching and compiling the Wasm) are measured by the page with
  `performance.now()` against navigation start; the Tauri app may need its own start time.
- **The width class and the browser.** `navigator.userAgentData` is Chromium-only; elsewhere a parse of the user agent
  into a few families and the major version of the browser (`browserOf` of `app_telemetry.tsx`), nothing more precise:
  no user agent string, it adds little and helps to tell users apart. The web views of the desktop and iOS apps name no
  version. No version of the OS either: the user agents freeze it (macOS 10.15.7, Windows NT 10.0, Android 10, iOS
  18.6 since Safari 26), a parse would record wrong values. On Apple devices the major of Safari follows the one of
  the OS; the Tauri app could ask its host for the real one later.
