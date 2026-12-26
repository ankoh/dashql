# Extensions of the embedded Hyper

The shell (hyperdb.sh) installs extensions of Hyper with the command `\extension`. An extension is a Wasm component of
the contract of [dbdcx](https://github.com/dbdcx). Its functions are temporary functions of the session of the shell,
they go when the session closes. The native shell of Hyper has the same command with the same rules.

## The command

| Input | Meaning |
|-------|---------|
| `\extension` | List the installed extensions |
| `\extension install <name> [release\|main]` | Install from the community registry, `https://extensions.dbdc.studio/` |
| `\extension install https://…/<name>[/] [release\|main]` | Install from the directory of an extension, the last path segment is its name |
| `\extension install https://…/x.wasm[#sha256=<hex>]` | Install one component by its URL |
| `\extension install file:<path>` | Install a file that the shell mounted, a relative path starts in `/mnt/external` |
| `\extension drop <name>` | Drop the functions of an extension |

`--allow-origin <origin>` after the source of an install limits the HTTP requests of the extension to an origin, see
[HTTP requests](#http-requests).

`http:`, `https:` and `file:` start a location, an argument without a scheme is a name. Nothing is probed and no form
falls back to another one: `x.wasm` fails and names `file:x.wasm`. The path of a URL decides between a component, which
ends in `.wasm`, and a directory.

An extension that is installed isn't replaced, the user drops it first.

## How an extension is found

A directory, the one of a name in the registry too, has an index of its builds, `dbdcx-extension-versions.parquet`.
Hyper reads the builds of the channel with the contract that it implements. `release` takes the highest version
`<n>.<n>.<n>`, `main` the build that was published last. The index pins the size and the SHA-256 of the component, so a
directory needs HTTPS or a loopback address. The index names the files relative to the root of the registry
(`extensions/<name>/<channel>/<commit>/…`), the shell downloads them relative to the directory.

The digest of a URL is optional. The shell always computes the digest, prints it for a URL and a file, and passes it to
Hyper, which checks the component again when it loads it.

The name and the version of an installed extension are those of the manifest in the component.

The browser only downloads from servers that allow it (CORS): the registry does, the release assets of GitHub don't.

## HTTP requests

An extension may send HTTP requests to every origin by default. `--allow-origin` limits it to the origins that it names:

```
\extension install snowflake --allow-origin https://myorg-myaccount.snowflakecomputing.com
```

- An origin is `http[s]://<host>[:<port>]`. Hyper compares it as a whole, so there are no wildcards within one: Hyper
  would take `https://*.x.org` and never match it. The command refuses everything else with a message.
- The option repeats, once per origin. All functions of the extension get the same origins, the install prints them.
- To change the origins, drop the extension and install it again.
- Hyper also has a list for the whole engine, `http_location_allowlist`. It allows every host
  (`HYPERDB_WASM_ENGINE_SETTINGS`), the origins of the install decide.
- The requests are those of the browser (`fetch` without credentials), the server has to allow the origin of the shell
  (CORS). A redirect fails.
- A refused request fails the function, the detail of the error names the origin, e.g. `the extension has no HTTP grant
  for https://earthquake.usgs.gov:443`.
- Without the option the core answers `*`, which Hyper takes for every origin. `installExtension` always gets a list, an
  empty one allows no origin.

## Who does what

- `dashql_core_shell::extensions` (Rust) reads the arguments, checks and normalizes the allowed origins, has the
  queries of the indexes, picks and checks the build, checks the component and reads its manifest. Its errors are the
  answers of the command.
- `packages/dashql/src/platform/hyperdb/hyperdb_extensions.ts` (`resolveExtension`) downloads the files, runs the
  queries on the embedded Hyper and computes the digest.
- `installExtension` of a connection (`hyperdb_wasm.ts`) creates the functions with hyperdb-wasm, which reads their
  signatures from the manifest. It fails in a transaction of the user. One call creates all functions in a
  transaction: hyperdb-wasm loads the component once per call, so several calls would load it again and again. Temporary
  functions survive a `ROLLBACK`, hyperdb-wasm drops those of an install that fails.
- `packages/dashql-app/src/shell/terminal/shell_extensions.ts` prints, `ShellFileRegistry` (`shell_files.ts`) reads the
  mounted files, and the files in mounted directories as they are on the disk at that time.

After an install and a drop the catalog reads the functions again, see [catalog_updates.md](catalog_updates.md).

The contract version is a constant of the Rust module, it moves with hyperdb-wasm (`extensionContract`).
