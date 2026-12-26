//! The command `\extension` of the shell: what its arguments ask for, which build of an extension an index offers, and
//! what the Wasm component of an extension (dbdcx) says about itself. See docs/design/extensions.md.
//!
//! The host downloads the files, reads the Parquet indexes with the queries of this module and installs the component.

use std::cmp::Ordering;
use std::net::Ipv6Addr;

use arrow_ipc::reader::StreamReader;
use arrow_schema::{DataType, Field};

/// The usage of the command, the answer to everything that doesn't match it
pub const USAGE: &str = "usage: \\extension [install <name> [release|main] | install <url> | install file:<path> | \
                         drop <name>]; --allow-origin https://<host>[:<port>] after an install limits the \
                         HTTP requests of the extension to that origin";
/// The option of an install that names an origin, once per origin
const ALLOW_ORIGIN: &str = "--allow-origin";
/// Every origin, what an install without the option allows. Hyper knows it only as a whole, not within an origin.
const ANY_ORIGIN: &str = "*";

/// The registry of the extensions that are installed by their name
const REGISTRY_URL: &str = "https://extensions.dbdc.studio/";
/// The list of the extensions of a registry
const LIST_FILE: &str = "dbdcx-extensions.parquet";
/// The index of the builds of an extension in its directory
const INDEX_FILE: &str = "dbdcx-extension-versions.parquet";
/// The contract of dbdcx that the embedded Hyper implements
const CONTRACT: &str = "0.3.0";
/// The folder of the mounted files, relative paths of files start there
const MOUNT_DIRECTORY: &str = "/mnt/external";
/// The custom section of a component with its manifest, the first section
const MANIFEST_SECTION: &[u8] = b"dbdcx-manifest";
/// The type of a parameter or a result that the shell doesn't know
const UNKNOWN_TYPE: &str = "any";
/// The header of a Wasm component: the magic bytes, the version and the layer
const COMPONENT_HEADER: &[u8] = b"\0asm\x0d\0\x01\0";

/// The builds of an extension: those of its releases, or those of the branch main of its repository
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExtensionChannel {
    Release,
    Main,
}

impl ExtensionChannel {
    pub fn name(self) -> &'static str {
        match self {
            Self::Release => "release",
            Self::Main => "main",
        }
    }

    pub fn of(name: &str) -> Option<Self> {
        match name {
            "release" => Some(Self::Release),
            "main" => Some(Self::Main),
            _ => None,
        }
    }
}

/// The directory of an extension with the index of its builds
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExtensionDirectory {
    /// The name of the extension
    pub name: String,
    pub channel: ExtensionChannel,
    /// The URL of the directory, it ends with a slash
    pub url: String,
    /// The index of the builds, a Parquet file
    pub index_url: String,
    /// The list of the extensions of the registry, none for a directory that the user names
    pub list_url: Option<String>,
}

/// A Wasm component to download, with what is known about it before
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExtensionArtifact {
    pub url: String,
    /// The SHA-256 that the file must have, in lowercase hexadecimal digits
    pub sha256: Option<String>,
    /// The size that the file must have, only the builds of an index have one
    pub size: Option<u64>,
}

/// Where an install takes an extension from
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExtensionSource {
    Directory(ExtensionDirectory),
    Url(ExtensionArtifact),
    /// The absolute path of a file that the shell mounted
    File(String),
}

/// What the arguments of the command ask for
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExtensionCommand {
    List,
    Install {
        source: ExtensionSource,
        /// The origins that the functions of the extension may send HTTP requests to, `*` by default
        allowed_origins: Vec<String>,
    },
    Drop(String),
}

/// A row of the index of an extension, see [`ExtensionDirectory::index_query`]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ExtensionIndexRow {
    pub version: String,
    pub commit: String,
    pub file: String,
    pub sha256: String,
    pub size: f64,
}

/// What the manifest of a component says about the extension
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExtensionIdentity {
    pub name: String,
    pub version: String,
    /// Its functions, at least one
    pub functions: Vec<ExtensionFunction>,
}

/// A function as the manifest of an extension declares it
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExtensionFunction {
    pub name: String,
    /// What the function does, empty without a description
    pub description: String,
    /// The parameters in SQL order
    pub parameters: Vec<ExtensionParameter>,
    /// The SQL type of the result, `table` for a table function
    pub returns: String,
}

/// A parameter of a function of an extension
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExtensionParameter {
    pub name: String,
    /// The SQL type, or what a parameter takes that is no value, e.g. `external source`
    pub data_type: String,
    /// May a call leave it out?
    pub optional: bool,
    /// What the parameter means, empty without a description
    pub description: String,
}

/// Is a text the name of an extension: `^[a-z](?:[a-z0-9_-]{0,61}[a-z0-9_])?$`?
fn is_extension_name(text: &str) -> bool {
    text.len() <= 63
        && text.starts_with(|c: char| c.is_ascii_lowercase())
        && text.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
        && !text.ends_with('-')
}

fn is_hex(text: &str, digits: usize) -> bool {
    text.len() == digits && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The rest of a text after a prefix in any case
fn strip_prefix_ignore_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    match text.get(..prefix.len()) {
        Some(start) if start.eq_ignore_ascii_case(prefix) => text.get(prefix.len()..),
        _ => None,
    }
}

/// What the arguments of the command ask for, an error for the user otherwise. A location has a scheme (`http:`,
/// `https:` or `file:`), an argument without one is a name, and no form falls back to another one.
pub fn parse_extension_command(args: &[String]) -> Result<ExtensionCommand, String> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        [] => Ok(ExtensionCommand::List),
        ["drop", name] => Ok(ExtensionCommand::Drop((*name).to_owned())),
        ["install", source, args @ ..] => parse_install(source, args),
        _ => Err(USAGE.to_owned()),
    }
}

/// The arguments of an install after its source: the channel and the options, in any order
fn parse_install(source: &str, args: &[&str]) -> Result<ExtensionCommand, String> {
    let mut channel = None;
    let mut allowed_origins = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if *arg == ALLOW_ORIGIN {
            let origin = parse_origin(args.next().ok_or_else(|| USAGE.to_owned())?)?;
            // Hyper refuses an origin that is there twice
            if !allowed_origins.contains(&origin) {
                allowed_origins.push(origin);
            }
        } else if channel.replace(*arg).is_some() {
            return Err(USAGE.to_owned());
        }
    }
    if source.starts_with("--") {
        return Err(USAGE.to_owned());
    }
    if allowed_origins.is_empty() {
        allowed_origins.push(ANY_ORIGIN.to_owned());
    }
    Ok(ExtensionCommand::Install { source: parse_source(source, channel)?, allowed_origins })
}

/// An origin `http[s]://<host>[:<port>]` in lowercase letters and without the default port. Hyper compares origins as a
/// whole: it takes `https://*.x.org` and never matches it, so a wildcard is an error here.
fn parse_origin(text: &str) -> Result<String, String> {
    let invalid = || format!("invalid origin {text}; expected https://<host>[:<port>] without a path or wildcards");
    let origin = text.to_ascii_lowercase();
    let (scheme, authority) = origin.split_once("://").ok_or_else(invalid)?;
    let default_port = match scheme {
        "https" => 443,
        "http" => 80,
        _ => return Err(invalid()),
    };
    let (host, port) = split_authority(authority).ok_or_else(invalid)?;
    let valid_host = match host.strip_prefix('[') {
        Some(address) => address.strip_suffix(']').is_some_and(|address| address.parse::<Ipv6Addr>().is_ok()),
        None => host.split('.').all(|label| {
            !label.is_empty() && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        }),
    };
    if !valid_host || port == Some(0) {
        return Err(invalid());
    }
    Ok(match port.filter(|port| *port != default_port) {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    })
}

/// The host of the authority of a URL, an IPv6 address with its brackets, and the port if it names one
fn split_authority(authority: &str) -> Option<(&str, Option<u16>)> {
    let end = if authority.starts_with('[') {
        authority.find(']')? + 1
    } else {
        authority.find(':').unwrap_or(authority.len())
    };
    let (host, rest) = authority.split_at_checked(end)?;
    let port = match rest {
        "" | ":" => None,
        _ => {
            let port = rest.strip_prefix(':').filter(|port| port.bytes().all(|b| b.is_ascii_digit()))?;
            Some(port.parse().ok()?)
        }
    };
    (!host.is_empty()).then_some((host, port))
}

/// The channel that follows a name or a directory, `release` without one
fn parse_channel(channel: Option<&str>) -> Result<ExtensionChannel, String> {
    channel.map_or(Some(ExtensionChannel::Release), ExtensionChannel::of).ok_or_else(|| USAGE.to_owned())
}

fn parse_source(source: &str, channel: Option<&str>) -> Result<ExtensionSource, String> {
    if is_extension_name(source) {
        let directory = format!("{REGISTRY_URL}extensions/{source}/");
        let list = format!("{REGISTRY_URL}{LIST_FILE}");
        let channel = parse_channel(channel)?;
        return Ok(ExtensionSource::Directory(ExtensionDirectory::new(source, channel, directory, Some(list))));
    }
    if let Some(rest) = strip_prefix_ignore_case(source, "https:").or_else(|| strip_prefix_ignore_case(source, "http:"))
    {
        return parse_url(source, rest, channel);
    }
    if channel.is_some() {
        return Err(USAGE.to_owned());
    }
    if let Some(path) = strip_prefix_ignore_case(source, "file:") {
        return parse_file(path);
    }
    // The letter of a Windows drive is no scheme
    let scheme = source.split_once(':').map(|(scheme, _)| scheme).filter(|scheme| !scheme.contains(['/', '\\']));
    if scheme.is_some_and(|scheme| scheme.chars().count() >= 2) {
        return Err(format!("unsupported extension location {source}; expected http:, https: or file:"));
    }
    if source.contains([':', '/', '\\', '.']) {
        return Err(format!("{source} is not an extension name; to install a local file, write file:{source}"));
    }
    Err(format!("invalid extension name {source}"))
}

/// A URL is a component or the directory of an extension, its path decides it. `rest` follows the scheme.
fn parse_url(source: &str, rest: &str, channel: Option<&str>) -> Result<ExtensionSource, String> {
    let (location, fragment) = rest.split_once('#').map_or((rest, None), |(url, fragment)| (url, Some(fragment)));
    let location = location.split('?').next().unwrap_or_default();
    // The path follows the host
    let authority = location.strip_prefix("//").unwrap_or(location);
    let path = authority.split_once('/').map_or("", |(_, path)| path);

    if path.to_ascii_lowercase().ends_with(".wasm") {
        if channel.is_some() {
            return Err(USAGE.to_owned());
        }
        let sha256 = match fragment {
            None => None,
            Some(fragment) => match fragment.strip_prefix("sha256=") {
                Some(digest) if is_hex(digest, 64) => Some(digest.to_ascii_lowercase()),
                _ => {
                    return Err("expected #sha256= with 64 hexadecimal digits after an extension URL".to_owned());
                }
            },
        };
        let url = source.split('#').next().unwrap_or_default().to_owned();
        return Ok(ExtensionSource::Url(ExtensionArtifact { url, sha256, size: None }));
    }

    if fragment.is_some() {
        return Err("#sha256= is only supported for .wasm URLs; the versions index of an extension directory pins \
                    the SHA-256 of each build"
            .to_owned());
    }
    let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    if !is_extension_name(name) {
        return Err(format!("expected an extension name as the last path segment of {source}"));
    }
    let channel = parse_channel(channel)?;
    check_location("extension directory", source)?;
    let url = format!("{}/", source.trim_end_matches('/'));
    Ok(ExtensionSource::Directory(ExtensionDirectory::new(name, channel, url, None)))
}

/// Check the URL of a directory with an index: the index pins the components, so only a server that the connection
/// authenticates may serve it
fn check_location(what: &str, url: &str) -> Result<(), String> {
    let invalid = || format!("invalid {what} {url}");
    let (scheme, rest) = url.split_once("://").ok_or_else(invalid)?;
    let authority = rest.split('/').next().unwrap_or_default();
    // A backslash ends the host in browsers, and credentials don't go into the URLs of requests
    if url.contains(['?', '#', '\\']) || authority.contains('@') {
        return Err(invalid());
    }
    let (host, _) = split_authority(authority).ok_or_else(invalid)?;
    let loopback = ["localhost", "127.0.0.1", "[::1]"].iter().any(|name| host.eq_ignore_ascii_case(name));
    if !scheme.eq_ignore_ascii_case("https") && !loopback {
        return Err("extension registries require HTTPS or a loopback address".to_owned());
    }
    Ok(())
}

/// The path after `file:`, `file:///x` is `file:/x`
fn parse_file(location: &str) -> Result<ExtensionSource, String> {
    let path = match location.strip_prefix("//") {
        Some(path) if path.is_empty() || path.starts_with('/') => path,
        Some(_) => {
            return Err("file: locations must not name a host; write file:/path or file:./path".to_owned());
        }
        None => location,
    };
    if path.is_empty() {
        return Err("expected a path after file:".to_owned());
    }
    if path.contains("#sha256=") {
        return Err("#sha256= is only supported for URLs".to_owned());
    }
    // A relative path starts in the folder of the mounted files
    let base = if path.starts_with('/') { "" } else { MOUNT_DIRECTORY };
    let mut segments: Vec<&str> = Vec::new();
    for segment in base.split('/').chain(path.split('/')) {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            _ => segments.push(segment),
        }
    }
    Ok(ExtensionSource::File(format!("/{}", segments.join("/"))))
}

fn quote_literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

impl ExtensionDirectory {
    fn new(name: &str, channel: ExtensionChannel, url: String, list_url: Option<String>) -> Self {
        Self { name: name.to_owned(), channel, index_url: format!("{url}{INDEX_FILE}"), url, list_url }
    }

    /// The query of the rows of the index with the builds that the embedded Hyper runs, the newest one first, for the
    /// index mounted at a path
    pub fn index_query(&self, path: &str) -> String {
        format!(
            r#"SELECT "version", "commit", "wasm32_wasip1_file" AS "file", "wasm32_wasip1_sha256" AS "sha256", "wasm32_wasip1_size"::double precision AS "size"
FROM external({}, format => 'parquet')
WHERE "name" = {} AND "channel" = '{}' AND "contract" = '{CONTRACT}' AND "wasm32_wasip1_file" IS NOT NULL
ORDER BY "published" DESC"#,
            quote_literal(path),
            quote_literal(&self.name),
            self.channel.name(),
        )
    }

    /// The query of the rows of the extension in the list of the registry, for the list mounted at a path
    pub fn list_query(&self, path: &str) -> String {
        format!(
            r#"SELECT "name" FROM external({}, format => 'parquet') WHERE "name" = {}"#,
            quote_literal(path),
            quote_literal(&self.name),
        )
    }

    /// The build to install, of the rows of the index query: the highest version of the releases `<n>.<n>.<n>`, the
    /// build of main that was published last
    pub fn select_build(&self, rows: &[ExtensionIndexRow]) -> Result<ExtensionArtifact, String> {
        let build = match self.channel {
            ExtensionChannel::Main => rows.first(),
            ExtensionChannel::Release => rows
                .iter()
                .filter_map(|row| release_version(&row.version).map(|version| (version, row)))
                // Of equal versions the one that was published last, max_by takes the last one
                .rev()
                .max_by(|(left, _), (right, _)| compare_versions(left, right))
                .map(|(_, row)| row),
        };
        let (name, channel) = (&self.name, self.channel.name());
        let Some(build) = build else {
            return Err(format!("no compatible wasm32-wasip1 build of {name} on {channel} for dbdcx {CONTRACT}"));
        };
        let commit = &build.commit;
        let valid_commit =
            (is_hex(commit, 40) || is_hex(commit, 64)) && !commit.bytes().any(|b| b.is_ascii_uppercase());
        let file = format!("{channel}/{commit}/{name}-wasm32-wasip1.wasm");
        if !valid_commit || build.file != format!("extensions/{name}/{file}") {
            return Err("invalid extension file path in registry".to_owned());
        }
        if !is_hex(&build.sha256, 64) || build.size.is_nan() || build.size <= 0.0 {
            return Err("invalid extension digest or size in registry".to_owned());
        }
        Ok(ExtensionArtifact {
            url: format!("{}{file}", self.url),
            sha256: Some(build.sha256.to_ascii_lowercase()),
            size: Some(build.size as u64),
        })
    }
}

/// The numbers of a version `<n>.<n>.<n>` without leading zeros, none for another version
fn release_version(version: &str) -> Option<Vec<&str>> {
    let parts: Vec<&str> = version.split('.').collect();
    let numbers = parts.iter().all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()));
    (parts.len() == 3 && numbers).then(|| parts.iter().map(|part| part.trim_start_matches('0')).collect())
}

/// Compare versions by their numbers, which may have any number of digits
fn compare_versions(left: &[&str], right: &[&str]) -> Ordering {
    left.iter().map(|part| (part.len(), *part)).cmp(right.iter().map(|part| (part.len(), *part)))
}

/// Check the file of an extension against what is known about it, nothing for a local file, and read who it is.
/// `sha256` is the digest of the bytes in lowercase hexadecimal digits.
pub fn identify_extension(
    expected: Option<&ExtensionArtifact>,
    sha256: &str,
    bytes: &[u8],
) -> Result<ExtensionIdentity, String> {
    if let Some(expected) = expected {
        let same_digest = expected.sha256.as_deref().is_none_or(|digest| digest == sha256);
        match expected.size {
            Some(size) if !same_digest || size != bytes.len() as u64 => {
                return Err("extension does not match the registry size or SHA-256".to_owned());
            }
            None if !same_digest => {
                return Err(format!("extension SHA-256 {sha256} does not match #sha256="));
            }
            _ => {}
        }
    }
    let manifest =
        manifest_section(bytes).ok_or_else(|| "expected a Wasm component with a dbdcx-manifest section".to_owned())?;
    let manifest = ManifestTable::root(manifest);
    let name = manifest.and_then(|manifest| manifest.text(0)).filter(|name| is_extension_name(name));
    let name = name.ok_or_else(|| "expected an extension name as the dbdcx manifest id".to_owned())?;
    let version = manifest.and_then(|manifest| manifest.text(3)).filter(|version| !version.is_empty());
    let version = version.ok_or_else(|| "missing version in dbdcx manifest".to_owned())?;
    let functions = manifest.and_then(|manifest| manifest.tables(6));
    let functions: Option<Vec<ExtensionFunction>> =
        functions.and_then(|functions| functions.map(|function| read_function(function?)).collect());
    let functions = functions.filter(|functions| !functions.is_empty());
    let functions = functions.ok_or_else(|| "missing functions in dbdcx manifest".to_owned())?;
    Ok(ExtensionIdentity { name: name.to_owned(), version: version.to_owned(), functions })
}

/// The `FunctionDeclaration` of a manifest, none without a name. The rest only describes the function for the user, so
/// what can't be read is left out.
fn read_function(function: ManifestTable) -> Option<ExtensionFunction> {
    let text = |table: ManifestTable, field| table.text(field).unwrap_or_default().to_owned();
    let parameters = function.tables(3).into_iter().flatten().flatten();
    Some(ExtensionFunction {
        name: function.text(0)?.to_owned(),
        description: text(function, 2),
        parameters: parameters
            .map(|parameter| ExtensionParameter {
                name: text(parameter, 0),
                data_type: match parameter.byte(1) {
                    0 => sql_type_of_stream(parameter.bytes(2)),
                    1 => "table".to_owned(),
                    2 => "schema".to_owned(),
                    3 => "table reference".to_owned(),
                    4 => "external source".to_owned(),
                    _ => UNKNOWN_TYPE.to_owned(),
                },
                optional: parameter.byte(3) != 0,
                description: text(parameter, 4),
            })
            .collect(),
        returns: match function.byte(1) {
            1 => "table".to_owned(),
            _ => sql_type_of_stream(function.bytes(4)),
        },
    })
}

/// The SQL type of a parameter or a result, the one field of a schema-only Arrow IPC stream
fn sql_type_of_stream(stream: Option<&[u8]>) -> String {
    let schema = stream.and_then(|stream| StreamReader::try_new(stream, None).ok()).map(|reader| reader.schema());
    schema
        .as_deref()
        .and_then(|schema| schema.fields().first())
        .map_or(UNKNOWN_TYPE.to_owned(), |field| sql_type(field))
}

/// The SQL type of a field of the contract of dbdcx (functions contract, Types And Values)
fn sql_type(field: &Field) -> String {
    let metadata = |key: &str| field.metadata().get(key).map(String::as_str);
    let length = metadata("dbdcx:max_string_length").map(|length| format!("({length})")).unwrap_or_default();
    let name = match (field.data_type(), metadata("dbdcx:type")) {
        (DataType::Utf8, Some("JSON")) => "json",
        (DataType::Utf8, Some("Char1")) => "\"char\"",
        (DataType::Utf8, Some("Char")) => return format!("char{length}"),
        (DataType::Utf8, _) => return format!("varchar{length}"),
        (DataType::Binary, Some("Geography")) => "geography",
        (DataType::Binary, _) => "bytea",
        (DataType::Decimal128(precision, scale), Some("BigNumeric")) => {
            return format!("bignumeric({precision}, {scale})")
        }
        (DataType::Decimal128(precision, scale), _) => return format!("numeric({precision}, {scale})"),
        (DataType::Boolean, _) => "boolean",
        (DataType::Int16, _) => "smallint",
        (DataType::Int32, _) => "integer",
        (DataType::Int64, _) => "bigint",
        (DataType::UInt32, _) => "oid",
        (DataType::Float32, _) => "real",
        (DataType::Float64, _) => "double precision",
        (DataType::Date64, _) => "date",
        (DataType::Time64(_), _) => "time",
        (DataType::Timestamp(_, None), _) => "timestamp",
        (DataType::Timestamp(_, Some(_)), _) => "timestamptz",
        (DataType::Interval(_), _) => "interval",
        (DataType::List(element), _) => return format!("{}[]", sql_type(element)),
        _ => UNKNOWN_TYPE,
    };
    name.to_owned()
}

/// An unsigned LEB128 number of 32 bits and the bytes after it
fn read_leb(bytes: &[u8]) -> Option<(usize, &[u8])> {
    let mut value = 0u64;
    for (i, byte) in bytes.iter().take(5).enumerate() {
        value |= u64::from(byte & 0x7f) << (7 * i);
        if byte & 0x80 == 0 {
            let value = u32::try_from(value).ok()?;
            return Some((value as usize, bytes.get(i + 1..)?));
        }
    }
    None
}

/// The manifest of a component, the FlatBuffer `Manifest` of `runtime.fbs` of the contract of dbdcx
fn manifest_section(bytes: &[u8]) -> Option<&[u8]> {
    // The first section is a custom section (id 0)
    let section = bytes.strip_prefix(COMPONENT_HEADER)?.strip_prefix(&[0])?;
    let (size, rest) = read_leb(section)?;
    let (name_size, rest) = read_leb(rest.get(..size)?)?;
    let (name, manifest) = rest.split_at_checked(name_size)?;
    (name == MANIFEST_SECTION).then_some(manifest)
}

fn read_u32(buffer: &[u8], offset: usize) -> Option<usize> {
    let bytes = buffer.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_le_bytes(bytes.try_into().ok()?) as usize)
}

fn read_u16(buffer: &[u8], offset: usize) -> Option<usize> {
    let bytes = buffer.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_le_bytes(bytes.try_into().ok()?) as usize)
}

/// A table of a FlatBuffer, every offset is checked. The shell reads a few fields of the manifest, the engine reads the
/// others.
#[derive(Clone, Copy)]
struct ManifestTable<'a> {
    buffer: &'a [u8],
    position: usize,
}

impl<'a> ManifestTable<'a> {
    fn root(buffer: &'a [u8]) -> Option<Self> {
        Some(Self { buffer, position: read_u32(buffer, 0)? })
    }

    /// The position of a field, none if the table doesn't have it
    fn field(self, field: usize) -> Option<usize> {
        let Self { buffer, position } = self;
        // The offset of the vtable is signed, it may precede or follow the table
        let vtable = read_u32(buffer, position)? as u32 as i32;
        let vtable = usize::try_from(i64::try_from(position).ok()? - i64::from(vtable)).ok()?;
        let entry = 4 + 2 * field;
        if entry >= read_u16(buffer, vtable)? {
            return None;
        }
        let offset = read_u16(buffer, vtable.checked_add(entry)?).filter(|offset| *offset != 0)?;
        position.checked_add(offset)
    }

    /// The position of the text or the vector that a field refers to
    fn target(self, field: usize) -> Option<usize> {
        let field = self.field(field)?;
        field.checked_add(read_u32(self.buffer, field)?)
    }

    /// A field of one byte, an enum or a bool: 0 is the default, which a table doesn't write
    fn byte(self, field: usize) -> u8 {
        self.field(field).and_then(|field| self.buffer.get(field)).copied().unwrap_or(0)
    }

    fn bytes(self, field: usize) -> Option<&'a [u8]> {
        let vector = self.target(field)?;
        let start = vector.checked_add(4)?;
        let end = start.checked_add(read_u32(self.buffer, vector)?)?;
        self.buffer.get(start..end)
    }

    fn text(self, field: usize) -> Option<&'a str> {
        std::str::from_utf8(self.bytes(field)?).ok()
    }

    /// The tables of a vector, none for an entry outside of the buffer
    fn tables(self, field: usize) -> Option<impl Iterator<Item = Option<Self>>> {
        let Self { buffer, .. } = self;
        let vector = self.target(field)?;
        let entries = (0..read_u32(buffer, vector)?).map(move |i| {
            let entry = vector.checked_add(4 + 4 * i)?;
            Some(Self { buffer, position: entry.checked_add(read_u32(buffer, entry)?)? })
        });
        Some(entries)
    }
}
