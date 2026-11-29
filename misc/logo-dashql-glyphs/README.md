# App icons

`app_icons_mac_512.svg` and `app_icons_mac_dev_512.svg` are the macOS artwork: an inset, rounded background and a
shadow. The iOS variants, `app_icons_ios_1024.svg` and `app_icons_ios_dev_1024.svg`, retain their white glyph paths and
colors but use an opaque, full-bleed 1024px square. iOS applies its own mask and shadow.

Both iOS variants keep the glyph centered at (512, 512), scaled to about 716px wide and 540px high. The DEV badge
preserves the source's relative size, vertical alignment, rounded path and text alignment. Only the badge shifts
left, aligning its right edge with the l and overlapping the q. It ends at about (870, 854), inside the system's
corner mask. Its Roboto Mono Bold lettering is outlined, not dependent on an installed font.

Build both iOS asset catalogs:

```sh
bazel build //misc/logo-dashql-glyphs:icon_ios_catalog //misc/logo-dashql-glyphs:icon_ios_catalog_dev
```

The outputs are `bazel-bin/misc/logo-dashql-glyphs/{ios,ios_dev}.xcassets`, each with
`AppIcon.appiconset/icon-1024.png` and a `Contents.json` for a universal iOS icon. The pinned Chromium of the browser
tests rasterizes the SVGs into RGB PNGs with no alpha channel; Xcode's `actool` produces the sizes and plist entries
for iPhone and iPad in `:app_icon_ios_sim`. The simulator launcher copies these resources into the app and merges the
icon entries into its Info.plist before signing.

The simulator app is DashQL and compiles the regular catalog. The packages of the Tauri host pick the DEV artwork
by the channel of the version, as they pick the name DashQL Dev: `:icon_icns_dev` on macOS, the DEV catalog on iOS.
The Electron packages use the regular `app_icons_mac.icns`. The tests:

```sh
bazel test //misc/logo-dashql-glyphs:app_icon_ios_test //misc/logo-dashql-glyphs:app_icon_ios_sim_test
```

Device packaging uses `:icon_ios_main` and `:icon_ios_dev` in `:ios_package`. These targets copy the regular and DEV
catalog PNGs to `bazel-bin/misc/logo-dashql-glyphs/testflight_icon_{main,dev}.png`, so TestFlight and the simulator
share the same SVG artwork. The device packager selects the edition by the channel of the version; its signing and
TestFlight delivery are documented in `docs/misc/ios_signing.md`.

The tests check the supplied glyph geometry, full-bleed colors, RGB PNG format, badge placement, byte-for-byte
matching TestFlight PNGs, compiled simulator resources and plist merge.
