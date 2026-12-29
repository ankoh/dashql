# Workbook Connections

The connections that the scripts of a workbook run on are a part of the workbook of their own, like its inputs
(`design/workbook_inputs.md`): every view shows them above the inputs with their health, a card opens the settings of
its connection. A workbook that someone shared then says what it needs before it runs.

## Status

| Part | Status |
|------|--------|
| The dataflow: a `CONNECTION` edge from a connection to the statements that read its relations (`design/dataflow.md`) | done |
| The connections of the scripts, without the pending connection of the workbook (`scriptConnectionIds`) | done |
| The feed: a section Connections above the inputs, one row per connection (`WorkbookConnectionStrip`) | done |
| The console: the same rows in its sidebar, above the inputs | done |
| The board: the same section above the inputs | done |
| The health of a connection of the workbook shows in its card alone, the bar of the workbook shows none | done |
| The page of the connections at `/connections` with their catalogs (`ConnectionsPage`), a page of the rail; the left sidebar holds no connections | done |
| The dataflow canvas: a box per connection with its edges | done |
| Replace a connection that is gone from its row | planned |

## Which connections

The connections of a workbook are the connections of its scripts, distinct, in the order of their first script. A
connection gets its row with the first script that runs on it and loses it with the last one. A connection is added by
picking it for a script, in the header of the script or in the composer; the section has no button to add one.

- **The embedded Hyper** has a row only if a script runs on it. Every workbook uses it for the materialized results of
  scans, the attachments and the data frames, a row for that would be noise.
- **The pending connection** of a workbook, the connection of the next script while it has none, has no row: the
  composer shows it with its health and opens its settings. A workbook without scripts has
  no section. `connectionIds` of the workbook view keeps the pending connection, a connection that a workbook uses is
  never deleted; the section takes the connections of the scripts alone (`scriptConnectionIds`).
- **A shared connection**, a workbook without scripts that holds a connection (`design/workbook_tables.md`), passes
  the params of a connection along and shows no rows.

## A row

A connection is a small card of one line, the cards wrap in a row like the filters of the parameters: the logo of the
connector and the label of the connection, its health at the right like in the list of the connections (a dot in
the color of the health, it pulses while the connection connects), in words in its tooltip. A click on the card opens
the settings of the connection (`ConnectionSettingsOverlay`), where it connects, nothing connects by itself. The
catalog of a connection is on the page of the connections, the last page of the rail. A hovered run button that a
connection blocks pulses the rows that are not connected. The cards are the one place that shows the health of a
connection of the workbook. A connection that is gone has no row yet, the import maps it.

The board shows the same section as the feed. Collapsing the sections by themselves, e.g. while every connection is
online, is left for later, together with the script cards.

## The dataflow

A connection is a box of the canvas like an input, with an edge to every statement that reads a relation that the
database of the connection provides: a relation that no statement of the session wrote before, also one that the catalog
doesn't know yet. A statement without another source of data computes it on its connection and has an edge from it too,
so every chain of scripts starts at the connection that it runs on. A script that reads only the result of another
script gets its data from that script, not from the connection, and has no edge from the connection. The edges are
derived from the tolerant plan of the session like the other edges of the dataflow
(`dataflow::derive_session_dataflow`). The runs ignore them: a change of an input and a run of targets follow only the
references and the relation edges (`workbook_run/plan.rs`).

## The connections of the app

The connections have a page of their own (`connections/page/connections_page.tsx`), the last page of the rail. It
belongs to no workbook: `/connections` lists the connections, `/connections/<id>` shows one, and the query names a
relation of its catalog (`?database=hive&schema=sales&table=orders`, `relationSearch` of `app/router.ts`). The state of
the route keeps the workbook, so the other pages of the rail lead back to it. The views of the workbook stay mounted
behind the page.

- **The list** has every connection of the app in one flat list with its health, by connector: Hyper, Database.com,
  Salesforce, Trino (`ConnectionListView`). The pickers of a connection follow the same order after the connections of
  the workbook. The button above the list creates a connection and opens its settings; no workbook uses the connection
  until a script runs on it.
- **The bar** names the connection. Refresh, Settings and the menu of the connection (`ConnectionActionMenu`) are at its end:
  the rename, the shared link, the merge, the replacement and the deletion. The rename edits the name in the bar, a
  double click on it as well.
- **The details** (`ConnectionDetails`) are a row below the bar, each value below its label: the status, the protocol,
  the endpoint, the user, the tables of the catalog and the workbooks that use the connection. The row wraps without the
  room and leaves out what a connection doesn't have. It stays above the catalog and the relation. The status is a
  pill (`StatusPill`) that names the step of the setup that runs or failed (`connectionStatusText`), like the settings of
  the connection. The error of a failed connection shows below the row.
- **The panes** below the details are the catalog, flat and as high as the page, and the relation, which scrolls. The catalog keeps its
  width, the pane next to it asks for a table until the user selects one.
- **The catalog** (`CatalogPane`) is a virtualized tree of the databases, the schemas and the tables, built from the flat catalog of the
  core (`connection_catalog.ts`). The search button in its header expands to a filter, which runs in the core
  (`flattenMatching`) and keeps the tables whose qualified name contains the text. Another click on the selected table
  hides its relation.
- **The relation** (`RelationPane`) shows its columns with their SQL types and if they can be null, without the latter if the
  connection doesn't tell (Salesforce Data Cloud, a catalog from a `.dashql` file). The columns and the sample are boxes
  on the background of the page: the border of a card, a shaded header, muted lines between the rows, and room instead
  of lines between the boxes.
- **The sample** (`RelationSample`) below the columns reads random rows of the relation. The button with its
  size opens a slider over the sizes that the core offers (`SAMPLE_ROWS` of `connections/relation.rs`), 10,000 rows by default. The compute button runs the
  query, shows its progress and analyzes its result like that of a script: the grid with the plots of its columns, which
  describe the sample, not the whole table. The page never reads rows by itself, and nothing stores the sample, it goes
  with the relation. The core writes the queries of
  its strategies (`SampleStrategy`), a segmented control next to the size picks one:
  - *First rows*, the default, picks random rows of the first rows, 1,000,000 by default, a second slider changes them
    (`FIRST_ROWS`). It works on every relation and reads no more than those, a sample of a larger relation doesn't cover the rest.
  - *Table sample* is `TABLESAMPLE SYSTEM (n ROWS)`: random rows of the whole table, on base tables only. Trino doesn't
    offer it, it samples a percentage of a table only (`Connector::samples_table_rows`).

A compact window shows one level at a time, the list, the connection or the relation, with breadcrumbs that lead back
up (`design/narrow_layouts.md`). The settings of a connection delete it as well (`ConnectionDeleteBar`), a connection
that scripts run on names the number of its workbooks instead.
