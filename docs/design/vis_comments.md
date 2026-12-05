# Visualizations as comment tags

A query is visualized by a `@vis` tag in the comments directly before it, `@board` places it on the
dashboard and `@flow` places its script on the dataflow canvas. The script stays plain SQL: every engine and
tool runs it unmodified, and only DashQL reads the tags.

```sql
/**
 * Revenue per region.
 *
 * @vis vegalite
 * {
 *   "mark": "bar",
 *   "encoding": {
 *     "x": {"field": "region", "type": "nominal"},
 *     "y": {"field": "revenue", "aggregate": "sum"}
 *   }
 * }
 * @board width=6 height=3
 */
SELECT region, revenue FROM sales;
```

## Tags

The tags are comment tags (see `core_parser.md`): a line whose first text is `@vis`, `@board` or `@flow`
starts a tag that runs to the next tag line or the end of the comment, like the block tags of Javadoc, so one
comment can hold several tags. `@vis table`, `@vis kpi`, `@board` and `@flow` with content on their line end at
their line, the lines after them are ordinary text.

| Tag | Content |
|---|---|
| `@vis vegalite` | A Vega-Lite spec as JSON object, on the same line or the next, after the optional `highlight` arg of its emphasis on the line of the tag (see Emphasis). The statement is the data, `data` is ignored with a warning. |
| `@vis markdown` | The row template as Markdown, from right after the kind to the end of the tag. Rendered once per result row, `{{field}}` placeholders take the values of the columns. The card reads the first 100 rows of the result from the compute database, a result with more shows a warning triangle below them (`CappedRows`). |
| `@vis kpi` | A KPI card as `key=value` args, all optional: the columns `value` and `x`, the change `delta` (`previous`, `first` or `none`) or the column `base` of the base of the change, the direction of a good change `better` (`up` or `down`), the d3-format specifier `format` of its numbers and the `chart` behind the value (`line`, `bar` or `none`). See KPI cards. |
| `@vis table` | Nothing, the result table is the visualization. |
| `@board` | The dashboard placement as `key=value` args: `row`, `column`, `width` and `height`, all integers. |
| `@flow` | The placement of the script on the dataflow canvas as `key=value` args: the position `x` and `y`, the width of the box `width` and the height of its chart `height`, all integers. |

Older scripts write `@vis board` (or `@vis card`) and `@vis flow`. They are read like `@board` and `@flow`, also by
their capabilities, and the rewrites and the formatter write them as `@board` and `@flow`. The analyzer, completion,
highlighting, the rewrites and the formatter classify a tag with one function, `vis_family_tag` of
`analyzer/vis_tags.rs`, which also holds the tag names, the args of `@board`, `@flow` and `@vis kpi` and the grid
width.

### Args

The `key=value` args of `@vis kpi`, `@board`, `@flow` and of `@vis vegalite` before its JSON are read with the SQL
scanner of DashQL (`vis_args.rs`), so
a value is written like in SQL: a name (`revenue`), a quoted name (`"Total Revenue"`), a string in single quotes
(`'Monthly revenue'`, `''` for a quote) or a number with an optional sign (`-120`). Unquoted names fold to lowercase
like in a query, a quoted name keeps its case and its spaces, so `value="Total Revenue"` names the column of
`as "Total Revenue"`. A key is a word, the args are separated by whitespace, and whitespace around `=` is allowed
(`row = 1`), like in `@param :min = 10`. A word that a `=` follows is the next key, so `value= x=day` has no value.
Text without a `=`, a quote without its end and an unknown key are warnings, the first arg of a key wins.

The analyzer, the highlighting, the completion, the formatter and the rewrites read args with the same scanner, so
they agree on where an arg begins and ends. `=` and not `=>` or `:`, because the tags are annotations, where
`key=value` is the norm (Malloy tags, sqlcommenter, dbt `config`), `=>` is SQL syntax that the old `VISUALIZE`
clause used (see Why comments), and `:` starts the references and parameters of DashQL (`:orders`, `:min`).

```sql
/**
 * Revenue per region.
 *
 * @vis vegalite {"mark": "bar", "encoding": {"x": {"field": "region"}, "y": {"field": "revenue"}}}
 * @board row=0 column=6 width=6 height=4
 */
SELECT region, sum(revenue) AS revenue FROM sales GROUP BY region;

/**
 * @vis markdown
 * ### {{metric}}
 * **{{value}}** · {{status}}
 */
SELECT metric, value, status FROM metrics;
```

A statement has at most one renderer (`@vis vegalite`, `markdown`, `kpi` or `table`) and at most one `@board`.
The first one wins, the others are warnings. Only queries (`SELECT`) are visualized, not the rows of `RETURNING`,
`EXPLAIN` or `CALL`: a renderer on another statement is a warning. `@board` and `@flow` tags may
annotate any statement and need no renderer; see Dashboard placement and Dataflow placement.

Like in Javadoc, the text before the first tag describes the statement, it is an ordinary comment, and so is
text after a tag that ends at its line. DashQL
writes the Javadoc-style form, but any block comment and runs of line comments work too. The last
tag of a run of line comments ends with the run; older scripts close it with `-- @end`, which is still
accepted:

```sql
-- @vis table
-- @board width=12
SELECT * FROM orders;
```

## Emphasis

A chart emphasizes the series or the bars of the rows where a boolean column of the query is true: they keep their
colors, the others turn gray, the way a chart says "this one" without a second chart. The query computes the column,
the `highlight` arg of `@vis vegalite` names it before the JSON, on the line of the tag:

```sql
/**
 * Revenue by region
 * Daily, last 60 days
 *
 * @vis vegalite highlight=is_emea
 * {"mark": "line", "encoding": {"x": {"field": "day", "type": "temporal"}, "y": {"field": "revenue", "type": "quantitative"}, "color": {"field": "region", "type": "nominal"}}}
 */
SELECT day, region, revenue, region = 'EMEA' AS is_emea FROM daily_revenue;
```

- A view with a nominal or ordinal color field: a series with a highlighted row keeps its name and gets the categorical
  colors in order, starting with the first, every other series is gray. The legend lists the highlighted series and
  `Other` in gray, tooltips and the crosshair name every series. Lines and trails are drawn as two layers, the gray
  series below the highlighted ones; bars and areas keep their stacks and their order in one view.
- Bars or points over a nominal or ordinal x or y without a color field, e.g. ranked bars: the highlighted categories
  get the color of a single series, the others gray, without a legend.
- The chart stays as it is without a highlighted row, when every row is highlighted, with more highlighted series
  than categorical colors, and for a spec that the emphasis doesn't read: composed views and facets, a layer with an
  encoding of its own, a color with a condition or an aggregate, a field of a nested value, a single line.

The gray is the subtle foreground of the theme (`--color_fg_subtle`, `muted` of `ChartColors`), lighter than the labels
in the light scheme and darker than them in the dark one. The analyzer warns about a `highlight` that is no output
column of the query (unless a `*` hides the columns), a string or a number instead of a name, a missing value and an
unknown arg; the chart shows anyway. The core carries the column next to the spec, `highlight_column` of the compiled
visualization (`highlightColumn` of `ResolvedVisualizeQuery`), the spec keeps the JSON of the tag. `withEmphasis` of
`@akohn/dashql/platform/workbook/chart_emphasis` rewrites the spec when the chart is rendered, after the look and the
crosshair of the charts, in the charts of the app and in chart images: it reads the values of the rows, like the
crosshair, so it is TypeScript. A rewrite of the chart, e.g. by the chart builder, keeps the args of the tag.

## KPI cards

A KPI card shows one value large, the way dashboards show their key figures in a row on top: the value of the last
row of the result, its change, and a chart of the value across the rows behind it.

```sql
/**
 * Revenue
 *
 * @vis kpi value=revenue x=day
 */
SELECT day, sum(revenue) AS revenue FROM sales GROUP BY day ORDER BY day;

/**
 * Refunds
 * Last 7 days
 *
 * @vis kpi value=refunds x=day base="last week" better=down format='$,.3~s'
 */
SELECT day, refunds, lag(refunds, 7) OVER (ORDER BY day) AS "last week" FROM daily_refunds ORDER BY day;
```

- `value` is the column of the value, the last column of the result without it. `x` is the column of the x axis of
  the chart, without it the first column, unless that is the value. A column is a name, quoted if it has spaces or
  capitals (see Args); a string or a number is a warning.
- The value is the one of the last row in the order of the result, so a query orders its rows. A number is written
  compactly from ten thousand on (`1.24M`), any other value as the table shows it.
- `delta` is the change next to the value, in percent: `previous` (the default) against the row before the last one,
  `first` against the first row, `none` shows only the value. A base of zero or null shows no change. The change
  names what it compares with, the x of the row of its base (`vs Sep 2`).
- `base` is the column of the base of the change instead: the change compares the value with the value of that column
  in the last row, so the query defines the period, e.g. `lag(revenue, 7) OVER (ORDER BY day) AS "last week"`, and
  the change reads `vs last week`. It also works for a result of one row. A `delta` next to it is a warning and
  ignored.
- `better` is the direction of a change that is good: `up` (the default) or `down`, e.g. for costs or latency. The
  change is green when it is good, red when it is bad and grey when there is none, and its arrow shows the direction,
  so the color is not the only sign.
- `format` is a [d3-format](https://d3js.org/d3-format) specifier in single quotes, the language of the formats of
  Vega-Lite: `format='$,.3~s'` (`$1.23M`), `format='.1%'` (`5.2%`). It formats the value, the base of the change and the
  labels of the values of the chart. The SI prefixes of `s` are written like compact numbers, `K` for thousands and `B`
  for billions (`$34.4K`, not `$34.4k`). Without it numbers are compact. The analyzer checks the specifier with the grammar
  of d3-format (`formatSpecifier`), a bad one is a warning and the card shows compact numbers.
- The chart draws every row with a number as value. An x axis of numbers, dates or timestamps places the rows by their
  value, any other x axis spaces them evenly in the order of the result.
- `chart` is the chart behind the value: `line` (the default), a line with its area, `bar`, a bar per row from zero
  in the order of the rows with the last bar stronger, or `none`.
- A result of one row shows only the value, e.g. `SELECT sum(revenue) FROM sales`, and its change against a `base`
  column, a result without rows a dash.
- The card reads the last 1000 rows of the result from the compute database (`KPI_CARD_ROWS`), never the whole result:
  the chart draws those, and `first` compares with the first of them. A result with more rows shows a warning triangle
  in the corner of the card (`CappedRows`), `dashql vis` marks it with ⚠.

The chart is ambient, like the background charts of Grafana's stat panel and Kibana's metric: it spans the full width
of the lower part of the card, from 45% of its height to the bottom, behind the text, and its line and bars are faint.
The value stays clear of it, the change at most overlaps its top. The labels of its axes sit inside it: the first and
the last x in the bottom corners, the smallest and the largest value at the right end of their rules. Dates are as
short as the span of the axis allows (`Sep 1`, `Jan`, `10:00`). The rules and labels take the grid and label colors
and sizes of the Vega-Lite config of the app (`chart_config.ts`), the bars have 4px round ends and square bases at zero
with 2px gaps like the bars of the charts, and the charts write their numbers like the value of a card: the config gives
every number without a format of its own, in axes, legends, texts and tooltips, the format of `formatKpiNumber`
(`8,000`, `12.5K`), and a share of a normalized stack is a percentage. So KPI cards and charts read as one family. The
header of a KPI card shows over it while the card is hovered or focused.

A KPI card is 3 columns wide and 3 rows high, four of them fill a row of the board. A `@board` with a width or a
height overrides each. The cards sit with the other visualizations, `@board row=0` keeps them on top. The analyzer warns
about an unknown arg, a column of `value`, `x` or `base` that is no output column of the query (unless a `*` hides the
columns, like for Vega-Lite), an unknown `delta`, `chart` or `better`, a `delta` next to a `base` and a `format` that
d3-format rejects, the card shows anyway.

The core reads the tag (`KpiSpec` of the analyzer, `KpiSpec` of `visualization.fbs` in the compiled
visualization) and leaves a column it doesn't name null. `readKpi` of `@akohn/dashql/platform/workbook/kpi_reading`
picks the columns of the result and reads the card from its rows: the core knows the output columns of a query only
when no `*` hides them, the result always has them, and the reading goes through every value, so it is TypeScript (see
Compilation and rendering). It formats every number it shows with the `format` through d3-format, the core only
checks the specifier, like Vega-Lite formats the values of a chart. The card of `@akohn/dashql-react`
(`components/visualization/kpi_view`) draws the reading, `dashql vis` prints it for an agent and checks it
(`kpiProblems`, see `docs/design/agent_integration.md`).

The tag is named after the KPI card of dashboards. `metric` would read well too, but it is the name of a defined
measure in semantic layers, which a card that shows a column of a query is not.

## Card title

The description of the statement that a card shows, its last statement, titles the card. The first line of the
description that is not empty is the title, the other lines of its paragraph are the subtitle, joined with spaces. The
header of the card shows the title over the subtitle in one muted line, a card without a description shows the name of
the script. Rename still renames the script and starts from its name, which stays in the tooltip of the title. A KPI
card shows the title instead of the name of its value column and the subtitle as the window of the value:

```sql
/**
 * Revenue
 * Last 28 days
 *
 * @vis kpi value=revenue x=day
 */
SELECT day, sum(revenue) AS revenue FROM sales WHERE day > current_date - 28 GROUP BY day ORDER BY day;
```

The core reads the caption with the description of the annotation (`AnalyzedScript::caption`), the editor session
passes it to the app as `caption` of the script annotations, like the board placement.

## Dashboard placement

The dashboard is a 12-column grid with zero-based coordinates. A row is as high as a collapsed card. `row` and
`column` are optional starting hints, `width` defaults to 6 columns and `height` to 6 rows. Invalid values are warnings
and normalized: coordinates must be non-negative, the width is clamped to 1 through 12, the height is at least 1, and a
card is moved left to fit the grid. The dashboard writes a moved or resized card back into the `@board`
tag of the statement it shows (see Rewriting tags).

Every script of the workbook is a card, placed by the `@board` tag of its last statement. A script whose last
statement has no renderer is a collapsed card: a header of one row, 4 columns wide by default, whose width can change,
but not its height.

The board has two sections, each a grid of its own: the collapsed cards on top, the visualizations below. `row` and
`column` count from the top left corner of the section of the card, and a card moves and resizes within its section.
A card that gets its first renderer or loses its last one changes the section: the rewrite of the renderer also removes
its `@board`, and the card flows into its new section with the default size of the section. The cards with a `row` or
`column` are placed first, in the order of the workbook, the cards without one then take the first free space, row by
row.

The header of a collapsed card offers the renderers of a query as icons:

- **Table** writes `@vis table`.
- **Chart** writes the chart that the columns of the latest result suggest and opens the chart builder, which stages
  its edits as a diff, like in the feed. The core picks the form from the Vega-Lite types of the columns
  (`visualize::suggest_vegalite_spec`, `DashQL.suggestVegaLiteSpec`; the app derives the types from Arrow with
  `vegaLiteTypeOf`), the first rule that matches wins: a temporal and a quantitative column are a line over time, the
  first quantitative column as y and a series per value of the first categorical column; a categorical and a
  quantitative column a horizontal bar per category, ranked by `"sort": "-x"` unless the category is ordinal; two
  quantitative columns the points of the first over the second; anything else, and a card without a result, a bar
  chart without fields. The chart builder of the feed starts a script without a chart the same way. The spec goes
  through the same rewrite as any other chart.
- **Markdown** writes a template from the columns of the latest result, the first column as heading and the others
  in a line below, and opens the editor to adjust it.
- **KPI** writes `@vis kpi` without args, the card shows the last column of the result.

An edit button opens the script in an editor over the board. A script whose last statement is no query, e.g. one
that only creates a table, is a collapsed card without renderers. A `@board` tag alone does not make a query a
visualization.

## Dataflow placement

The [dataflow view](dataflow.md) draws every script as a box on a canvas. `@flow x=.. y=..` is the
position of the top left corner of the box in canvas pixels, negative coordinates are fine. `width=..` is the width
of the box and `height=..` the height of the chart below its visualized statement, both positive canvas pixels; a
resized box writes them. Each part is optional, but `x` and `y` come together: `@flow width=400` sizes a box that
is placed automatically. A script has one placement: the first `@flow` tag in statement order wins, later ones are
warnings. A coordinate without the other one or a size that is not positive is left out with a warning, a tag with
nothing valid left is ignored. Like `@board`, it needs no renderer and may annotate a statement that is no
query, so a script that only creates a table is placed too. A `@flow` tag alone does not make a query a
visualization. A script without a position is placed automatically, a box without a size has the default width and
chart height.

```sql
/** @flow x=-40 y=120 */
CREATE TABLE trips AS SELECT * FROM external('trips.parquet');

/**
 * @vis table
 * @flow x=360 y=120 width=480 height=320
 */
SELECT * FROM trips;
```

## Rewriting tags

`vis_rewrite.rs` sets, replaces or removes the tags of a statement, addressed by its statement id:
`Script::rewrite_vis_renderer` the renderer (`VisRenderer`: a Vega-Lite object, a Markdown template, the args of
a KPI card or the table) and `Script::rewrite_vis_board` the board placement (`VisBoard`), which replaces the `@vis board`
or `@vis card` of an older script by `@board`. They return the new text, the app writes it as an edit of the script (`rewriteVisRenderer`
and `rewriteVisBoard` of the script session). The visualization of a script in the app carries the
statement id, from the compiler for the terminal query and from the planner for any visualized query, so
a card moves also when a statement follows the query.

`Script::rewrite_vis_flow` sets or removes the position of a script (`VisFlow`), addressed by the script
instead of a statement: it replaces the first `@flow` tag where it is and removes the others, a new one goes after
the `@vis` and `@board` tags of the terminal statement, and removing the position removes every `@flow` tag
(`rewriteVisFlow` and `removeVisFlow` of the script session).

The tags are edited in the annotation of the statement (`annotation.rs`): its comment tags
(`@vis`, `@board`, `@flow`, `@param`) as one list, the `Annotation` with the description (`preamble`: the text of the
ordinary comments in front of the statement and the text before the first tag of a block comment) and the tags, each a
name and content lines whose first line is the text on the line of the tag. `Script::read_annotation` reads it, `Script::rewrite_annotation` replaces it; the app and
core-js reach both as `readAnnotation` and `rewriteAnnotation` of a script or script session, with the
annotation as JSON (`{"preamble": [...], "tags": [{"name": ..., "lines": [...]}]}`). The `@vis` rewrites
are small edits of the annotation, the description and any other tag are written the same way. The annotation printer is shared with the formatter, so an edit and a formatting print the same
comment.

Writing an annotation consolidates it. The comments in front of the statement become one comment, in place of the
first of them, with the description on top:

```sql
-- @param :year = 2024                    /**
-- @end                           =>      * @param :year = 2024
/* @vis vegalite {"mark": "bar"} */       * @vis vegalite
SELECT region, revenue FROM sales         * {"mark": "bar"}
WHERE year = :year;                       * @board width=6 height=3
                                          */
                                         SELECT region, revenue FROM sales
                                         WHERE year = :year;
```

- The comment is printed like the formatter prints tagged comments (see Formatting), with the
  indentation of the comment it replaces.
- The edited tag is printed anew, the other tags keep their content as written. Text that followed a tag
  on its line stays there.
- The description goes in front of the tags: the ordinary comments in their order, wherever they were, and the text
  before the first tag of a block comment, separated from the tags by an empty line. After a tag it would read as
  the content of the tag. Other blank lines between the comments of the annotation are removed.
- A new renderer goes before the other `@vis`, `@board` and `@flow` tags, after the parameters. Adding the first
  renderer or removing the last one removes the `@board` tag, the card changes the section. A new board placement
  goes after the renderer, or where a renderer would go. A statement without comments gets a new comment on the line
  before it. A renderer needs a query, a board placement any statement.
- Removing the last tag leaves the description as the comment, without a description it removes the comment.
- An annotation that would not read back unchanged is an error: an unknown tag name, a line with a line
  break, a continuation line that starts with a tag.

`/*` would nest and `*/` would end the comment: in Vega-Lite JSON they can only be part of strings and
are escaped as `/\u002a` and `*\/`, which keeps the value. A Markdown template or a description with
`/*` or `*/` is an error.

## Analysis

`analyzer/vis_tags.rs` builds a `VisualizationSpec` per visualized query after the analysis passes,
with warnings (`INVALID_VIS_TAG`, `INVALID_DASHBOARD_LAYOUT`) whose spans point into the comment:

- an unknown kind, an unknown or non-integer `board` or `flow` arg, a `flow` without `x` or `y`, a second
  `flow` of the script, args after `table`, an unknown `kpi` arg, column or `delta`;
- a missing body of `vegalite` or `markdown`, malformed JSON, a spec that is no JSON object, an unknown `vegalite`
  arg or a `highlight` that is no output column;
- a `field` that is no output column of the query. Names that the spec defines itself (`"as"`) are
  fine, a nested field (`date.month`) refers to its first part. The check is skipped if a `*` hides
  the columns of a relation with an unknown schema.

A renderer with an invalid body leaves the query a plain query.

The position of the script is `AnalyzedScript::flow`, the editor session passes it to the app as
`flow_position` of the script annotations. The dashboard placement of the script is `AnalyzedScript::board`, the
`@board` of the last statement with or without a renderer, passed as `board_position`, and the caption of its card
`AnalyzedScript::caption`, from the description of the last statement, passed as `caption` (see Card title).

## Compilation and rendering

The compiler (`dashql-core/src/compiler.rs`) describes a terminal query with a visualization as
`VISUALIZE` for the editor, the planner attaches the visualization to the node of any visualized query, and
runs execute the plan. The executed SQL is the statement as written, the tags are comments: no renderer rewrites the
query that the connection receives, also not the aggregations and bins of a Vega-Lite spec. The backend SQL snapshots
show it for every renderer (`tests/snapshots/backend_sql/vis.tpl.yaml`, see `workbook_inputs.md`). In the shell, the
tags are plain comments.

- `vegalite`: the Vega-Lite spec of the tag is passed through, with `$schema` and the statement as
  `data.$sql` (`visualize/vegalite_generator.rs`). Every Vega-Lite property works, DashQL does not need
  to know it. The column of its emphasis travels next to it (see Emphasis).
- `markdown`: the template is parsed once with pulldown-cmark (CommonMark) and encoded as a safe
  FlatBuffer AST (`visualize/markdown`). `{{field}}` placeholders become `FIELD` leaves, raw HTML is
  discarded, and unsafe or dynamic link destinations are not emitted as links: the link or image becomes a
  span with its text, without URL and title. A field only renders as text, so a link title or the language of
  a code fence (the first word of its info string) with a field is left out. `fields` lists every placeholder
  of the template, also those in parts that are left out. The app renders the AST once per result row and
  substitutes the formatted Arrow values as React text.

  A placeholder is `{{`, a name without braces and `}}`, the name trimmed of spaces and line breaks. The
  placeholders are found before CommonMark parses the template, so they work in any text, code included.
  Braces that form no placeholder stay text: empty braces, single braces, an unclosed `{{`. Of more opening
  braces, the last two open the placeholder, so `{{{a}}}` is the field `a` between literal braces (the values
  are always text, there is no unescaped form like in Mustache). A backslash escapes the first brace as
  CommonMark does: `\{{a}}` is the text `{{a}}`, `\\{{a}}` a backslash and the field. Code spans and code
  blocks have no backslash escapes in CommonMark, there `\{{a}}` keeps its backslash.
- `kpi`: the columns, the delta, the base, the better direction and the format of the tag
  (`visualize::pack_kpi_spec`). The app reads the value, the
  change and the points of the chart from the result table and draws the chart as an SVG path.
- `table`: the app renders the result table.

## Authoring

Completion works inside comments (`completion_vis.rs`), although the rest of the completion skips them:

- `@` at the start of a comment line completes the tag names, `@vis ` the kinds, `@board `, `@flow `,
  `@vis kpi ` and `@vis vegalite ` before its JSON the args that are not used yet. The values of `highlight=` are the
  output columns of the query. The values of `value=`, `x=` and `base=` of a KPI card are the output
  columns of the query, quoted if they need it, also in a quote that is still typed (`value="To`), those of
  `delta=` its kinds of change, those of `chart=` its charts and those of `better=` `up` and `down`.
- In the JSON of `vegalite`, a tolerant scanner (`vis_text.rs`) finds the key path at the cursor and whether
  a key or a value follows, also in JSON that is still typed. Keys come from a table per path (spec, mark,
  encoding channels, field definition, scale, axis, legend; nested `layer` and `spec` specs are specs),
  values from the Vega-Lite enums (mark, field and scale types, aggregates, time units). `field` values
  are the output columns of the query. Keys and values are inserted as JSON strings.
- In a `markdown` template, `{{` completes the output columns.

A rewrite of the chart of a script checks the spec before it touches the script: it must be a JSON object that Vega-Lite
compiles without errors or warnings (with empty data), and the analyzer must not warn about the new tag,
e.g. about a `field` that is no output column or about `data`. `Script::rewrite_vegalite` then replaces
the renderer tag of the terminal query (`vegalite`, `markdown`, `kpi` or `table`) or adds one, and consolidates
the annotation like the other rewrites (see Rewriting tags); the spec is printed compactly (see Formatting).

The editor highlights comment tags like code (`vis_highlight.rs`), so the tags of an annotation read
alike: every tag (`@vis`, `@board`, `@flow`, `@param` and an `@end` of older scripts) is a
keyword, the JSON of `vegalite` is split into keys (identifiers) and strings, numbers and booleans (literals),
the kind of a `@vis` tag is a keyword, the keys of the args of `@board`, `@flow`, `@vis kpi` and `@vis vegalite` and `{{field}}`
placeholders are identifiers, the values of args literals: numbers as numbers, names and strings as strings. The
comment markers of every tagged region step back. Other editors show the tags as plain comments.

Highlighting, completion and the spans of analyzer warnings read the JSON of `vegalite` tags with the same
scanner (`vis_text.rs`) over the content lines of the tag joined into one text. It never fails: unclosed
strings end with their line, and unbalanced brackets and missing commas are scanned as they come. Every
key, value and array element knows its slot and depth, so a warning points at the top-level `data` key or
at the `field` value, not at the same text elsewhere. `serde_json` builds the values.

## Formatting

The formatter prints comments with tags as one canonical comment (`formatter/comments.rs`), in the
style of Javadoc, JSDoc and Doxygen: a single line stays on the line of `/**` (`/** @vis table */`),
otherwise `/**` and `*/` are on lines of their own and every line has a ` * ` gutter. The gutter keeps
lines that start with `*`, e.g. Markdown emphasis or lists. The comments in front of a statement with a tag among
them are its annotation and are printed as one comment, the same comment that a rewrite prints: the ordinary
comments are the description on top, printed as written, and an empty line separates it from the tags. Elsewhere,
tagged comments that follow each other with nothing but whitespace between them (block comments and tagged regions
of line comments) are merged into one, and ordinary comments between them keep them apart.

`@vis table`, `@vis kpi`, `@board` and `@flow` tags and the args of `@vis vegalite` are printed on one line with their
args as written, each
`key=value` without whitespace around the `=` and separated by single spaces (args with warnings stay as written), the
`@vis board` and `@vis flow` of older scripts as `@board` and `@flow`, the JSON of `vegalite` on the lines after its args compactly with the key order kept (`compact_json.rs`),
Markdown and the values of `@param` verbatim. A JSON value that fits in the rest of
its line stays on one line, objects and arrays that don't fit put each entry on a line of its own with
2-space indentation, so a spec reads like the Vega editor prints it instead of one key per line. The
JSON fills the formatting width behind the gutter; rewrites, which have no formatting width, use 80
columns. Malformed JSON stays as written, and comments whose content contains `/*` or `*/` keep their
original form, since it would end or nest the comment.

## Why comments

The previous `VISUALIZE USING <renderer> (...)` clause mirrored Vega-Lite's JSON with `=>` and
parentheses. It did not read like SQL, made every charted script invalid SQL for other engines and
tools, and had to be cut off before execution anyway. Comment annotations are established for tooling
(sqlc `-- name:`, HugSQL `-- :name`, Liquibase `--changeset`, sqlcommenter, optimizer hints `/*+ */`),
and Malloy's `# bar_chart` tags are the closest precedent for charts.
