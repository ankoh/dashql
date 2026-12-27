# App Theme

Every color of the app comes from one small theme of semantic tokens. Each token is defined once, with its light and
its dark value, and the color scheme of the document picks one. The app switches between a light and a dark color
scheme without reloading, and no component knows which one is shown.

## Layers

```text
packages/dashql-react/styles/colors.css     palette: neutral_0..9 and neutral_dark_0..3, blue/green/yellow/orange/red/purple/pink/coral _0.._9
        │ only the theme and the flavors pick from it
        ▼
packages/dashql-react/styles/tokens.css     theme: --color_*, --chrome_*, --shadow_*, --stage_*, --chart_color_*, --code_*,
        │                                       --agent_*, each light-dark(<light>, <dark>)
        │ flavors override theme tokens, never the palette
        ▼
packages/dashql-react/styles/flavors/<id>.css
                                         :root[data-flavor="<id>"] { --color_...: light-dark(...) }
        │
        ▼
*.module.css, editor themes, charts      use theme tokens only
```

Every color value of the app lives in `packages/dashql-react/styles`: the palette, the theme and the flavors. The app only
uses tokens. A flavor's identity (name, logos, features) stays in the app (`src/config/flavors.ts`), which sets
`data-flavor` on the root and imports the stylesheets of the flavors.

A flavor overrides theme tokens on `:root[data-flavor="<id>"]`, which wins over `:root` whatever the order of the
stylesheets. It writes its values with `light-dark()` too, so one file covers both schemes. Tokens derive from other
tokens and the greys of the palette from `--neutral_hue`, so a few overrides reach far: a flavor that sets the hue tints
every grey, and one that sets `--color_bg` moves the stage with it.

The palette and the theme are shared with the website (dashql.org). It loads no flavor and sets no color scheme on its
root, so the tokens resolve to the default light theme there.

## Tokens

The theme is closed: a stylesheet takes the closest token, and a color that no token fits is added to `tokens.css`
deliberately, with a role that other stylesheets can share. The groups:

| Group | Tokens | Role |
|---|---|---|
| Surfaces | `--color_bg`, `--color_bg_card`, `--color_bg_subtle`, `--color_bg_hover`, `--color_bg_selected`, `--color_bg_inverse` | The page, cards (also editors, tables, dialogs), headers and sunken areas, hover and selection overlays, tooltips and dark badges |
| Page | `--page_background`, `--color_bg_pane`, `--color_bg_pane_subtle` | The one background of a page, and the panes on it, like the sidebar and the bars above the stage |
| Text | `--color_fg`, `--color_fg_muted`, `--color_fg_subtle`, `--color_fg_on_emphasis`, `--color_fg_inverse` | Default, secondary, placeholder and disabled, text on emphasis backgrounds, text on the inverse surface |
| Borders | `--color_border`, `--color_border_muted`, `--color_border_strong` | Cards and controls, dividers inside them, the edges and nodes of graphs |
| Accent | `--color_accent_fg`, `--color_accent_emphasis`, `--color_accent_muted`, `--color_focus` | Links and highlights, solid accent backgrounds, highlighted rows, the focus rings of text fields |
| Status | `--color_{success,danger,attention,neutral,done}_{fg,emphasis,muted}` | Status text and icons, solid status backgrounds with white text, muted status backgrounds |
| Primary button | `--color_primary_emphasis`, `_hover`, `_active`, `_disabled` | The primary action |
| Elevation | `--shadow_small`, `--shadow_medium`, `--shadow_large`, `--shadow_extra_large` | Box shadows with their offsets |
| Chrome | `--chrome_bg`, `--chrome_bg_80`, `--chrome_bg_100`, `--chrome_bg_active`, `--background` | The always dark top bar, rail and backdrop |
| Stage | `--stage_background` and its parts | The backdrop of pages with a lot of empty space |
| Shell | `--shell_bg`, `--shell_header_bg`, `--shell_divider`, `--shell_edge`, `--shell_hover`, `--shell_focus`, `--shell_fg`, `--shell_fg_muted`, `--shell_fg_subtle`, `--shell_cursor` | The shell on the dark backdrop, the same in both schemes |
| Charts | `--chart_color_1..8`, `--chart_accent`, `--chart_muted` | Categorical series, the value that matters (the first categorical color by default) and what recedes, see Chart colors |
| Code | `--code_*` | The editors and code views, the Xcode palettes of `packages/dashql-react/src/theme/xcode_palettes.json` |
| Agent | `--agent_gradient_1..3`, `--agent_accent`, `--agent_accent_text`, `--agent_fg` | The agent, Wobble and its question |

Focus rings are off unless a component asks for one: `styles/globals.css` (and `embed/embed.css`) drops the outline
of every focused element with a selector without specificity, a rule of a component wins over it. Only the text fields
ask for a ring, the `--color_focus` border of `TextInput` and of the input cards, since it tells where the keys go. Other
controls show the keyboard focus like their hover, if at all, e.g. the rows of the trees.

Translucent derivations of a token are fine where no token fits, e.g. `color-mix(in srgb, var(--color_success_fg) 18%,
transparent)` for the inserted statements of a diff.

## Chart colors

A color of a chart has one job, after the method of Claude's data visualizations: the theme decides the colors of
every job, a chart only decides which job a color does. No chart picks a color.

| Job | Colors | A spec gets it with |
|---|---|---|
| Tell series apart | `--chart_color_1` to `_8`, in their order | a nominal color field |
| Ordered steps, e.g. tiers or funnel stages | a sequential scheme without the end that fades into the card | an ordinal color field |
| An amount | a sequential ColorBrewer scheme of one hue, `blues` by default; more is darker on the light card and lighter on the dark one | a quantitative color field |
| The sides of a midpoint | a diverging ColorBrewer scheme, `redblue` by default, without its darkest ends on the dark card | a quantitative color field with `scale.domainMid` |
| The value that matters | `--chart_accent`, the first categorical color | a single series, a KPI card (its history in a tint, its current value in full), a highlighted series (`highlight=`) |
| What recedes | `--chart_muted`, a gray | the series that a chart doesn't highlight |

Red and green stay the colors of good and bad, the change of a KPI card by its `better`. Amounts and the sides of a
midpoint take schemes of Vega: a spec may name one of `CHART_SCHEMES` of `chart_config.ts` for the job of its field,
`blues`, `teals` or `purples` for an amount or ordered steps, `redblue` or `purpleorange`
for the sides of a midpoint. No scheme for series, the categorical colors keep the color of a series the same on every
card. `withChartLook` of `chart_config.ts` holds charts to it when it renders them, the script keeps its spec: a scheme
of the list reads the part of it for the color scheme of the card (`SCHEME_EXTENTS`), any other scheme or a `range` of
colors gets the named range of the job (`ramp`, `diverging`, `ordinal`, or the categorical colors), and a fixed color
that names a role, `"accent"` or `"muted"`, gets its color. A fixed color of its own stays, `dashql vis render` reports it and
every other scheme and range of colors as a problem, with the schemes of the job.

The eight categorical colors of charts have a hue each: blue, orange, purple, green, pink, yellow, teal and brown. The
teal of `--chart_color_7` and the light blue of `--chart_color_1` are literals of the theme, no ramp of the palette has
them. Stacks, bars and lines only put a series next to the one after it, so the order keeps adjacent colors apart,
measured as the distance in OKLab ×100 (ΔE): at least 8 under the simulations of protanopia, deuteranopia and tritanopia
of Machado, Oliveira and Fernandes (2009) at severity 1.0, at least 15 for normal vision, and every color at least 15
from the card it is drawn on. The light colors are measured on the light card, the dark ones on the dark card.
`src/vegalite/chart_palette.test.ts` of `@akohn/dashql-react` checks the theme and every flavor in both schemes (a new
flavor adds itself to the test), and that `LIGHT_CHART_COLORS` of `chart_config.ts` in `@akohn/dashql`, the colors of
charts outside of the app styles and of chart images, are the light colors of the theme. A flavor that overrides a color
keeps the order valid: the Database.com flavor leads with its Verdigris, so its 7th color is the blue instead of a
second teal.

The same test checks the other jobs in both color schemes of every flavor, on the parts of the schemes that the jobs
read: a sequential scheme steps in lightness by at least 0.03 in OKLab towards more and keeps one hue (a spread of at
most 25°), its ordered steps stand 15 from the card; a diverging scheme has a gray middle (a chroma of at most 0.03),
arms that get darker towards their ends, ends that stand 15 from the card and 15 apart under every simulation; the
muted color is gray and stands 15 from the card and from the accent.

The Vega-Lite config of the charts (`createChartConfig` of `chart_config.ts`) draws thin, quiet marks: bars with a
rounded data end of 4px and a square baseline, air between the bars of a band, 2px lines, areas as a wash of 10% under
their line, points with a ring of the surface, and hairline grids without axis lines.

## Rules for stylesheets

- No color literals: no hex, `rgb()`, `hsl()` and no named colors. `transparent` and `currentColor` are fine.
- No colors of the palette (`--base_color_*`), no greys of their own (`hsl(var(--neutral_hue), …)`), and no
  `light-dark()`: the theme decides what a role looks like in each scheme.
- No color custom properties of their own. A custom property that switches per variant may alias theme tokens.
- The test `src/styles/theme.test.ts` checks every stylesheet of the app, `src/theme/xcode_palette.test.ts` of
  `@akohn/dashql-react` that the `--code_*` tokens match the Xcode palettes that the website uses.

## Color scheme

`light-dark()` resolves against the `color-scheme` of the element that uses a token, and custom properties carry it
unresolved to that element. `src/styles/globals.css` sets the scheme of the root:

```css
:root { color-scheme: light dark; }
:root[data-color-scheme="light"] { color-scheme: light; }
:root[data-color-scheme="dark"] { color-scheme: dark; }
```

Without `data-color-scheme`, the app follows the OS. The setting `colorScheme` of the app settings pins it
(`src/config/color_scheme.tsx` over `@akohn/dashql-react/theme/color_scheme`, applied by `AppSettingsSync`). The toggle in the top bar switches to the other scheme
and pins it, the app settings offer to follow the OS again. The settings load asynchronously, until then the app
follows the OS.

The dev server and the build keep `light-dark()` native: the CSS target of `vite.config.tpl.ts` names browsers that
support it. An older target would make the CSS minifier rewrite it into a fallback that needs a `color-scheme`
declaration on every element that uses a token.

## Dark chrome

The top bar, the nav rail and the backdrop of the setup pages are dark in both schemes. They set
`color-scheme: dark` on themselves and use the same tokens as everything else, which resolve to their dark values
inside. Their own backgrounds are the `--chrome_*` tokens. The same holds for other surfaces that are dark on
purpose, like the shell.

## Dark page

The light page is cut out of the chrome: its panes are white and grey and cover the page. The dark page is not a cut,
so it follows the gradient of the chrome instead, like the card of the shell. The workbook page paints
`--page_background` once, a translucent shade (`--shell_bg`) over the backdrop of the chrome behind it. Its panes, the
sidebar and the bars above the stage, shade it a little more like the header of the shell (`--color_bg_pane`), the
stage is only its dot grid. So the gradient runs through the whole page without breaks between its components.
Cards, tables, editors, dialogs and menus are opaque and sit slightly lighter than the page.

## Colors outside of CSS

- SVG presentation attributes do not resolve `var()`. Components set theme colors as style properties instead, e.g.
  `style={{ fill: 'var(--color_border)' }}`.
- The editors use one CodeMirror theme whose colors are `var(--code_*)` and theme tokens
  (`src/workbook/editor/themes/xcode.ts`). They switch with the scheme without being reconfigured.
- Vega draws on a canvas, which cannot resolve tokens. `resolveChartColors()` resolves them with a probe element, and
  the charts embed again when `useColorScheme()` or the brand of the flavor changes (`BrandContext` of
  `@akohn/dashql-react/brand/brand`, which the `FlavorProvider` of the app fills). Chart images resolve the light scheme on a white
  background in both schemes.
- Colors that encode data, like the badges of the query profile, stay data colors.
- The icons of connectors are their colored logos in the light scheme and their monochrome logos in the dark one,
  which take the color of the text (`useConnectorIcon` in `src/connections/connector_icon.ts`).
