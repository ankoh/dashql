# App icons

The icons are checked in as the files that the packages take, no build renders them:

| File | Icon |
| --- | --- |
| `app_icons_mac.icns` | DashQL on macOS, the Electron and the Tauri packages (`:icon_icns_source`) |
| `app_icons_mac_dev.icns` | DashQL Dev on macOS, the DEV-badged icon (`:icon_icns_dev`) |
| `app_icons_mac.iconset/icon_512x512.png` | The window icon of the Tauri host (`:icon_png_source`) |
| `app_icons_ios.xcassets` | DashQL on iOS, an asset catalog with one 1024px PNG (`:icon_ios_catalog`, `:icon_ios_main`) |
| `app_icons_ios_dev.xcassets` | DashQL Dev on iOS (`:icon_ios_catalog_dev`, `:icon_ios_dev`) |

The `.icns` files are made from the iconsets beside them (`app_icons_mac.iconset`, `app_icons_mac_dev.iconset`), the
`.afdesign` files are the artwork. To change a macOS icon, export its iconset, bring each PNG to the size of its name
(some exports round a pixel outward, `sips --resampleHeightWidth`) and convert it on a Mac:

```sh
iconutil --convert icns app_icons_mac_dev.iconset --output app_icons_mac_dev.icns
```

The iOS PNGs are `app_icons_ios_1024.svg` and `app_icons_ios_dev_1024.svg`, rendered at 1024x1024: opaque RGB without
an alpha channel, full bleed, iOS applies its own mask and shadow. They keep the white glyph of the macOS artwork,
centered at (512, 512) and about 716px wide and 540px high. The DEV badge keeps its size, rounded path and alignment
from the macOS artwork and moves left, its right edge on the l, overlapping the q; it ends at about (870, 854), inside
the corner mask of the system. Its Roboto Mono Bold lettering is outlined, it needs no installed font. To change an iOS
icon, render the SVG to `AppIcon.appiconset/icon-1024.png` of its catalog with any renderer that keeps it opaque.

The packages of the Tauri host pick the DEV icon by the channel of the version, as they pick the name DashQL Dev: the
macOS package (`packages/dashql-tauri/scripts/package_macos.sh`) and the device package for TestFlight (`:ios_package`,
`scripts/package_ios.sh`, `docs/misc/ios_signing.md`). The simulator app is DashQL and compiles the regular catalog:
`actool` makes the sizes and plist entries for iPhone and iPad in `:app_icon_ios_sim`, and the simulator launcher copies
these resources into the app and merges the icon entries into its Info.plist before signing. Its test, on the Mac:

```sh
bazel test //misc/logo-dashql-glyphs:app_icon_ios_sim_test
```
