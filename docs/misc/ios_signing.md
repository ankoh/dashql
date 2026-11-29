## iOS Signing

CI signs the iOS app of the Tauri host and uploads it to TestFlight: DashQL from `main` (channel latest), DashQL Dev
from `dev`. They are two apps, as on macOS (`packages/dashql-tauri/src/edition.rs`), so both run side by side on one
phone with their own storage, port and URL scheme:

| Edition    | Branch | Bundle id        | App record | Profile                  | Icon                                       |
| ---------- | ------ | ---------------- | ---------- | ------------------------ | ------------------------------------------ |
| DashQL     | main   | `app.dashql`     | DashQL     | DashQL iOS App Store     | `//misc/logo-dashql-glyphs:icon_ios_main` |
| DashQL Dev | dev    | `app.dashql.dev` | DashQL Dev | DashQL Dev iOS App Store | `//misc/logo-dashql-glyphs:icon_ios_dev`  |

Both are the 1024x1024 RGB PNGs without alpha of the asset catalogs that the simulator uses too,
`misc/logo-dashql-glyphs/app_icons_ios.xcassets` and `app_icons_ios_dev.xcassets`, checked in and rendered from the
full-bleed `app_icons_ios_1024.svg` and `app_icons_ios_dev_1024.svg`. DashQL Dev keeps the centered white glyph and
purple DEV badge on the dark background.

Both are set up (2026-11-29, team E9YN7S4RE7). Both apps have the internal TestFlight groups Default and Salesforce
with access to all builds: every processed build reaches their testers without a review. A tester has to be in a group
of the app to get its builds.

### How CI builds and uploads

- `ios` of `.github/workflows/build_trusted.yml` imports the p12 into a keychain of the run
  (`.github/actions/import-signing-identity`), picks the profile of the edition and runs
  `//packages/dashql-tauri:ios_package` (`scripts/package_ios.sh`): the bundle without an Xcode project, the icon
  compiled by actool, `ITSAppUsesNonExemptEncryption = false`, a `PrivacyInfo.xcprivacy`, signed for the App Store.
- The build number (`CFBundleVersion`) has to grow per app. `main` takes the commit count, `dev` the run number of
  `on_push_dev.yml`, since dev can move back to an older commit. A re-run appends `.<attempt>`, so it uploads a build of
  its own above the first (`9865.2` above `9865`).
- `testflight` of `.github/workflows/publish.yml` uploads the `.ipa` with `xcrun altool --upload-app` and the App
  Store Connect key of the `MACOS_STORE_*` secrets, only for the tip of the branch.

### Secrets

| Secret                             | Content                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `IOS_DISTRIBUTION_BASE64`          | the p12 of the Apple Distribution certificate and its key, base64       |
| `IOS_DISTRIBUTION_SECRET`          | the password of the p12                                                 |
| `IOS_APP_STORE_PROFILE_BASE64`     | the profile DashQL iOS App Store, base64                                |
| `IOS_APP_STORE_PROFILE_DEV_BASE64` | the profile DashQL Dev iOS App Store, base64                            |
| `MACOS_STORE_*`                    | the App Store Connect API key, shared with notarization (build_signing) |

The p12 has to be in the format of OpenSSL's `-legacy`: `security import` on the runner rejects the AES of OpenSSL 3's
default. The certificate and both profiles expire on 2027-11-28.

### Renewing, or setting up from scratch

The profile is made from the App ID and the certificate, so those come first. No registered devices and no development
profile are needed: those only install builds on a phone without TestFlight. Every step but the app record and the
agreements can go through the App Store Connect API with the `MACOS_STORE_*` key as well.

1. **App ID.** developer.apple.com/account → Certificates, IDs & Profiles → Identifiers: `app.dashql` (Universal, it
   also has Sign in with Apple for the Services ID `app.dashql.account`) and `app.dashql.dev` (iOS). Increased Memory
   Limit stays off: it raises the limit of the app's process, while the limit that matters is the one of the WebContent
   process (E6 of `docs/reports/tauri_results.md`).
2. **Apple Distribution certificate.** One covers both apps. In a scratch directory:

   ```
   mkdir -p ~/dashql-ios-signing && cd ~/dashql-ios-signing
   openssl genrsa -out dist.key 2048
   openssl req -new -key dist.key -out dist.csr -subj "/emailAddress=you@example.com/CN=DashQL Distribution/C=DE"
   ```

   Certificates → + → Apple Distribution → upload `dist.csr` → download `distribution.cer`, then:

   ```
   openssl x509 -inform DER -in distribution.cer -out dist.pem
   openssl pkcs12 -export -legacy -inkey dist.key -in dist.pem -out dist-legacy.p12   # asks for the export password
   ```

   The LibreSSL of macOS has no `-legacy` and writes that format anyway.
3. **App Store profiles.** Profiles → + → Distribution → App Store Connect (not Mac App Store Connect), one per App ID
   with the certificate of step 2, named as in the table. Check a download with:

   ```
   security cms -D -i DashQL_iOS_App_Store.mobileprovision | plutil -p - | grep -E '"Name"|application-identifier|ExpirationDate'
   ```

   A renewed certificate or a changed capability needs new profiles.
4. **App records.** appstoreconnect.apple.com → Apps → + → New App, platform iOS, the bundle ID of step 1 (listed once
   it exists), the SKU = the bundle id. The API can't create app records.
5. **Role of the API key.** Users and Access → Integrations → App Store Connect API → Team Keys, the row of
   `MACOS_STORE_KEY_ID`: App Manager or Admin, to upload and manage TestFlight. A `.p8` can't be downloaded again: a new
   key means new values for all three `MACOS_STORE_*` secrets.
6. **Agreements.** App Store Connect → Business: the Free Apps agreement is Active. A banner on
   developer.apple.com/account may ask for a new Program License Agreement, which only the Account Holder can accept;
   until then uploads fail with an unclear error.
7. **TestFlight.** The internal groups above, and the Test Information (beta description, feedback email). External
   testers would also need the App Privacy questionnaire and a Beta App Review.
8. **Secrets.** Keep `dist.key` and `dist-legacy.p12` in the password manager and delete `~/dashql-ios-signing`: the
   portal never sees the private key, a lost key means a new certificate.

   ```
   cd ~/dashql-ios-signing
   base64 -w0 dist-legacy.p12 | gh secret set IOS_DISTRIBUTION_BASE64 -R ankoh/dashql
   gh secret set IOS_DISTRIBUTION_SECRET -R ankoh/dashql    # prompts for the password, in a terminal of its own
   base64 -w0 DashQL_iOS_App_Store.mobileprovision | gh secret set IOS_APP_STORE_PROFILE_BASE64 -R ankoh/dashql
   base64 -w0 DashQL_Dev_iOS_App_Store.mobileprovision | gh secret set IOS_APP_STORE_PROFILE_DEV_BASE64 -R ankoh/dashql
   ```

   On macOS, `base64 -i <file>` in place of `base64 -w0 <file>`.
