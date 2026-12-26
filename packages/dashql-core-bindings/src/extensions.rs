//! The wasm-bindgen API of the command `\extension` of the shell (`dashql_core_shell::extensions`). What crosses are
//! plain JS objects: the source of an install goes to the host, which hands the part of it that a call needs back.

use dashql_core_runtime::connections::{FunctionDescription, ParameterDescription};
use dashql_core_shell::extensions as shell;
use serde::{Deserialize, Serialize};
use tsify::{Ts, Tsify};
use wasm_bindgen::prelude::*;

use crate::views::{from_js, to_js};

fn js_error(error: String) -> JsError {
    JsError::new(&error)
}

/// The builds of an extension: those of its releases, or those of the branch main of its repository
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionChannel {
    Release,
    Main,
}

/// The directory of an extension with the index of its builds
#[derive(Clone, Debug, Serialize, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
#[tsify(missing_as_null)]
pub struct ExtensionDirectory {
    /// The name of the extension
    pub name: String,
    pub channel: ExtensionChannel,
    /// The URL of the directory, it ends with a slash
    pub url: String,
    /// The index of the builds, a Parquet file
    pub index_url: String,
    /// The list of the extensions of the registry, null for a directory that the user names
    pub list_url: Option<String>,
}

/// A Wasm component to download, with what is known about it before
#[derive(Clone, Debug, Serialize, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
#[tsify(missing_as_null)]
pub struct ExtensionArtifact {
    pub url: String,
    /// The SHA-256 that the file must have
    pub sha256: Option<String>,
    /// The size that the file must have, only the builds of an index have one
    pub size: Option<f64>,
}

/// Where an install takes an extension from
#[derive(Clone, Debug, Serialize, Tsify)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[tsify(missing_as_null)]
pub enum ExtensionSource {
    /// A build of the index of a directory
    Directory {
        directory: ExtensionDirectory,
    },
    Url {
        artifact: ExtensionArtifact,
    },
    /// The absolute path of a file that the shell mounted
    File {
        path: String,
    },
}

/// What the arguments of the command ask for
#[derive(Clone, Debug, Serialize, Tsify)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[tsify(missing_as_null)]
pub enum ExtensionCommand {
    List,
    Install {
        source: ExtensionSource,
        /// The origins that the functions of the extension may send HTTP requests to, `*` by default
        allowed_origins: Vec<String>,
    },
    Drop {
        name: String,
    },
}

/// A row of the index of an extension
#[derive(Clone, Debug, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
#[tsify(missing_as_null)]
pub struct ExtensionIndexRow {
    pub version: Option<String>,
    pub commit: Option<String>,
    pub file: Option<String>,
    pub sha256: Option<String>,
    pub size: Option<f64>,
}

/// What the manifest of a component says about the extension
#[derive(Clone, Debug, Serialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionIdentity {
    pub name: String,
    pub version: String,
    /// Its functions, at least one
    pub functions: Vec<ExtensionFunction>,
}

/// A function as the manifest of an extension declares it
#[derive(Clone, Debug, Serialize, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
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
#[derive(Clone, Debug, Serialize, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionParameter {
    pub name: String,
    /// The SQL type, or what a parameter takes that is no value, e.g. `external source`
    pub data_type: String,
    /// May a call leave it out?
    pub optional: bool,
    /// What the parameter means, empty without a description
    pub description: String,
}

impl From<shell::ExtensionFunction> for ExtensionFunction {
    fn from(function: shell::ExtensionFunction) -> Self {
        let shell::ExtensionFunction { name, description, parameters, returns } = function;
        let parameters = parameters
            .into_iter()
            .map(|shell::ExtensionParameter { name, data_type, optional, description }| ExtensionParameter {
                name,
                data_type,
                optional,
                description,
            })
            .collect();
        Self { name, description, parameters, returns }
    }
}

impl From<ExtensionFunction> for FunctionDescription {
    fn from(function: ExtensionFunction) -> Self {
        let ExtensionFunction { name, description, parameters, returns } = function;
        let parameters = parameters
            .into_iter()
            .map(|ExtensionParameter { name, data_type, optional, description }| ParameterDescription {
                name,
                data_type,
                optional,
                description,
            })
            .collect();
        Self { name, description, parameters, returns }
    }
}

impl From<shell::ExtensionChannel> for ExtensionChannel {
    fn from(channel: shell::ExtensionChannel) -> Self {
        match channel {
            shell::ExtensionChannel::Release => Self::Release,
            shell::ExtensionChannel::Main => Self::Main,
        }
    }
}

impl From<ExtensionChannel> for shell::ExtensionChannel {
    fn from(channel: ExtensionChannel) -> Self {
        match channel {
            ExtensionChannel::Release => Self::Release,
            ExtensionChannel::Main => Self::Main,
        }
    }
}

impl From<shell::ExtensionDirectory> for ExtensionDirectory {
    fn from(directory: shell::ExtensionDirectory) -> Self {
        let shell::ExtensionDirectory { name, channel, url, index_url, list_url } = directory;
        Self { name, channel: channel.into(), url, index_url, list_url }
    }
}

impl From<ExtensionDirectory> for shell::ExtensionDirectory {
    fn from(directory: ExtensionDirectory) -> Self {
        let ExtensionDirectory { name, channel, url, index_url, list_url } = directory;
        Self { name, channel: channel.into(), url, index_url, list_url }
    }
}

impl From<shell::ExtensionArtifact> for ExtensionArtifact {
    fn from(artifact: shell::ExtensionArtifact) -> Self {
        let shell::ExtensionArtifact { url, sha256, size } = artifact;
        Self { url, sha256, size: size.map(|size| size as f64) }
    }
}

impl From<ExtensionArtifact> for shell::ExtensionArtifact {
    fn from(artifact: ExtensionArtifact) -> Self {
        let ExtensionArtifact { url, sha256, size } = artifact;
        Self { url, sha256, size: size.map(|size| size as u64) }
    }
}

impl From<shell::ExtensionCommand> for ExtensionCommand {
    fn from(command: shell::ExtensionCommand) -> Self {
        match command {
            shell::ExtensionCommand::List => Self::List,
            shell::ExtensionCommand::Drop(name) => Self::Drop { name },
            shell::ExtensionCommand::Install { source, allowed_origins } => Self::Install {
                allowed_origins,
                source: match source {
                    shell::ExtensionSource::Directory(directory) => {
                        ExtensionSource::Directory { directory: directory.into() }
                    }
                    shell::ExtensionSource::Url(artifact) => ExtensionSource::Url { artifact: artifact.into() },
                    shell::ExtensionSource::File(path) => ExtensionSource::File { path },
                },
            },
        }
    }
}

impl From<ExtensionIndexRow> for shell::ExtensionIndexRow {
    fn from(row: ExtensionIndexRow) -> Self {
        Self {
            version: row.version.unwrap_or_default(),
            commit: row.commit.unwrap_or_default(),
            file: row.file.unwrap_or_default(),
            sha256: row.sha256.unwrap_or_default(),
            size: row.size.unwrap_or_default(),
        }
    }
}

/// The rules of the command `\extension`
#[wasm_bindgen]
pub struct Extensions;

#[wasm_bindgen]
impl Extensions {
    /// What the arguments of the command ask for, throws the answer to arguments that it doesn't take
    #[wasm_bindgen(js_name = parseCommand)]
    pub fn parse_command(args: Vec<String>) -> Result<Ts<ExtensionCommand>, JsError> {
        to_js(&shell::parse_extension_command(&args).map_err(js_error)?.into())
    }

    /// The query of the builds in the index of a directory, for the index mounted at a path. Its rows go to
    /// `selectBuild`.
    #[wasm_bindgen(js_name = indexQuery)]
    pub fn index_query(directory: Ts<ExtensionDirectory>, path: &str) -> Result<String, JsError> {
        Ok(shell::ExtensionDirectory::from(from_js(&directory)?).index_query(path))
    }

    /// The query of the extension in the list of its registry, for the list mounted at a path, no row if the registry
    /// doesn't know it
    #[wasm_bindgen(js_name = listQuery)]
    pub fn list_query(directory: Ts<ExtensionDirectory>, path: &str) -> Result<String, JsError> {
        Ok(shell::ExtensionDirectory::from(from_js(&directory)?).list_query(path))
    }

    /// The build of a directory to install, of the rows of the query of its index
    #[wasm_bindgen(js_name = selectBuild)]
    pub fn select_build(
        directory: Ts<ExtensionDirectory>,
        rows: Vec<Ts<ExtensionIndexRow>>,
    ) -> Result<Ts<ExtensionArtifact>, JsError> {
        let rows = rows.iter().map(|row| from_js(row).map(Into::into)).collect::<Result<Vec<_>, JsError>>()?;
        let directory = shell::ExtensionDirectory::from(from_js(&directory)?);
        to_js(&directory.select_build(&rows).map_err(js_error)?.into())
    }

    /// Check the file of an extension against what is known about it, nothing for a local file, and read who it is.
    /// `sha256` is the digest of the bytes in lowercase hexadecimal digits.
    pub fn identify(
        expected: Option<Ts<ExtensionArtifact>>,
        sha256: &str,
        bytes: &[u8],
    ) -> Result<Ts<ExtensionIdentity>, JsError> {
        let expected = expected.as_ref().map(from_js).transpose()?.map(Into::into);
        let shell::ExtensionIdentity { name, version, functions } =
            shell::identify_extension(expected.as_ref(), sha256, bytes).map_err(js_error)?;
        to_js(&ExtensionIdentity { name, version, functions: functions.into_iter().map(Into::into).collect() })
    }
}
