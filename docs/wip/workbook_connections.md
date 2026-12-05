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
| The bar of the workbook without the logos of the connections | done |
| A button Connections in the stripe at the top right with an overlay of every connection, in place of the section of the left sidebar (`WorkbookConnectionsOverlay`) | done |
| The dataflow canvas: a box per connection with its edges | done |
| Replace a connection that is gone from its row | planned |

## Which connections

The connections of a workbook are the connections of its scripts, distinct, in the order of their first script. A
connection gets its row with the first script that runs on it and loses it with the last one. A connection is added by
picking it for a script, in the header of the script or in the composer; the section has no button to add one.

- **The embedded Hyper** has a row only if a script runs on it. Every workbook uses it for the materialized results of
  scans, the attachments and the data frames, a row for that would be noise.
- **The pending connection** of a workbook, the connection of the next script while it has none, has no row: the
  composer shows it with its health, the overlay of the connections opens its settings. A workbook without scripts has
  no section. `connectionIds` of the workbook view keeps the pending connection, a connection that a workbook uses is
  never deleted; the section takes the connections of the scripts alone (`scriptConnectionIds`).
- **A shared connection**, a workbook without scripts that holds a connection (`design/workbook_tables.md`), passes
  the params of a connection along and shows no rows.

## A row

A connection is a small card of one line, the cards wrap in a row like the filters of the parameters: the logo of the
connector and the label of the connection, its health at the right like in the rows of the connection tree (a dot, a
spinner while it connects), in words in its tooltip. A click on the card opens the
settings of the connection (`ConnectionSettingsOverlay`), where it connects, nothing connects by itself; the arrow at
its end opens the overview with the catalog and the queries in place of the view. A preview of a published workbook shows its
connections locked until the import, they open nothing. A hovered run button that a connection blocks pulses the rows
that are not connected. The rows replace the logos of the connections in the bar of the workbook, there is one place
that shows the health of a connection of the workbook. A connection that is gone has no row yet, the import maps it.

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

The left sidebar holds the workbooks with the clouds as a folder, no connections. The button Connections in the stripe
at the top right, before the client, the version and the color scheme (`NavBarActions`, also in the dark chrome of a
compact window), opens an overlay of every connection of the app
(`workbook/connections/workbook_connections_overlay.tsx`): those of the workbook of the page, those of other workbooks
and the unused ones, with the creation, the merge, the replacement, the deletion and the settings of a connection. A
new connection is the pending connection of the workbook. A page without a workbook has no button. A connection of the
overlay opens its overview in place of the views of the workbook and closes the overlay: the open overview is held
above the page and the stripe (`WorkbookOverviewProvider` in `NavBarContainer`). The button shows no health: the
section of the workbook shows the health of what the workbook needs.
