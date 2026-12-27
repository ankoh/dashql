# Drives: Google Drive

A `.dashql` file in a drive is a workbook: DashQL opens it, saves back to the same file, and people share it through the
sharing of the drive. The app uses the web API of the drive, no synced folders. Google Drive is the first drive.

Status: saving and opening a file work with the real Google on localhost (2026-12-27), the page test runs against a fake.
The drives are hidden without a client in `static/config.json`, see Setup.

## What the user does

- **Open from Google Drive** in the Open menu of the sidebar, next to Open from Disk, opens the picker of Google.
- **Save to Google Drive** in the menu of a workbook creates a file, later saves replace its content. Saving is an
  action of the user: others see a save at once, and every save is a revision in Drive.
- **A link** `?drive=google:<file id>` opens a file. The app offers it after the first save. Whoever opens it needs
  access to the file in Drive, and picks the file once.

The file carries the scripts, the attachments, the catalog and the connections, sanitized like in every export. It
carries no query results: everybody who may open the file could read them.

## The parts

| Part | Where |
|------|-------|
| The link of a workbook to its file: drive, file id, revision | the core, `metadata.drive` of the workbook file (`DriveLink`) |
| Which workbook belongs to a file, and whether the file changed | the core, `Runtime.driveFile` |
| The import of a file, it replaces the workbook of the file | the core, `readImport({ archive, drive })` |
| The interface of a drive | `DriveBackend` of `packages/dashql-app/src/drive/drive_backend.ts` |
| Opening and saving with the questions to the user | `DriveProvider` of `src/drive/drive_provider.tsx` |
| Google: login, picker, web API | `src/drive/google/` and `gdrive.html` |

The link stays on the device: an export, a duplicate and an import of a file without a drive drop it.

### Another drive

Implement `DriveBackend`, add its config to `drives` of `AppConfig` and the backend to `backends` of `DriveProvider`.
The menus, the dialogs, the links and the core name no drive. A revision has to change with the content of the file, and
only with it. A login or a picker is a popup, which the browser opens only during a click: `signIn` and `pickFile` open
it before they await anything.

## Conflicts

A save looks up the file first. If it holds another revision than the one that the workbook was opened from or saved as,
the user saves a new file, overwrites or loads the other version. Opening a file whose workbook is here already asks
before it replaces the workbook. There is no merge.

Two saves in the same moment can still overwrite each other: Google documents no condition for an update ([open
question](https://discuss.google.dev/t/drive-api-v3-supported-if-match-contract-for-media-only-file-replacement/410305)).
The revisions of Drive keep the overwritten version for a while.

## Google

- **Access.** The scope is `drive.file`: the files that DashQL created or that the user picked for it. It is
  [non-sensitive](https://developers.google.com/workspace/drive/api/guides/api-specific-auth). Without `drive.install`
  DashQL has no entries in the menus of Drive.
- **Login.** A popup with the login redirects to `gdrive.html` with an access token. The token lives in memory, it
  is neither stored nor logged. It lasts about an hour and is gone after a reload, the next use of Drive opens the popup
  again. A longer login needs a server.
- **`gdrive.html`** is not isolated (`_headers`): the picker is an iframe of Google, which a page with
  `Cross-Origin-Embedder-Policy` can't load. It holds no state of the app and talks to it over a `BroadcastChannel`, the
  isolation of the app cuts the reference to its popups.
- **Revision.** The MD5 checksum of the content. The `version` of Drive also changes when somebody shares the file.

## Setup

At [console.cloud.google.com](https://console.cloud.google.com):

1. Create a project, enable the Google Drive API and the Google Picker API.
2. Google Auth Platform: the name of the app, the audience (Internal for one Workspace, else External with test users),
   the scope `https://www.googleapis.com/auth/drive.file`.
3. Clients: a client of the type Web application. For every origin, `https://dashql.app`, `https://stable.dashql.app`,
   `https://dev.dashql.app` and `http://localhost:9002`: the origin as JavaScript origin and `<origin>/gdrive.html`
   as redirect URI.
4. The client id goes into `packages/dashql-app/static/config.json`. It is public, there is no secret:

```json
{ "drives": { "google": { "clientId": "<number>-<name>.apps.googleusercontent.com" } } }
```

`apiKey` next to it is for the picker, only if Google asks for one.

## Open

- **A link with a second account** is not tried with the real Google: whether the picker opens at one file (`setFileIds`)
  and gives access to a file that somebody else shared. Neither are conflicts and shared drives.
- **The deployed origins** need their redirect URIs at Google before a deploy, else the login fails there.
- **The mark for changes that are not saved yet** in the sidebar.
- **The native apps** have no drives, their login needs a client of its own.
- **OneDrive**: a file handler gets a POST, which needs a server. **iCloud Drive** has no web API, its files reach the
  native apps as documents.
