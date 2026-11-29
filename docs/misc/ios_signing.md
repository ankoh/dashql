## iOS Signing

The portal steps that let CI upload the iOS app of the Tauri host to TestFlight. The bundle id is `app.dashql`
(`packages/dashql-tauri/tauri.conf.json`), the secrets follow the names of the macOS ones (`docs/misc/build_signing.md`).
The provisioning profile (step 3) is built from the App ID and the certificate, so steps 1 and 2 come first. No
registered devices and no development profile are needed: those only install builds on a phone without TestFlight.

1. **App ID.** developer.apple.com/account → Certificates, IDs & Profiles → Identifiers. An App ID isn't tied to a
   platform: if `app.dashql` is listed, it covers iOS. Otherwise + → App IDs → App, description DashQL, explicit bundle
   ID `app.dashql`. Increased Memory Limit stays off: it raises the limit of the app's process, while the limit that
   matters is the one of the WebContent process (E6 of `docs/reports/tauri_results.md`). Enabling it later means
   generating the profile of step 3 again.
2. **Apple Distribution certificate.** An existing one with its private key (e.g. one that Xcode made) covers iOS and
   the Mac App Store: export it as a p12. Otherwise, in a scratch directory:

   ```
   mkdir -p ~/dashql-ios-signing && cd ~/dashql-ios-signing
   openssl genrsa -out dist.key 2048
   openssl req -new -key dist.key -out dist.csr -subj "/emailAddress=you@example.com/CN=DashQL Distribution/C=DE"
   ```

   Certificates → + → Apple Distribution → upload `dist.csr` → download `distribution.cer`, then:

   ```
   openssl x509 -inform DER -in distribution.cer -out dist.pem
   openssl pkcs12 -export -inkey dist.key -in dist.pem -out dist.p12   # asks for the export password
   ```

   With OpenSSL 3 (Homebrew) instead of the LibreSSL of macOS, the last command needs `-legacy`, or `security import`
   on the CI runner rejects the file.
3. **App Store provisioning profile.** Profiles → + → Distribution → App Store Connect (not Mac App Store Connect),
   the App ID `app.dashql`, the certificate of step 2, the name DashQL iOS App Store. Check the download with:

   ```
   security cms -D -i DashQL_iOS_App_Store.mobileprovision | plutil -p - | grep -E '"Name"|application-identifier|ExpirationDate'
   ```

   The certificate and the profile expire after a year. A renewed certificate or a changed capability needs a new
   profile.
4. **App record.** appstoreconnect.apple.com → Apps. An existing record of `app.dashql` gets Add Platform → iOS.
   Otherwise + → New App: platform iOS, a name that is unique across the store, the primary language, the bundle ID
   `app.dashql` (listed once step 1 is done), any SKU (e.g. `dashql`), full user access.
5. **Role of the API key.** Users and Access → Integrations → App Store Connect API → Team Keys, the row of
   `MACOS_STORE_KEY_ID`. App Manager or Admin can manage TestFlight. A Developer key can't manage the TestFlight groups,
   and a `.p8` can't be downloaded again: the fix is a new key with App Manager and new values for all three
   `MACOS_STORE_*` secrets, which notarization uses too.
6. **Agreements.** App Store Connect → Business: the Free Apps agreement is Active. A banner on
   developer.apple.com/account may ask for a new Program License Agreement, which only the Account Holder can accept;
   until then uploads fail with an unclear error.
7. **TestFlight.** The TestFlight tab of the app:
   - Internal Testing → + → a group such as Team with automatic distribution: every processed build reaches its testers
     without review. Testers are App Store Connect users, up to 100.
   - Test Information: beta description, feedback email, privacy policy URL. Contact details for Beta App Review are
     only needed for external testers.
   - App Privacy (App Store tab): the privacy policy URL and the questionnaire on data collection, which external
     testing waits for.
8. **Secrets.** Then keep `dist.key` and `dist.p12` in the password manager and delete `~/dashql-ios-signing`: the
   portal never sees the private key, a lost key means a new certificate.

   ```
   base64 -i dist.p12 | gh secret set IOS_DISTRIBUTION_BASE64
   gh secret set IOS_DISTRIBUTION_SECRET          # the password of the p12
   base64 -i DashQL_iOS_App_Store.mobileprovision | gh secret set IOS_APP_STORE_PROFILE_BASE64
   ```

### Open in the repo

- `ITSAppUsesNonExemptEncryption = false` in the Info.plist of the iOS app, without it every build waits at "Missing
  Compliance", and a `PrivacyInfo.xcprivacy`.
- The build number from the commit count.
- A macos-26 job that imports the p12 into a temporary keychain as the macOS job does, installs the profile and uploads
  with `xcrun altool --upload-app -t ios`.
- The app icon (1024×1024, no alpha), on both platforms.
