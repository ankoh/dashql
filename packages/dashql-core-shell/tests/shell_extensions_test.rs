//! Tests of the command `\extension`: what its arguments ask for, the choice of a build and the check of a component

use dashql_core_shell::extensions::{
    identify_extension, parse_extension_command, ExtensionArtifact, ExtensionChannel, ExtensionCommand,
    ExtensionDirectory, ExtensionFunction, ExtensionIdentity, ExtensionIndexRow, ExtensionSource, USAGE,
};

const DIGEST: &str = "18367b5fed831a66f6453bcf6613b712d147c32925fe0f162609259744103942";
const COMMIT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn parse(text: &str) -> Result<ExtensionCommand, String> {
    let args: Vec<String> = text.split_whitespace().map(str::to_owned).collect();
    parse_extension_command(&args)
}

fn install(text: &str) -> ExtensionSource {
    match parse(&format!("install {text}")) {
        Ok(ExtensionCommand::Install { source, allowed_origins }) if allowed_origins == ["*"] => source,
        other => panic!("{text}: {other:?}"),
    }
}

fn directory(text: &str) -> ExtensionDirectory {
    match install(text) {
        ExtensionSource::Directory(directory) => directory,
        other => panic!("{text}: {other:?}"),
    }
}

fn install_error(text: &str) -> String {
    match parse(&format!("install {text}")) {
        Err(error) => error,
        Ok(command) => panic!("{text}: {command:?}"),
    }
}

#[test]
fn lists_and_drops() {
    assert_eq!(parse(""), Ok(ExtensionCommand::List));
    assert_eq!(parse("drop tpch"), Ok(ExtensionCommand::Drop("tpch".to_owned())));
}

#[test]
fn prints_the_usage_for_everything_else() {
    assert_eq!(
        USAGE,
        "usage: \\extension [install <name> [release|main] | install <url> | install file:<path> | drop <name>]; \
         --allow-origin https://<host>[:<port>] after an install limits the HTTP requests of the extension to that origin"
    );
    for text in [
        "available",
        "install",
        "install tpch nightly",
        "install tpch main now",
        "drop",
        "drop a b",
        "install https://x.org/a.wasm main",
        "install https://x.org/tpch nightly",
        "install file:./x.wasm main",
        "install x.wasm main",
        "install TPCH main",
        "install --allow-origin https://x.org",
        "install --allow-origin https://x.org tpch",
        "install tpch --allow-origin",
        "install tpch --allow-origin=https://x.org",
        "install tpch --force",
        "drop tpch --allow-origin https://x.org",
    ] {
        assert_eq!(parse(text), Err(USAGE.to_owned()), "{text}");
    }
}

#[test]
fn installs_a_name_from_the_registry() {
    let release = directory("tpch");
    assert_eq!(release.name, "tpch");
    assert_eq!(release.channel, ExtensionChannel::Release);
    assert_eq!(release.url, "https://extensions.dbdc.studio/extensions/tpch/");
    assert_eq!(release.index_url, "https://extensions.dbdc.studio/extensions/tpch/dbdcx-extension-versions.parquet");
    assert_eq!(release.list_url.as_deref(), Some("https://extensions.dbdc.studio/dbdcx-extensions.parquet"));
    assert_eq!(directory("tpch release"), release);
    assert_eq!(directory("tpch main").channel, ExtensionChannel::Main);
    // A name is a name, also if it looks like a scheme
    for name in ["a", "http", "file", "a-b_9", &"a".repeat(63)] {
        assert_eq!(directory(name).name, name);
    }
}

#[test]
fn installs_a_directory() {
    for (text, url) in [
        ("https://x.org/extensions/tpch", "https://x.org/extensions/tpch/"),
        ("https://x.org/tpch///", "https://x.org/tpch/"),
        ("HTTPS://x.org:8443/tpch/", "HTTPS://x.org:8443/tpch/"),
        ("http://localhost:9000/tpch", "http://localhost:9000/tpch/"),
        ("http://127.0.0.1/tpch", "http://127.0.0.1/tpch/"),
        ("http://[::1]:9000/tpch", "http://[::1]:9000/tpch/"),
    ] {
        let directory = directory(text);
        assert_eq!((directory.name.as_str(), directory.url.as_str()), ("tpch", url), "{text}");
        assert_eq!(directory.index_url, format!("{url}dbdcx-extension-versions.parquet"));
        assert_eq!(directory.list_url, None);
        assert_eq!(directory.channel, ExtensionChannel::Release);
    }
    assert_eq!(directory("https://x.org/tpch main").channel, ExtensionChannel::Main);
}

#[test]
fn rejects_directories() {
    let digest = "#sha256= is only supported for .wasm URLs; the versions index of an extension directory pins the \
                  SHA-256 of each build";
    assert_eq!(install_error(&format!("https://x.org/tpch#sha256={DIGEST}")), digest);
    assert_eq!(install_error("https://x.org/tpch#"), digest);
    for url in ["https://tpch", "https://x.org/", "https://x.org/Tpch", "https://x.org/tpch.zip", "https:tpch"] {
        assert_eq!(install_error(url), format!("expected an extension name as the last path segment of {url}"));
    }
    for url in ["https:///tpch", "https://x.org:port/tpch", "https://a@x.org/tpch", "https://x.org/tpch?a=b"] {
        assert_eq!(install_error(url), format!("invalid extension directory {url}"));
    }
    // A browser ends the host at the backslash
    assert_eq!(
        install_error(r"http://x.org\@localhost/tpch"),
        r"invalid extension directory http://x.org\@localhost/tpch"
    );
    for url in ["http://x.org/tpch", "http://localhost.x.org/tpch", "http://127.0.0.10/tpch"] {
        assert_eq!(install_error(url), "extension registries require HTTPS or a loopback address", "{url}");
    }
}

#[test]
fn installs_a_component_by_its_url() {
    let artifact = |url: &str, sha256: Option<&str>| {
        ExtensionSource::Url(ExtensionArtifact { url: url.to_owned(), sha256: sha256.map(str::to_owned), size: None })
    };
    for url in ["https://x.org/a.wasm", "http://x.org/A.WASM", "Https://x.org/a.wasm?v=1/tpch"] {
        assert_eq!(install(url), artifact(url, None));
        assert_eq!(install(&format!("{url}#sha256={DIGEST}")), artifact(url, Some(DIGEST)));
        assert_eq!(install(&format!("{url}#sha256={}", DIGEST.to_uppercase())), artifact(url, Some(DIGEST)));
    }
    for fragment in ["", "sha256=", "sha256=abc", &format!("SHA256={DIGEST}"), &format!("sha256={DIGEST}0")] {
        assert_eq!(
            install_error(&format!("https://x.org/a.wasm#{fragment}")),
            "expected #sha256= with 64 hexadecimal digits after an extension URL"
        );
    }
}

#[test]
fn installs_a_mounted_file() {
    for (text, path) in [
        ("file:./x.wasm", "/mnt/external/x.wasm"),
        ("file:x.wasm", "/mnt/external/x.wasm"),
        ("file:build/../x.wasm", "/mnt/external/x.wasm"),
        ("file:/mnt/external/x.wasm", "/mnt/external/x.wasm"),
        ("file:///mnt/external/x.wasm", "/mnt/external/x.wasm"),
        ("file:../../../x.wasm", "/x.wasm"),
    ] {
        assert_eq!(install(text), ExtensionSource::File(path.to_owned()), "{text}");
    }
    assert_eq!(
        install_error("file://host/x.wasm"),
        "file: locations must not name a host; write file:/path or file:./path"
    );
    assert_eq!(install_error("file:"), "expected a path after file:");
    assert_eq!(install_error("file://"), "expected a path after file:");
    assert_eq!(install_error(&format!("file:x.wasm#sha256={DIGEST}")), "#sha256= is only supported for URLs");
}

fn allowed_origins(text: &str) -> Vec<String> {
    match parse(&format!("install {text}")) {
        Ok(ExtensionCommand::Install { allowed_origins, .. }) => allowed_origins,
        other => panic!("{text}: {other:?}"),
    }
}

#[test]
fn allows_the_origins_of_an_install() {
    assert_eq!(
        parse("install tpch main --allow-origin https://a.x.org --allow-origin http://localhost:8080"),
        Ok(ExtensionCommand::Install {
            source: install("tpch main"),
            allowed_origins: vec!["https://a.x.org".to_owned(), "http://localhost:8080".to_owned()],
        })
    );
    // The options may stand anywhere after the source, with every source
    for text in ["tpch --allow-origin https://x.org main", "file:x.wasm --allow-origin https://x.org"] {
        assert_eq!(allowed_origins(text), ["https://x.org"], "{text}");
    }
    for (origin, normalized) in [
        ("HTTPS://My-Org_a.X.org", "https://my-org_a.x.org"),
        ("https://x.org:443", "https://x.org"),
        ("https://x.org:80", "https://x.org:80"),
        ("http://x.org:80", "http://x.org"),
        ("http://127.0.0.1:9000", "http://127.0.0.1:9000"),
        ("https://[::1]:8443", "https://[::1]:8443"),
    ] {
        assert_eq!(allowed_origins(&format!("tpch --allow-origin {origin}")), [normalized]);
    }
    // Hyper refuses an origin that is there twice
    assert_eq!(
        allowed_origins("tpch --allow-origin https://x.org --allow-origin https://X.org:443"),
        ["https://x.org"]
    );
}

#[test]
fn rejects_invalid_origins() {
    for origin in [
        "x.org",
        "*",
        "ftp://x.org",
        "https://",
        "https://*.x.org",
        "https://x.org/",
        "https://x.org/path",
        "https://x.org?a",
        "https://x.org#a",
        "https://u:p@x.org",
        "https://u@x.org",
        "https://x.org.",
        "https://x..org",
        "https://x.org:0",
        "https://x.org:+1",
        "https://x.org:65536",
        "https://[::1",
        "https://[x]",
        "https://[::1]x",
        "https://b\u{fc}cher.org",
        "https://x.org,https://y.org",
        "https://$$.org",
    ] {
        assert_eq!(
            install_error(&format!("tpch --allow-origin {origin}")),
            format!("invalid origin {origin}; expected https://<host>[:<port>] without a path or wildcards")
        );
    }
}

#[test]
fn rejects_what_is_no_location_and_no_name() {
    for text in ["s3://bucket/x.wasm", "ftp:x"] {
        assert_eq!(
            install_error(text),
            format!("unsupported extension location {text}; expected http:, https: or file:")
        );
    }
    for text in ["./x.wasm", "x.wasm", r"C:\x.wasm", "/x", "./a:b", ":x"] {
        assert_eq!(
            install_error(text),
            format!("{text} is not an extension name; to install a local file, write file:{text}")
        );
    }
    for text in ["TPCH", "9a", "a-", &"a".repeat(64)] {
        assert_eq!(install_error(text), format!("invalid extension name {text}"));
    }
}

fn row(version: &str) -> ExtensionIndexRow {
    ExtensionIndexRow {
        version: version.to_owned(),
        commit: COMMIT.to_owned(),
        file: format!("extensions/tpch/release/{COMMIT}/tpch-wasm32-wasip1.wasm"),
        sha256: DIGEST.to_owned(),
        size: 3.0,
    }
}

#[test]
fn reads_the_index_with_hyper() {
    assert_eq!(
        directory("tpch main").index_query("/mnt/external/o'x"),
        r#"SELECT "version", "commit", "wasm32_wasip1_file" AS "file", "wasm32_wasip1_sha256" AS "sha256", "wasm32_wasip1_size"::double precision AS "size"
FROM external('/mnt/external/o''x', format => 'parquet')
WHERE "name" = 'tpch' AND "channel" = 'main' AND "contract" = '0.3.0' AND "wasm32_wasip1_file" IS NOT NULL
ORDER BY "published" DESC"#
    );
    assert_eq!(
        directory("tpch").list_query("/l"),
        r#"SELECT "name" FROM external('/l', format => 'parquet') WHERE "name" = 'tpch'"#
    );
}

#[test]
fn selects_the_highest_release() {
    let releases = directory("https://x.org/tpch");
    // The digests tell the rows apart
    let rows = ["0.9.0", "0.10.0", "00.10.0", "0.11.0-rc1", "0.2", "0.1.99999999999999999999999"];
    let rows: Vec<_> = rows
        .iter()
        .enumerate()
        .map(|(i, version)| ExtensionIndexRow { sha256: format!("{i:064}"), ..row(version) })
        .collect();
    assert_eq!(
        releases.select_build(&rows),
        Ok(ExtensionArtifact {
            // The index of a directory outside of `extensions/` names its files relative to its registry
            url: format!("https://x.org/tpch/release/{COMMIT}/tpch-wasm32-wasip1.wasm"),
            sha256: Some(format!("{:064}", 1)),
            size: Some(3),
        })
    );
    let none = "no compatible wasm32-wasip1 build of tpch on release for dbdcx 0.3.0";
    assert_eq!(releases.select_build(&[]), Err(none.to_owned()));
    assert_eq!(releases.select_build(&[row("0.11.0-rc1")]), Err(none.to_owned()));
}

#[test]
fn selects_the_latest_build_of_main() {
    let file = format!("extensions/tpch/main/{COMMIT}/tpch-wasm32-wasip1.wasm");
    let rows =
        ["0.1.0-dev", "0.2.0"].map(|version| ExtensionIndexRow { file: file.clone(), size: 7.0, ..row(version) });
    let rows = [rows[0].clone(), ExtensionIndexRow { size: 8.0, ..rows[1].clone() }];
    let build = directory("tpch main").select_build(&rows).expect("a build");
    assert_eq!(build.url, format!("https://extensions.dbdc.studio/{file}"));
    assert_eq!(build.size, Some(7));
}

#[test]
fn rejects_an_invalid_build() {
    let select = |row: ExtensionIndexRow| directory("tpch").select_build(&[row]).expect_err("an invalid build");
    let commit = COMMIT.to_uppercase();
    for invalid in [
        ExtensionIndexRow { file: "tpch.wasm".to_owned(), ..row("0.1.0") },
        ExtensionIndexRow { commit: "../x".to_owned(), ..row("0.1.0") },
        ExtensionIndexRow {
            file: format!("extensions/tpch/release/{commit}/tpch-wasm32-wasip1.wasm"),
            commit,
            ..row("0.1.0")
        },
    ] {
        assert_eq!(select(invalid), "invalid extension file path in registry");
    }
    for invalid in [
        ExtensionIndexRow { sha256: "abc".to_owned(), ..row("0.1.0") },
        ExtensionIndexRow { size: 0.0, ..row("0.1.0") },
        ExtensionIndexRow { size: f64::NAN, ..row("0.1.0") },
    ] {
        assert_eq!(select(invalid), "invalid extension digest or size in registry");
    }
}

/// Append a table of a FlatBuffer with the fields that refer to the values, each a position to patch
fn push_table(buffer: &mut Vec<u8>, fields: &[bool]) -> (usize, Vec<usize>) {
    // The vtable, then the table with an offset per field
    let vtable = buffer.len();
    buffer.extend((4 + 2 * fields.len() as u16).to_le_bytes());
    buffer.extend((4 + 4 * fields.len() as u16).to_le_bytes());
    for (i, present) in fields.iter().enumerate() {
        buffer.extend(if *present { 4 + 4 * i as u16 } else { 0 }.to_le_bytes());
    }
    let table = buffer.len();
    buffer.extend(((table - vtable) as i32).to_le_bytes());
    buffer.resize(buffer.len() + 4 * fields.len(), 0);
    (table, (0..fields.len()).map(|i| table + 4 + 4 * i).collect())
}

/// Let the offset at a position refer to the end of the buffer
fn refer(buffer: &mut [u8], position: usize) {
    let offset = (buffer.len() - position) as u32;
    buffer[position..position + 4].copy_from_slice(&offset.to_le_bytes());
}

fn push_text(buffer: &mut Vec<u8>, position: usize, text: &str) {
    refer(buffer, position);
    buffer.extend((text.len() as u32).to_le_bytes());
    buffer.extend(text.as_bytes());
}

/// A component with a manifest of an id, a version and the names of functions, its first section
fn component(id: Option<&str>, version: Option<&str>, functions: &[&str]) -> Vec<u8> {
    let mut manifest = vec![0; 4];
    let fields = [id.is_some(), false, false, version.is_some(), false, false, true];
    let (root, fields) = push_table(&mut manifest, &fields);
    manifest[..4].copy_from_slice(&(root as u32).to_le_bytes());
    for (position, text) in [(fields[0], id), (fields[3], version)] {
        if let Some(text) = text {
            push_text(&mut manifest, position, text);
        }
    }
    refer(&mut manifest, fields[6]);
    manifest.extend((functions.len() as u32).to_le_bytes());
    let entries = manifest.len();
    manifest.resize(entries + 4 * functions.len(), 0);
    for (i, name) in functions.iter().enumerate() {
        let (function, fields) = push_table(&mut manifest, &[true]);
        let entry = entries + 4 * i;
        manifest[entry..entry + 4].copy_from_slice(&((function - entry) as u32).to_le_bytes());
        push_text(&mut manifest, fields[0], name);
    }
    let name = b"dbdcx-manifest";
    let mut section = vec![name.len() as u8];
    section.extend(name);
    section.extend(&manifest);
    let mut component = b"\0asm\x0d\0\x01\0\0".to_vec();
    // The size of the section as LEB128 of two bytes
    component.extend([(section.len() & 0x7f) as u8 | 0x80, (section.len() >> 7) as u8]);
    component.extend(section);
    component.extend(b"the code");
    component
}

#[test]
fn identifies_a_component_by_its_manifest() {
    let functions = ["tpch_nation", "tpch_region"];
    let bytes = component(Some("tpch"), Some("0.0.3"), &functions);
    assert_eq!(
        identify_extension(None, DIGEST, &bytes),
        Ok(ExtensionIdentity {
            name: "tpch".to_owned(),
            version: "0.0.3".to_owned(),
            functions: functions
                .map(|name| ExtensionFunction {
                    name: name.to_owned(),
                    returns: "any".to_owned(),
                    ..ExtensionFunction::default()
                })
                .to_vec(),
        })
    );
    let error = |bytes: &[u8]| identify_extension(None, DIGEST, bytes).expect_err("no extension");
    for id in [None, Some("TPC-H")] {
        assert_eq!(error(&component(id, Some("1"), &functions)), "expected an extension name as the dbdcx manifest id");
    }
    for version in [None, Some("")] {
        assert_eq!(error(&component(Some("tpch"), version, &functions)), "missing version in dbdcx manifest");
    }
    assert_eq!(error(&component(Some("tpch"), Some("1"), &[])), "missing functions in dbdcx manifest");
    // A module, not a component, and everything that ends early fails without a panic
    assert_eq!(error(b"\0asm\x01\0\0\0"), "expected a Wasm component with a dbdcx-manifest section");
    for end in 0..bytes.len() - b"the code".len() {
        error(&bytes[..end]);
    }
}

#[test]
fn checks_the_digest_and_the_size_of_a_component() {
    let bytes = component(Some("tpch"), Some("0.0.3"), &["tpch_nation"]);
    let check = |sha256: Option<&str>, size: Option<u64>| {
        let expected = ExtensionArtifact { url: String::new(), sha256: sha256.map(str::to_owned), size };
        identify_extension(Some(&expected), DIGEST, &bytes).map(|extension| extension.name)
    };
    let (size, other) = (bytes.len() as u64, "0".repeat(64));
    assert_eq!(check(None, None).as_deref(), Ok("tpch"));
    assert_eq!(check(Some(DIGEST), None).as_deref(), Ok("tpch"));
    assert_eq!(check(Some(DIGEST), Some(size)).as_deref(), Ok("tpch"));
    assert_eq!(check(Some(&other), None), Err(format!("extension SHA-256 {DIGEST} does not match #sha256=")));
    for (sha256, size) in [(DIGEST, size + 1), (&other, size)] {
        let error = check(Some(sha256), Some(size));
        assert_eq!(error, Err("extension does not match the registry size or SHA-256".to_owned()));
    }
}
