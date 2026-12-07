# Workbook Inputs

The named scalar parameters of the scripts of a workbook are its inputs. `:min` and `:span` in

```sql
/**
 * @param :min = 10
 * @param :span = interval '3' day
 */
select * from orders where amount > :min and ts > now() - :span;
```

are the inputs `min` and `span`. The feed and the dashboard show the inputs as one filter row at their top, the time
inputs first with presets, the dataflow draws every input as a box with edges to the statements that use it. A changed
value runs every script that the change affects.

## Inputs

`session_inputs::collect_session_inputs` (`dashql-core-runtime`; `DashQLScriptSession.collectInputs` of core-js for the
script of a session on its own, e.g. the draft of the composer) collects the inputs of the scripts of a workbook whose
analysis is current with their text, one per name, in the order of their first use. A table parameter (`from :foo`,
`script_references.md`) and a positional parameter (`$1`, `?`) are no inputs. A scalar parameter `:foo` is an input also
if a script `foo.sql` exists.

An input has:

- **A value.** The literal of the first `@param` tag of the name with a value in workbook order, unset if there is none.
- **A type.** The type of a cast of the parameter, `:min::int` or `cast(:day as date)`, the first cast in workbook order,
  otherwise the type of the literal: `bigint` for an integer, `numeric` for a decimal, `boolean`, `text`, `date`,
  `time`, `timestamp` or `interval`. Casts to different types are a warning. An input without a cast and without a value
  is text. The analyzer reads the type of a cast as a structured type (`analyzer::sql_types`, `SqlType` in
  `analyzed_script.fbs`), the kind (`INT4`, `NUMERIC`, `TIMESTAMP`, a `GENERIC` name, ...) with its precision, scale,
  length, time zone and array dimensions. The names of well-known types map to their kinds, `::int8` and `::bigint` are
  one type, and so is `::pg_catalog.int8`. Another qualified name keeps its schema, `::myschema.mytype`.
- **Its consumers.** The statements that use the input.

## The `@param` Tag

The value of an input is a comment tag (`core_parser.md`, Comment Tags) of every script that uses it:
`@param :name = <literal>`. The parameter is written like in the query, double-quoted if it is no plain word
(`@param :"foo 2" = 'x'`). `@param :min` leaves the input unset. Like `@flow` the tag annotates any statement of the
script, the first tag of a name in statement order wins, a second one is a warning (`INVALID_PARAM_TAG`). The analyzer
collects the tags in `AnalyzedScript.param_values` (`analyzer::param_tags`).

The value is a literal in the Hyper dialect, whatever the connection of the script speaks (`sql_literal`): a number
(`10`, `-2.5`), a string (`'EU'`), `true`, `false`, `null`, or a typed literal (`date '2024-01-01'`,
`timestamptz '2024-01-01 10:00+02'`, `interval '3' day`). The parser of DashQL reads it as the expression of
`select <literal>`, the reader of types of the analyzer (`analyzer::sql_types`) reads the type of a typed literal and
the formatter prints it. Anything else, e.g. `now()` or `1 + 1`, is a warning on the tag and leaves the input unset.
Scripts never hold the literals of another dialect, so DashQL never reads them.

An interval is a number and one unit, `year`, `month`, `day`, `hour`, `minute` or `second`: an integer, seconds may
have a fraction (`interval '1.5' second`). Hyper and Trino read it alike. Interval text, `interval '3 days'` or
`interval '1 day 2 hours'`, is no literal: Trino has no form of it, and DashQL doesn't read the text of intervals. The
unit is part of the value, the type of an input with an interval literal is `interval`.

`param_rewrite::rewrite_param_tag` (`ScriptSession.rewriteParamTag`) writes a literal: the first tag
of the name is replaced where it is and the others are removed. Without a tag a new one goes into the annotation of the
statement that uses the input first, after its other `@param` tags and before its `@vis` tags. A script binds the value
of its own tag and the value of the workbook otherwise. The app writes a value into every script that uses the input, so
the scripts agree and every script holds its values on its own, also when it is exported.

## Binding

The planner binds the inputs of every statement it plans and of every query it inlines: the text of a parameter becomes
the literal printed by the formatter in the dialect of the connection of the statement (`SqlLiteral::print`,
`PlannerConnection.dialect`, which the app derives from the connector like the formatter). A negative number is put in
parentheses, `x-:n` would read as a comment otherwise.

| Literal | Hyper | Trino |
|---|---|---|
| `10`, `-2` | `10`, `(-2)` | `10`, `(-2)` |
| `'it''s'` | `'it''s'` | `'it''s'` |
| `date '2024-01-01'` | `date '2024-01-01'` | `date '2024-01-01'` |
| `timestamptz '2024-01-01 10:00 UTC'` | `timestamptz '2024-01-01 10:00 UTC'` | `timestamp '2024-01-01 10:00 UTC'` |
| `interval '3' day` | `interval '3' day` | `interval '3' day` |

The Trino dialect of the formatter writes the literals of the Hyper dialect that Trino reads differently: Trino reads
the time zone of a timestamp or time literal from its text, so the type of the literal has no zone.

A cast of the parameter in the query applies to the literal, `:min::int` with `'10'` is `'10'::int`. An input without a
value and a literal that the dialect can't express are errors of the plan, with the span of the parameter
(`input :min has no value`). A run of the script fails with them.

The signature of a planned script (`ExecutionGraphScript.signature`) is its AST signature followed by the literals it
binds in the Hyper dialect, `:min=10` per line in name order. The result key of a script follows its values, and the
keys of the scripts that reference it follow it (`workbook_results.md`).

The compiler snapshots (`tests/snapshots/compiler/`, `//packages/dashql-core-runtime:compiler_snapshot_test`)
show the text that a connection receives. A case is a workbook of the runtime: its connections with their dialect, kind,
capabilities and catalog, its scripts, and the values of `inputs` that controls set (`- {name: min, value: 10}`). The
harness applies a value like the app, the literal of `SqlLiteral::from_value` with the type of the input written by
`SetWorkbookInput`, and runs the change of the inputs, a case without inputs runs the workbook. The run
(`workbook_run::start_run`) hands its statements to a host that records them and ends them at once. The snapshot lists
the literal or the error of every value, the statements with their script, their SQL, whether they are the result of the
script with its renderer, the scripts they inline and the file they materialize, the events of the scripts that didn't
run, the failure of the run and the diagnostics of the analyses. `bazel run //tests/snapshots/compiler:update`
regenerates them.

## Running

`setWorkbookInput` writes the value into the scripts that use the input, all of them or none: a script whose comments
can't be written again, e.g. a line comment with `/*`, refuses the value, only a script that doesn't parse is left out.
A refused value runs nothing, the runtime logs why. A mounted editor applies the rewrite as a change
(`ScriptData.externalChanges`), it keeps its cursor and undoes it as one step. `useApplyWorkbookInput` then starts a run
of the workbook with `inputs` (`runWorkbook` of the runtime): the run analyzes the scripts, derives the dataflow and
plans the scripts that the change affects as targets (`affected_scripts` in `workbook_run/plan.rs` of the core runtime),
the scripts that use one of the inputs and every script downstream of them by an inline, scan or table edge, except the
scripts that run only on request (`@manual`, `DataflowScript.manual`); the scripts downstream of them are targets. The
targets run with what they read, the scripts they scan are served from their stored results when their keys are
reusable. A change that no script reads runs nothing. A run that holds the workbook stops, the run of the change starts
once the workbook is free, with the inputs of every change since. The `run` slice of the workbook names the inputs whose
change waits (`pendingInputs`) and those whose change waits or runs (`busyInputs`, the inputs of the run that holds the
workbook and the pending ones): every control of an input, in the filter row, the overlay and the dataflow, shows it
busy from the change until the run that applies it ended.

## The App

The runtime collects the inputs of a workbook with the planner (`planner/session_inputs.rs`) in the derived view of the
workbook, which moves when they change; `readWorkbookInputs` (`workbook/workbook_inputs.ts` of the platform of
`@akohn/dashql`) reads them. `WorkbookInputCard` shows an input: the name (its tooltip names the type) and a control
that follows the type, a number field, a boolean select, a date or a datetime field, a number field with a unit select
for an interval, and text otherwise. The control shows the value without its SQL, `3` and `day` for `interval '3' day`
and `EU` for `'EU'`. The control owns its draft: a typed draft that rests for a moment
(`WORKBOOK_INPUT_COMMIT_DELAY_MS`) is written and runs, Enter and leaving the control write it at once, Escape restores
the value, a changed unit or boolean writes it at once. A literal that the input has is not written again, e.g. Enter
after the rest wrote the draft: it would run the scripts a second time. The core makes the literal of a draft
(`inputLiteral`, `SqlLiteral::from_value`): the type of the input says what the draft is, an input whose type is unknown
reads a number, `true`, `false` or a string. A draft that the type doesn't read, e.g. `ten` for an integer or `1.5`
hours, is marked and not written, and so is one that the comment of the tag can't hold, a text with `/*`, `*/` or a line
break like `s3://bucket/*.parquet`.

- **The filter row.** `WorkbookInputStrip` puts the inputs in one left-aligned row above the content they scope, in the
  section "Parameters". The controls are quiet like the chrome of the charts: 40px high like the header of a script
  card, a hairline border, the name as a muted label, no inner fills or dividers; the row wraps where the width doesn't
  hold it, the same on a phone and on a desktop. The time inputs come first, a date, a timestamp or an interval, then
  the others, both in workbook order (`filterRowOrder`). A time input is a button with its name and value
  (`WorkbookInputFilter`, `30 days` for `interval '30' day`, the date or the timestamp as it is) that opens its presets
  as rows (`WorkbookInputPresets`):

  | Type | Presets | Value of the control | Literal |
  |---|---|---|---|
  | interval | 1, 7, 30, 90 days | `7 day` | `interval '7' day` |
  | date | today, 7, 30, 90 days ago | `2026-11-27` | `date '2026-11-27'` |
  | timestamp | the start of those days | `2026-11-27 00:00:00` | `timestamp '2026-11-27 00:00:00'` |

  The browser computes the days in its time zone when the list opens (`workbookInputPresets`). A preset is a value of
  the control like a typed one: the core makes its literal (`inputLiteral`) and the input applies it the same way, a
  preset that equals the literal of the input writes nothing. The row of the literal of the input has a bold check of
  16px, a hovered row a faint wash that never competes with the check. Behind a hairline in the footer, "Custom" holds
  the control of the input to type any value. Picking a preset closes the list; leaving it writes a typed value first.
  The other inputs, numbers, text and booleans, edit their value in place in the row. The prompt shows the inputs of its
  draft the same way.
- **Feed and dashboard.** The views are boards: every section stands on the stage without a bar, its label written above
  it (`StageSection`). In the feed the connections (`wip/workbook_connections.md`), the attachments and the parameters
  are the head of the document: they stand above the first script and scroll away with the scripts (a child of the list,
  the first row leaves their height free, `topInset` of `FeedRowHeightCache`). The head ends with the label "Scripts",
  the first script stands below it like the content of a section (`feedTopSpace`). A section shows only with content,
  "Parameters" with at least one parameter. On the landing view of an empty workbook they stand above the greeting. The
  dashboard has the sections "Connections", "Parameters", "Scripts" (the scripts without a visualization) and
  "Visualizations", they scroll alike. The inputs belong to the scripts, not to the prompt, so they stay apart from it.
  The docked prompt floats over the bottom of the feed with a shadow and stands out of the scripts by the same width
  left and right, the cards of the scripts lie flat.
- **Parameters in the scripts.** A click on a scalar parameter in the editor of a script in the feed opens its input in
  an overlay below the parameter (`WorkbookInputOverlay`), the same control as in the filter row, the presets with the
  custom value in the footer for a time input, so an input that scrolled away stays at hand. A picked preset closes
  the overlay. The overlay follows the parameter while the feed scrolls and closes once it is out of view. A
  click on a table parameter, `from :orders`, brings the card of the referenced script into view and selects it. The
  core names the parameter under the cursor that the click placed (`parameter` of the cursor context of an editor
  update), `DashQLParameterClickPlugin` only checks that the click hit its text; a click beside it, a double click or a
  click with a modifier only places the cursor.
- **Draft inputs.** The prompt shows the inputs of its SQL draft on its header bar, below the bar of Wobble, as soon
  as the draft holds a parameter (`collectDraftInputs`), on the landing view and on the docked prompt. A value is written
  into the draft as `@param` tag like in a script and nothing runs, the tag goes along when the draft is sent. A
  question has no inputs, `:name` references a script there.
- **Dataflow.** Every input is a box with a header and the value in one row (`dataflow.md`).
