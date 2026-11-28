
1. App ID: check it, and decide on capabilities

developer.apple.com/account → Certificates, IDs & Profiles → Identifiers

- If app.dashql is listed: App IDs aren't tied to a platform, so the same one covers iOS. Nothing to create.
- If it's missing: click + → App IDs → App → Description DashQL, Bundle ID Explicit app.dashql → Register.
- Capabilities: I'd leave Increased Memory Limit off for now. The simulator results in docs/reports/tauri_results.md (E6) show the limit that matters is the memory of the WebContent process: about three 4 GiB engines fit in one process. That entitlement only raises the limit of the app's own process, so it wouldn't help. You can enable it later; you'd only have to regenerate the profile from step 3.

2. Apple Distribution certificate

First check Certificates for an existing Apple Distribution certificate, for example one Xcode made at some point. It covers both iOS and the Mac App Store, so if you have the private key, export that one and skip to the p12 step. Otherwise, make a new one in a scratch directory:

mkdir -p ~/dashql-ios-signing && cd ~/dashql-ios-signing
openssl genrsa -out dist.key 2048
openssl req -new -key dist.key -out dist.csr -subj "/emailAddress=you@example.com/CN=DashQL Distribution/C=DE"

In the portal: Certificates → + → Apple Distribution → upload dist.csr → download distribution.cer. Then build the p12:

openssl x509 -inform DER -in distribution.cer -out dist.pem

  Searched for 1 pattern, listed 1 directory

Everything below happens in your browser, and nothing in it depends on iOS code existing. I checked the repo first. The bundle id is app.dashql (packages/dashql-tauri/tauri.conf.json:4), and the macOS secrets are named MACOS_*_BASE64 / MACOS_*_SECRET, so the new secrets below use the same pattern.

The order matters. The profile (step 3) is built from the App ID's capabilities and the certificate, so do steps 1 and 2

---

1. App ID: check it, and decide on capabilities

developer.apple.com/account → Certificates, IDs & Profiles → Identifiers

- If app.dashql is listed: App IDs aren't tied to a platform, so the same one covers iOS. Nothing to create.
- If it's missing: click + → App IDs → App → Description DashQL, Bundle ID Explicit app.dashql → Register.
- Capabilities: I'd leave Increased Memory Limit off for now. The simulator results in docs/reports/tauri_results.md (E6) show the limit that matters is the memory of the WebContent process: about three 4 GiB engines fit in one process. That entitlement only raises the limit of the app's own process, so it wouldn't help. You can enable it later; you'd only have to regenerate the profile from step 3.

2. Apple Distribution certificate

First check Certificates for an existing Apple Distribution certificate, for example one Xcode made at some point. It covers both iOS and the Mac App Store, so if you have the private key, export that one and skip to the p12 step. Otherwise, make a new one in a scratch directory:

mkdir -p ~/dashql-ios-signing && cd ~/dashql-ios-signing
openssl genrsa -out dist.key 2048
openssl req -new -key dist.key -out dist.csr -subj "/emailAddress=you@example.com/CN=DashQL Distribution/C=DE"

In the portal: Certificates → + → Apple Distribution → upload dist.csr → download distribution.cer. Then build the p12:

openssl x509 -inform DER -in distribution.cer -out dist.pem
openssl pkcs12 -export -inkey dist.key -in dist.pem -out dist.p12   # asks for the export password

If openssl version shows OpenSSL 3 (Homebrew) instead of the LibreSSL that ships with macOS, add -legacy to that last command. Without it, security import on the CI runner rejects the file.

3. App Store provisioning profile

Profiles → + → under Distribution, pick App Store Connect. Don't pick Mac App Store Connect. Then:

1. Select the App ID app.dashql.
2. Select the certificate from step 2.
3. Name it DashQL iOS App Store.
4. Generate and download the .mobileprovision.

To check it:

security cms -D -i DashQL_iOS_App_Store.mobileprovision | plutil -p - | grep -E '"Name"|application-identifier|ExpirationDate'

The certificate and the profile both expire after a year. When you renew the certificate or change a capability, regenerate the profile.

4. App record in App Store Connect

appstoreconnect.apple.com → Apps:

- If app.dashql already has a record (for example for macOS): open it and use Add Platform → iOS.
- Otherwise: + → New App and fill in:
  - Platform: iOS
  - Name: must be unique across the whole store. That's a reason to do this early and reserve "DashQL".
  - Primary language
  - Bundle ID: app.dashql. It only appears in the dropdown once step 1 is done.
  - SKU: anything, e.g. dashql
  - User access: Full

5. Check the API key's role

Users and Access → Integrations → App Store Connect API → Team Keys. Find the row whose Key ID matches your MACOS_STORE_KEY_ID and look at its role:

- App Manager or Admin: CI can reuse the key for TestFlight uploads.
- Developer: uploads may work, but CI can't manage TestFlight groups. You can't download a key's .p8 again, so the fix is a new key with App Manager. Then update all three MACOS_STORE_* secrets, because notarization uses the same key.

6. Agreements

App Store Connect → Business (formerly Agreements, Tax, and Banking). The Free Apps agreement should be Active. Also check developer.apple.com/account for a banner asking you to accept a new Program License Agreement. Only the Account Holder can accept it, and until then uploads fail with an unclear error.

7. TestFlight

Open the app → TestFlight tab:

- Internal Testing → + → a group such as Team, with automatic distribution turned on. Every build that finishes processing then reaches the testers with no review. Testers must be App Store Connect users, up to 100.
- Test Information: beta description, feedback email, privacy policy URL. Beta App Review contact details are only needed for external testers.
- App Privacy (in the App Store tab): fill in the privacy policy URL and the data-collection questionnaire now. External both block on it.
- Export compliance: nothing to set in the portal. I'll add ITSAppUsesNonExemptEncryption = false to the iOS Info.plist. Without it, every build sits at "Missing Compliance" until someone answers the question.

8. Store the secrets and clean up

base64 -i dist.p12 | gh secret set IOS_DISTRIBUTION_BASE64
gh secret set IOS_DISTRIBUTION_SECRET          # prompts; paste the p12 password
base64 -i DashQL_iOS_App_Store.mobileprovision | gh secret set IOS_APP_STORE_PROFILE_BASE64

Then put dist.key and dist.p12 in your password manager and delete ~/dashql-ios-signing. The portal never sees the private key, so a lost key means a new certificate.

---

What you don't need: registered devices or a development profile. You'd only need those to install builds on a phone without TestFlight.

What I'll do in the repo once this is done:
- Add the iOS triples to extra_target_triples (MODULE.bazel:165).
- Add ITSAppUsesNonExemptEncryption and a PrivacyInfo.xcprivacy.
- Set the build number from the commit count.
- Add a macos-26 job that imports the p12 into a temporary keychain the way the macOS job does, installs the profile, and uploads with xcrun altool --upload-app -t ios.

The app icon (1024×1024, no alpha) is still open on both platforms.
