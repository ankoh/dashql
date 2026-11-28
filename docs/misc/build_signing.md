
## MacOS Signing

We need only two things for MacOS signing:

A certificate of type "Developer ID Application" to sign our applications:
Can be created here: https://developer.apple.com/account/resources/certificates/list

Provided through: (VAult "DashQL Developer ID Application")
- MACOS_DEVELOPER_ID_APPLICATION_BASE64 -> "base64"
- MACOS_DEVELOPER_ID_APPLICATION_SECRET -> "password"

An API key to access the AppStoreConnect Api.
Can be created here: https://appstoreconnect.apple.com/access/integrations/api

Provided through: (Vault "DashQL AppStoreConnect CI")
- MACOS_STORE_ISSUER_ID -> "Issuer ID"
- MACOS_STORE_KEY_ID -> "Key ID"
- MACOS_STORE_KEY -> "AuthKey"


## Create signed Electron apps

Find your signing identity using:
```
security find-identity -v -p codesigning
```

Export the identity before invoking the package target. With an identity, the package target also notarizes,
so export the App Store Connect API key as well:
```
export CSC_NAME="Developer ID Application: XX"
export APPLE_API_KEY=/path/to/AuthKey_<KEY_ID>.p8
export APPLE_API_KEY_ID=<KEY_ID>
export APPLE_API_ISSUER=<ISSUER_ID>
```

CI uses `CSC_LINK` and `CSC_KEY_PASSWORD` (from `MACOS_DEVELOPER_ID_APPLICATION_BASE64` and `_SECRET`) for the
Developer ID certificate. It writes `MACOS_STORE_KEY` to a `.p8` file for `APPLE_API_KEY` and maps
`MACOS_STORE_KEY_ID` and `MACOS_STORE_ISSUER_ID` to `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`, so
electron-builder submits each architecture-specific package for notarization.

Then build signed artifacts using:
```
bazel run --config=release //packages/dashql-native:mac_package_arm64
bazel run --config=release //packages/dashql-native:mac_package_x86_64
```

Make sure codesigning worked using:
```
codesign -vvv --verify ./dist/electron/arm64/mac-arm64/DashQL.app
codesign -vvv --verify ./dist/electron/x64/mac/DashQL.app
```

## Create signed Tauri apps

The Tauri host (`packages/dashql-tauri`, `docs/wip/tauri_migration.md`) signs and notarizes with the same
`CSC_NAME` and `APPLE_API_*`. Without `CSC_NAME` it signs ad hoc and doesn't notarize.

Its updates are signed with a minisign key of their own, in the format of `tauri signer`. The key is made once:
```
read -rs "MACOS_UPDATE_SIGNING_SECRET?Password of the key: " && echo && export MACOS_UPDATE_SIGNING_SECRET
bazel run //packages/dashql-tauri:sign_update -- generate ~/dashql-update-signing
```
`generate` refuses to replace an existing key. It writes the secret key, only for its owner, and the public key:

- `~/dashql-update-signing/macos_update_signing.key`: the secret key, encrypted with the password
- `~/dashql-update-signing/macos_update_signing.pub`: the public key, also printed

Provided through: (Vault "DashQL macOS Update Signing")
- MACOS_UPDATE_SIGNING_KEY -> the content of `macos_update_signing.key`
- MACOS_UPDATE_SIGNING_SECRET -> "password"

The public key is in `MACOS_UPDATE_SIGNING_PUBLIC_KEY` of `packages/dashql-tauri/src/updates.rs` (key id
5BC595B3E0B8F031); a packaged app checks its updates with it. A lost key can't be replaced for the installed apps: they accept only updates signed with it.

With both variables, the package adds the `.app.tar.gz.sig` and the `latest.json` of the channel:
```
export MACOS_UPDATE_SIGNING_KEY="$(cat ~/dashql-update-signing/macos_update_signing.key)"
bazel run --config=release //packages/dashql-tauri:mac_package    # universal, in dist/tauri
codesign -vvv --verify ./dist/tauri/DashQL.app
```

CI builds it in `macos_tauri` of `.github/workflows/build_trusted.yml`. The script signs with `CSC_NAME`, an identity of
a keychain, so CI first imports the p12 of `MACOS_DEVELOPER_ID_APPLICATION_BASE64` into a keychain of the run and takes
its Developer ID Application identity. `publish.yml` passes the artifacts to `//tools/pack publish` beside Electron.
