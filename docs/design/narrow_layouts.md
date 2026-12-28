# Narrow layouts

DashQL runs on every width with one UI: a narrow window gets the same views, components and actions as a wide one,
only arranged and sized differently. Nothing is phone-only. A part that a phone needs, e.g. the detail of a row or a
card in full screen, is a part of every width. A phone also has every action of the desktop, including arranging the
dashboard and editing scripts.

## Width classes

| Class | Width | What changes |
|---|---|---|
| compact | below 840px | the phone layout: dark chrome without rail, one pane at a time, the views in a tab bar, the workbooks a page above the workbook |
| expanded | from 840px | the desktop layout: the rail, the stripe, the workbench next to the workbook |

There is no layout between them: a window that has no room for the workbench next to the workbook gets the phone layout
right away, a tablet too. `EXPANDED_WIDTH` of `@akohn/dashql-react/dom/media_query` holds the number,
`COMPACT_WIDTH_QUERY` the query for `useMediaQuery`. The stylesheets write the same number, `max-width: 839px` for
compact. A view decides its own layout by the width of its container where it can (a container
query, `NARROW_CONTAINER_WIDTH` of 600px for a container as narrow as a phone), so a pane as narrow as a phone, e.g. the
side panel of Slack, gets the narrow layout as well.

Touch is a separate question from width. `(pointer: coarse)` makes the targets larger and `(hover: none)` shows the
controls that a mouse would reveal on hover. Neither changes what the view shows.

## The shell

There is no gate for narrow windows. The schema of the app manifest keeps the setting `narrowScreenLayout`, which the
app doesn't read, so that older manifests stay valid.

- **The top of a compact window** is dark chrome in place of the stripe and the rail (`data-workbook-chrome` of
  `workbook/views/workbook_views_page.tsx`, the stripe and the rail don't show next to it, `navbar.module.css`): the
  pages of the rail (Workspace, Shell, Agent, Connections) at its start, the overlays of the stripe (the
  client, the version, the color scheme) at its end. They render there on a compact window only, the rail and the stripe
  have them on wider windows. Below it the bar of the workbook is the top of the card with the rounded corners of the
  card below the stripe of a wide window, one row of 44px like there: the breadcrumbs, Execute All with the count of its
  run while it runs, the errors of the scripts and the actions. The views switch in the tab bar at the bottom, the bookmark of the default view and
  the arrows stay on wider windows. Without their labels the buttons are as narrow as their icons.
- **The bottom of a compact window** is the tab bar of the views (`WorkbookTabBar`), the light bottom of the card:
  Feed and Board, Wobble in the middle, Flow and Console, the active view in the color of the text. The face of Wobble
  tells the run of the workbook by a dot (running, succeeded, failed), a tap opens the composer over the view and
  closes it again; the composer shrunk into its bar doesn't show. Wider windows switch the views in the bar at the top
  and show the bar of Wobble at the bottom of the views.
- **The shell and the agent** keep the dark chrome above them on a compact window (`area` of
  `workbook_views_page.tsx`), with the pages of the rail to leave them, and have the breadcrumbs of the workbook in their
  own bar in place of their title (`WorkbookAreaHeader`); the bar of the workbook and the tab bar don't show. A page without that bar keeps the stripe with
  the pages of the rail in its middle.
- **The connections** (`connections/page/connections_page.tsx`) are a list next to a connection on a wide window, and
  one level at a time on a compact one: the list, a connection with its catalog, a relation with its columns.
  `Breadcrumbs` (`app/breadcrumbs.tsx`) name the levels above in the muted color of the text and lead back to them. The
  levels are the same components on every width, the stylesheet hides the ones that don't show; they stay laid out, so
  the lists keep their scroll positions.
- **The workbooks** are a page above the workbook on a compact window (`/workbooks`, `WorkbookViewMode.Workbooks`), the
  same component as the sidebar of a wide window (`WorkbookWorkbenchSidebar`). It is mounted once and stays laid out
  behind a workbook, as the workbook does behind it, both keep their scroll positions. The breadcrumbs
  "Workbooks / name" of the bar lead up to it (`WorkbookBreadcrumbs`), a long name turns "Workbooks" into an arrow. The
  empty workbook stays at the root. A wide window at `/workbooks` goes on to the workbook of the route, it has the list
  next to it.

## The console

`ConsoleLayout` (`workbook/console/console_layout.tsx`) shows one pane at a time on a compact window: the editor with
the header of its script, the results, or the sidebar with the inputs and the attachments. A segmented control at the
bottom of the console, in reach of the thumb, picks the pane (SQL, Results, Inputs). The panes stay mounted while
hidden, the editor keeps its state, also when the window crosses the compact width: the console is one tree on every
width, the split of the editor over the results shows one of them alone (`single` of `VerticalSplit`) and the classes
of the compact window hide the other panes. A new run of the active script, a new id of its latest query (`runKey`), shows the
results; a switch of the tab keeps the pane. An expanded window keeps the split of the editor over the results with the
sidebar next to them.

A touch screen (`pointer: coarse`) shows the keys of SQL below the editor (`SqlKeyBar` of
`workbook/editor/sql_key_bar.tsx`): Run, Tab (what the keymap of the editor does with it, else the completion), the
symbols that the letter keyboard hides on another page, and the arrows that move the cursor. Run of the console runs its
script with what it needs, like Execute of the bar. A key keeps the focus in
the editor, so the keyboard stays open. The viewport of the app resizes its content for the keyboard, the keys sit
right above it: the app adds `interactive-widget=resizes-content` to the viewport meta in Chromium and Firefox at its
start (`app/viewport_keyboard.ts`), WebKit logs an error for the key and doesn't know it. The keyboard of iOS covers
the window instead, and iOS would scroll the whole page up to the focused editor. In WebKit the app keeps the page at
the top and measures the keyboard by the visual viewport (`--keyboard_inset` of the root element): the body, the
overlays and the sheets end above it, as the resized content of the other engines does. The greeting of an empty
workbook (Wobble and its question above the hero composer) hides when the keyboard leaves its row too short for it,
with room to spare, so it never runs into the chrome (a container query of `workbook/feed/workbook_prompt.module.css`).
The viewport meta of
`index.html` has `viewport-fit=cover`, the page draws under the notch and the home indicator and pads by
`env(safe-area-inset-*)` itself, and `maximum-scale=1.0`, so iOS doesn't zoom into a focused editor, on the web as in
the apps. The styles read the safe areas as `--safe_area_top`, `--safe_area_right`, `--safe_area_bottom` and
`--safe_area_left` of `tokens.css`, never by `env()`: the Device Phone of the settings (`app/window_layout.tsx`), off a phone,
sets them to the safe areas of an iPhone in portrait and draws its status bar and its home indicator over every page,
the setup pages as well (`DeviceStandIns`), so the browser shows what keeps clear of them. The width comes from the window, e.g. the device mode of the developer
tools. The Device macOS shows the traffic lights of the desktop app on macOS in the same way. The Device Auto follows
the device that the app runs on (`userAgentData.mobile` of Chromium, else the user agent, `isPhone` of
`dashql-react/src/dom/app_host.ts`), and the Client of the stripe and the Local workbooks show a phone for a phone, a
monitor else.

## The feed

The cards of the feed hide the optional controls of their header when they get narrow, by a container query on the
card like the console and the dataflow: below 760px the statistics and Delete (also in the menu of the script), below
400px the chart builder and the snippets. A compact window narrows the gutter of the page to 16px
(`--page_gutter` of the workbook page) and starts the composer shrunk into the bar of Wobble in the feed as well, a tap
expands it; open, it would cover the cards.

A compact window shows the SQL of a card as a preview: a script of more than four lines folded to its first lines,
faded towards a button that says how many lines there are (`data-sql-fold` of the editor of `script_card.tsx`), the
result of the script right below. A tap on the SQL or on the button edits the script over the page in the editor
dialog of the dataflow (`ScriptEditorDialog`, the `editSql` command of the feed), which fills the window below the dark
chrome with the keys of SQL above the keyboard; the keyboard never opens in the card. Wider windows edit in the card.

## The dashboard

A compact window reflows the board (`dashboard.module.css`) in its reading order, row then column: two columns, a KPI
card (at most three columns of the grid wide, `data-compact-span` of the card) takes one of them and sits next to the
next KPI card, the other cards take both. The cards keep their heights. An expanded window keeps the 12-column grid of
the desktop, with dragging and resizing. Without hover the header of a KPI card takes a row of its own above the value,
an overlay would hide the value. A card narrower than 360px hides the segments of its renderers, its menu has them as
well (Show as). Edit of a card opens the script in the editor dialog of the feed and the dataflow
(`ScriptEditorDialog`), which fills a compact window.

A compact window can't drag the cards of the reflowed board, Arrange above the cards shows the map of the board
instead (`DashboardArrange` of `dashboard_arrange.tsx`): the 12-column grid of every section scaled to the width of the
window, every card a block at its placement. A tap picks a card, the panel at the bottom changes its width and height
by one and moves it by one row or column, within the 12 columns. A change goes through the same placement of the
cards as a drag and a resize (`moveDashboardItem`, `resizeDashboardItem`) and writes the `@board` tags.

## Sheets

`Sheet` (`@akohn/dashql-react/components/sheet`) shows what belongs to one picked thing over the page: from the bottom
on a compact window, at most 85% of its height, at the right edge on a wider one. Escape, the backdrop and the close
button close it, its header has a title and optional controls.

## The result viewer

A click or tap on the number of a row opens the detail of the row in a sheet (`DataTableRowDetail` of the data table):
the fields in the order of the columns with their types, the arrows step through the rows. A row that the window of
the table doesn't hold is read on its own, like the detail of a cell. It is what a phone can't show side by side in the
grid, and the same on every width.

On a touch screen (`pointer: coarse`) the rows of the grid are 36px high instead of 26px (`useDataTableRowHeight`,
`TOUCH_ROW_HEIGHT`), tall enough to hit a row with a finger; the heights of fitted tables and of the previews of cards
count with it.

## The dataflow

The canvas changes its level of detail, not its UI. Below a scale of 0.6 every box draws as a tile: its name, a status
dot (running, succeeded, failed, stale) and a line about its result (`4,000 rows`, `bar · 4 rows`, `KPI 23.42K`). The
text stays 12px on the screen, and a tile renders no rows or renderers. A canvas narrower than 600px (its own width,
not the window's) shows the dense layout of `dashql-dataflow`: tiles of one size from top to bottom, rows of at most as
many tiles as fit the width, fitted at a scale of at least 0.75. The dense layout ignores the `@flow` positions and
never writes them. A tap or click on a box focuses its lineage on every width: what it reads and what reads it, through
other boxes too, in the accent color, with the rest faded. A tap on a tile, of a compact canvas or of a zoomed out one,
also opens a sheet with the status, the boxes it reads and that read it (a tap moves there), and Edit, Run and Result. The editor dialog of a
script fills a compact window, as does any expanded overlay. The settings of a connection, anchored to its button on a wider window,
fill a compact window the same way (`ConnectionSettingsOverlay`): their form stacks its fields in one column, an
argument of Hyper with its value below its name. `dataflow.md` describes the layout and the canvas.

## Full screen

The full result table of a feed entry or a dashboard card opens in a card over the page, enlarged to the window below
the top bar (`ResultTableOverlay`). On a compact window it fills the window below the dark chrome
(`--nav_bar_top_height` is the height of the chrome there) with the rounded top corners of the card of the page. The
chart of a feed entry opens the same way, an expand button in the header of its visualization (`ChartFocusOverlay`):
the same spec in the size of the card, a KPI and Markdown alike.

On a compact window the overlays and the sheets stop above the tab bar of the views (`--nav_bar_bottom_height`, set
while the tab bar shows, 0 otherwise): their backdrop leaves it free, a tap on a view switches to it. An overlay of
the feed closes then, the hidden feed stays mounted and would keep it over the other view.

## Charts

Charts stay the authored Vega-Lite spec, `VegaLiteView` fits them to their card. Only the config of DashQL may follow
the width of a card, never the spec.
