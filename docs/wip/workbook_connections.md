# Workbook Connections

The connections that the scripts of a workbook run on are a part of the workbook of their own, like its inputs
(`design/workbook_inputs.md`): every view shows them above the inputs, with their health and the one action that each
needs. A workbook that someone shared then says what it needs before it runs: a login, an import, a replacement.

## Status

| Part | Status |
|------|--------|
| The dataflow: a `CONNECTION` edge from a connection to the statements that read its relations (`design/dataflow.md`) | done |
| The connections of the scripts, without the pending connection of the workbook, in the core | planned |
| The feed: a section Connections above the inputs, one row per connection | planned |
| The console: the same rows in its sidebar, above the inputs | planned |
| The board: the same section above the inputs | planned |
| The dataflow canvas: a box per connection with its edges | planned |
| The bar of the workbook without the connection buttons | planned |
| A button Connections at the top right with an overlay of every connection, in place of the section of the left sidebar | planned |

## Which connections

The connections of a workbook are the connections of its scripts, distinct, in the order of their first script. A
connection gets its row with the first script that runs on it and loses it with the last one. A connection is added by
picking it for a script, in the header of the script or in the composer; the section has no button to add one.

- **The embedded Hyper** has a row only if a script runs on it. Every workbook uses it for the materialized results of
  scans, the attachments and the data frames, a row for that would be noise.
- **The pending connection** of a workbook, the connection of the next script while it has none, has no row: the
  composer shows it. A workbook without scripts has no section. `Workbook::connection_ids` keeps the pending
  connection, a connection that a workbook uses is never deleted, the section needs the connections of the scripts
  alone.
- **A shared connection**, a workbook without scripts that holds a connection (`design/workbook_tables.md`), passes
  the params of a connection along and shows no rows.

## A row

A row is one line: the logo of the connector, the label of the connection, its health, and the action that the health
calls for: connect, log in, import (a preview of a published workbook, locked until the import), or replace (the
connection is gone). A click opens the settings of the connection (`ConnectionSettingsOverlay`), the overview with the
catalog and the queries opens from the menu of the row. The rows replace the connection buttons of the bar of the
workbook (`WorkbookConnectionButtons`), there is one place that shows the health of a connection of the workbook.

The board shows the same section as the feed. Collapsing the sections by themselves, e.g. while every connection is
online, is left for later, together with the script cards.

## The dataflow

A connection is a box of the canvas like an input, with an edge to every statement that reads a relation that the
database of the connection provides: a relation that no statement of the session wrote before, also one that the
catalog doesn't know yet. A script that reads only the result of another script gets its data from that script, not
from the connection, and has no edge from the connection. The edges are derived from the tolerant plan of the
session like the other edges of the dataflow (`dataflow::derive_session_dataflow`). The runs ignore them: a change of
an input and a run of targets follow only the references and the relation edges (`workbook_run/plan.rs`).

## The connections of the app

The section Connections of the left sidebar goes. The sidebar keeps the workbooks with the clouds as a folder below
them. A button Connections at the top right, beside the overlays of the stripe and in the dark chrome of a compact
window, opens an overlay of every connection of the app: those of the workbook, those of other workbooks and the
unused ones, with the creation, the merge, the deletion and the settings of a connection. A connection of the overlay
opens its overview in place of the feed, as the sidebar does today. The button shows no health: the section of the
workbook shows the health of what the workbook needs.
