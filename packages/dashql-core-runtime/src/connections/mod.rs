//! The state of a connection and the actions on it.
//!
//! A connection owns its catalog, the catalog entry of the relations that the catalog loader publishes and the script
//! with the functions of the connection. Its setup runs in the host and reports its events (`SetupEvent`). An action changes the
//! connection in place and returns what the host does afterwards, e.g. cancelling the running catalog updates of a
//! connection that is reset. The host does it before anything else runs, a pending publication into the catalog then
//! fails before it publishes into the cleared catalog.
//!
//! The query executions of a connection and the query actions are the history of `crate::query`, the
//! binding of the core module holds both and clears the history of a connection that stopped.

pub mod authentication;
mod catalog_updates;
pub mod connector;
mod details;
pub mod label;
pub mod open_setup;
mod params;
pub mod registry;
pub mod relation;
mod setup;
pub mod sharing;

use std::cell::RefCell;
use std::rc::Rc;

use dashql_buffers::analyzer::QualifiedTableNameT;
use dashql_core::capabilities::Capabilities;
use dashql_core::catalog::{Catalog, CatalogEntryId};
use dashql_core::error::{Error, Result};
use dashql_core::script::Script;

pub use catalog_updates::{
    merge_relation_names, read_relation_name, CatalogRefreshRequest, CatalogUpdateScope, CatalogUpdateTask,
    CatalogUpdateTaskStatus, CatalogUpdates, FunctionDescription, ParameterDescription, RelationName,
    MAX_TOUCHED_ATTEMPTS, SUPERSEDED_MESSAGE,
};
pub use details::{
    CatalogNameDefaults, ChannelId, ConnectionChannel, ConnectionDetails, DetailedError, OAuthPkceChallenge, Timestamp,
};
pub(crate) use params::object;
pub use params::{
    string_field, trino_session_defaults, ConnectionParams, ConnectorType, JsonObject, TrinoSessionDefaults,
    CONNECTOR_TYPES, DEFAULT_DATABASE_NAME, HYPER_CLOUD_DEFAULT_DATABASE_NAME, HYPER_DEFAULT_SCHEMA,
    SALESFORCE_CATALOG_DATABASE, SALESFORCE_CATALOG_SCHEMA,
};
pub use setup::{ConnectionHealth, ConnectionStatus, SetupEvent};

use crate::catalog_loader::sql::function_script_header;
use crate::handles::HandleEffect;
use crate::http::CancellationToken;
pub use crate::workbook::CatalogHandle;
use crate::workbook::{new_catalog, next_revision, ScriptConnection, ScriptConnectionProfile};
use dashql_buffers::formatting::FormattingDialect;

/// An action on a connection
#[derive(Debug, Clone, PartialEq)]
pub enum ConnectionAction {
    /// Set the draft of the params, the local settings of the form. Params of another connector are ignored.
    SetDraft(ConnectionParams),
    /// Drop the draft and the error of the last setup. A connecting connection keeps them.
    DiscardDraft,
    /// The params were saved, they become the params of the connection. The draft is dropped unless it changed while
    /// saving.
    CommitParams(ConnectionParams),
    /// Rename the connection, a blank name removes the name
    Rename(String),
    /// Stop the connection and drop its catalog. The registry refuses to delete connections that workbooks use.
    Delete,
    /// Stop the connection and clear its catalog
    Reset,
    /// Switch a connection that was never configured to another connector
    SwitchConnectorType(ConnectorType),

    /// Executed statements touched relations, the catalog loader asks the connection about them
    RelationsTouched(Vec<QualifiedTableNameT>),
    /// The functions of the connection changed, e.g. an extension installed some, the catalog loader reads them. The
    /// host describes all functions that it created and that are still there.
    FunctionsTouched(Vec<FunctionDescription>),
    /// A refresh of the catalog is requested, the catalog loader runs it once the connection is online. A forced one
    /// supersedes the running update, another one runs only if nothing describes the connection.
    RefreshCatalog { force: bool },
    /// A catalog update started
    UpdateCatalog(CatalogUpdateTask),
    /// A catalog update finished: it succeeded, partially succeeded (some databases failed), failed or was cancelled.
    CatalogUpdateFinished { task_id: u32, status: CatalogUpdateTaskStatus },

    /// An event of the setup with a token (`begin_setup`). An event of a setup that a later one, a reset or a delete
    /// replaced changes nothing, the channel of a ready one is closed.
    Setup { token: CancellationToken, event: SetupEvent },

    /// The refresh of a token of the channel failed: the connection that is online fails with the error, its channel
    /// stays until the user sets it up again. A refresh on a channel that the connection no longer has changes nothing.
    TokenRefreshFailed { channel: ConnectionChannel, error: DetailedError },
}

impl ConnectionAction {
    /// The channel of the host that a setup hands to the connection, none for other actions and for the channels that
    /// the connection speaks itself
    pub fn ready_channel(&self) -> Option<ChannelId> {
        match self {
            ConnectionAction::Setup { event: SetupEvent::ChannelReady(channel), .. } => channel.host_handle(),
            _ => None,
        }
    }
}

/// What an action did
#[derive(Debug, Default)]
pub struct ConnectionOutcome {
    /// Did the action change the connection?
    pub changed: bool,
    /// The channels of the host that the connection owned, the host closes them
    pub effects: Vec<HandleEffect>,
    /// Was the connection reset or deleted? Its queries stop, the holder of the history clears it.
    pub stopped: bool,
    /// The setup that ran when the connection stopped, the host cancels it
    pub cancelled_setup: Option<CancellationToken>,
    /// The catalog update that the host cancels, with the reason: the connection stopped or a forced refresh
    /// supersedes it
    pub cancelled_update: Option<(u32, &'static str)>,
}

/// The optional properties of a new connection
#[derive(Debug, Clone, Default)]
pub struct ConnectionStateOptions {
    /// Does the connection belong to a committed workbook or was it connected once?
    pub active: bool,
    /// The params, those of the details by default
    pub params: Option<ConnectionParams>,
    /// The draft of the params
    pub params_draft: Option<ConnectionParams>,
    /// The extensions of SQL that the scripts on the connection may use, `RuntimeSettings::capabilities`
    pub capabilities: Capabilities,
}

/// The state of a connection
pub struct ConnectionState {
    /// The id of the connection
    connection_id: String,
    /// Does the connection belong to a committed workbook or was it online once? Only an active connection saves its
    /// catalog.
    active: bool,
    /// How far the setup got
    status: ConnectionStatus,
    /// The name the user gave the connection, the label falls back to the connector without it
    name: Option<String>,
    /// The details of the setup, they name the connector
    details: ConnectionDetails,
    /// The params of the last successful setup, the initial ones until then
    params: ConnectionParams,
    /// The local settings of the form, independent of the channel
    params_draft: Option<ConnectionParams>,
    /// The draft that the running setup uses, it goes once the setup succeeded
    setup_draft: Option<ConnectionParams>,
    /// The catalog
    catalog: CatalogHandle,
    /// What the scripts on the connection read of it, shared with all of them and updated in place
    script_connection: Rc<ScriptConnection>,
    /// The catalog updates
    catalog_updates: CatalogUpdates,
    /// The catalog entry of the relations of the connection
    relation_entry_id: CatalogEntryId,
    /// The script with the functions of the connection, none once the connection is deleted
    function_script: Option<Script>,
    /// The revision of the connection, it changes with every change
    revision: u64,
    /// The setup that runs by its token, the connection takes no events of another one
    setup: Option<CancellationToken>,
}

impl ConnectionState {
    /// A connection with an empty catalog of the runtime (`workbook::new_catalog`)
    pub fn new(
        connection_id: &str,
        details: ConnectionDetails,
        options: ConnectionStateOptions,
        now: Timestamp,
    ) -> Self {
        Self::with_catalog(connection_id, details, options, now, new_catalog())
    }

    /// A connection with an empty catalog of the caller, e.g. one that a restore filled. Scripts publish into it, the
    /// caller creates it with `workbook::new_catalog`.
    pub fn with_catalog(
        connection_id: &str,
        details: ConnectionDetails,
        options: ConnectionStateOptions,
        now: Timestamp,
        mut catalog: Catalog,
    ) -> Self {
        catalog.set_capabilities(options.capabilities);
        let relation_entry_id = catalog.allocate_entry_id();
        let mut function_script = Script::new(&catalog);
        function_script.replace_text(&function_script_header("-", now));
        // Details without setup params fall back to the params of a new connection of the connector
        let params = options
            .params
            .or_else(|| details.connection_params())
            .unwrap_or_else(|| ConnectionParams::default_for(details.connector));
        let catalog = Rc::new(RefCell::new(catalog));
        let profile = Self::profile_of(details.connector, &details, &params);
        let script_connection = Rc::new(ScriptConnection::new(connection_id, catalog.clone(), profile));
        let mut state = Self {
            connection_id: connection_id.to_string(),
            active: options.active,
            status: ConnectionStatus::NotStarted,
            name: None,
            details,
            params,
            params_draft: options.params_draft,
            setup_draft: None,
            catalog,
            script_connection,
            catalog_updates: CatalogUpdates::default(),
            relation_entry_id,
            function_script: Some(function_script),
            revision: 0,
            setup: None,
        };
        state.refresh_script_connection();
        state
    }

    /// What the scripts read of a connection
    fn profile_of(
        connector: ConnectorType,
        details: &ConnectionDetails,
        params: &ConnectionParams,
    ) -> ScriptConnectionProfile {
        let defaults = details.catalog_name_defaults();
        ScriptConnectionProfile {
            dialect: if connector == ConnectorType::Trino {
                FormattingDialect::TRINO
            } else {
                FormattingDialect::HYPER
            },
            local: false,
            params: Some(params.clone()),
            default_database: defaults.database_name,
            default_schema: defaults.schema_name,
        }
    }

    /// Bring the profile that the scripts share up to date with the connection
    fn refresh_script_connection(&mut self) {
        let mut profile = Self::profile_of(self.connector_type(), &self.details, &self.params);
        profile.local = label::is_hyper_wasm_connection(self);
        self.script_connection.update(profile);
    }

    /// The connection of the scripts on the connection, with its catalog. Every script on the connection shares it,
    /// a change of the connection reaches all of them.
    pub fn script_connection(&self) -> &Rc<ScriptConnection> {
        &self.script_connection
    }

    /// A connection with params
    pub fn from_params(connection_id: &str, params: ConnectionParams, now: Timestamp) -> Self {
        let details = ConnectionDetails::new(&params);
        Self::new(connection_id, details, ConnectionStateOptions { params: Some(params), ..Default::default() }, now)
    }

    pub fn connection_id(&self) -> &str {
        &self.connection_id
    }
    pub fn active(&self) -> bool {
        self.active
    }
    pub fn status(&self) -> ConnectionStatus {
        self.status
    }
    pub fn connector_type(&self) -> ConnectorType {
        self.details.connector
    }
    pub fn name(&self) -> Option<&str> {
        self.name.as_deref()
    }
    pub fn details(&self) -> &ConnectionDetails {
        &self.details
    }
    pub fn params(&self) -> &ConnectionParams {
        &self.params
    }
    pub fn params_draft(&self) -> Option<&ConnectionParams> {
        self.params_draft.as_ref()
    }
    pub fn catalog(&self) -> &CatalogHandle {
        &self.catalog
    }
    pub fn catalog_updates(&self) -> &CatalogUpdates {
        &self.catalog_updates
    }
    /// Can the user refresh the catalog? An online connection without a running full refresh.
    pub fn can_refresh_catalog(&self) -> bool {
        self.health() == ConnectionHealth::Online && !self.catalog_updates.is_refresh_running()
    }
    pub fn relation_entry_id(&self) -> CatalogEntryId {
        self.relation_entry_id
    }
    pub fn function_script(&self) -> Option<&Script> {
        self.function_script.as_ref()
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    /// The setup that runs
    pub fn setup(&self) -> Option<&CancellationToken> {
        self.setup.as_ref()
    }

    /// Begin a setup, its events carry its token (`ConnectionAction::Setup`). Returns the setup that it replaces, the
    /// caller cancels it.
    pub fn begin_setup(&mut self, token: CancellationToken) -> Option<CancellationToken> {
        self.setup.replace(token)
    }

    /// A setup ended, a later one that replaced it goes on
    pub fn end_setup(&mut self, token: &CancellationToken) {
        if self.setup.as_ref() == Some(token) {
            self.setup = None;
        }
    }

    /// Apply an action that happened at a time. A failed action leaves the connection unchanged.
    pub fn apply(&mut self, action: ConnectionAction, now: Timestamp) -> Result<ConnectionOutcome> {
        let mut outcome = ConnectionOutcome::default();
        match action {
            ConnectionAction::SetDraft(draft) => {
                if draft.connector == self.connector_type() && self.params_draft.as_ref() != Some(&draft) {
                    self.params_draft = Some(draft);
                    outcome.changed = true;
                }
            }
            ConnectionAction::CommitParams(params) => {
                let params = params.without_draft_rows();
                let draft_saved = self.params_draft.as_ref().is_none_or(|draft| draft.without_draft_rows() == params);
                // Committing the params again changes nothing, unless it settles the draft
                let settles_draft = self.params_draft.is_some() && draft_saved;
                if self.params != params || settles_draft {
                    self.params = params;
                    if draft_saved {
                        self.params_draft = None;
                    }
                    outcome.changed = true;
                }
            }
            ConnectionAction::Rename(name) => {
                let name = Some(name.trim().to_string()).filter(|name| !name.is_empty());
                if name != self.name {
                    self.name = name;
                    outcome.changed = true;
                }
            }
            ConnectionAction::DiscardDraft => {
                if self.health() != ConnectionHealth::Connecting {
                    let dropped = self.params_draft.take().is_some();
                    outcome.changed = self.details.error.take().is_some() || dropped;
                }
            }
            ConnectionAction::SwitchConnectorType(connector) => {
                // Only a connection that was never configured switches
                let configured = self.status != ConnectionStatus::NotStarted
                    || self.active
                    || self.params_draft.is_some()
                    || self.setup.is_some();
                if !configured && connector != self.connector_type() {
                    details::replace_channel(&mut self.details.channel, None, &mut outcome.effects);
                    self.details = ConnectionDetails::default_for(connector);
                    self.params = ConnectionParams::default_for(connector);
                    self.params_draft = None;
                    outcome.changed = true;
                }
            }
            ConnectionAction::Reset => {
                let catalog = self.catalog.clone();
                let mut catalog =
                    catalog.try_borrow_mut().map_err(|_| Error::invalid_argument("the catalog is in use"))?;
                // Pending publishers are stopped before the catalog is cleared
                self.stop("Connection was reset", &mut outcome);
                catalog.clear();
                outcome.changed = true;
            }
            ConnectionAction::Delete => {
                let catalog = self.catalog.clone();
                let mut catalog =
                    catalog.try_borrow_mut().map_err(|_| Error::invalid_argument("the catalog is in use"))?;
                self.stop("Connection was deleted", &mut outcome);
                // The descriptors may have been dropped already, that is no error
                let _ = catalog.drop_descriptor(self.relation_entry_id);
                if let Some(script) = self.function_script.take() {
                    let _ = catalog.drop_descriptor(script.catalog_entry_id());
                }
                // Other holders of the catalog see it empty, it drops with the last of them
                catalog.clear();
                outcome.changed = true;
            }
            ConnectionAction::RelationsTouched(names) => {
                // A name without a database needs one, without a default the statement can't have touched anything
                let defaults = self.details.catalog_name_defaults();
                let relations: Vec<RelationName> = names
                    .iter()
                    .map(|name| read_relation_name(name, &defaults.database_name))
                    .filter(|relation| !relation.database_name.is_empty())
                    .collect();
                outcome.changed = self.catalog_updates.touch(&relations);
            }
            ConnectionAction::FunctionsTouched(described) => {
                outcome.changed = self.catalog_updates.touch_functions(described);
            }
            ConnectionAction::RefreshCatalog { force } => {
                let request = if force { CatalogRefreshRequest::Forced } else { CatalogRefreshRequest::Missing };
                self.catalog_updates.request(request);
                self.supersede_update(&mut outcome);
            }
            ConnectionAction::UpdateCatalog(task) => {
                self.catalog_updates.start(task);
                outcome.changed = true;
            }
            ConnectionAction::CatalogUpdateFinished { task_id, status } => {
                outcome.changed = self.catalog_updates.finish(task_id, status, now);
            }
            ConnectionAction::Setup { token, event } if self.setup.as_ref() == Some(&token) => {
                self.apply_setup(event, &mut outcome);
            }
            action @ ConnectionAction::Setup { .. } => {
                // An event of a setup that was replaced, e.g. the failure of a setup that a newer one cancelled. The
                // channel of the host that it made ready belongs to no connection, it is closed.
                outcome.effects.extend(action.ready_channel().map(|handle| HandleEffect::Close { handle }));
            }
            ConnectionAction::TokenRefreshFailed { channel, error } => {
                // A refresh that ends after the connection went offline or got a new channel changes nothing
                if self.details.channel.as_ref() == Some(&channel) && self.health() == ConnectionHealth::Online {
                    self.status = ConnectionStatus::AuthFailed;
                    self.details.error = Some(error);
                    outcome.changed = true;
                }
            }
        }
        if outcome.changed {
            self.revision = next_revision();
            self.refresh_script_connection();
        }
        Ok(outcome)
    }

    /// Restore the state of the catalog updates that the files of a restored catalog hold: whether the catalog
    /// was loaded and the relations that no update answered yet
    pub fn restore_catalog_updates(&mut self, loaded_once: Option<bool>, touched_relations: Option<Vec<RelationName>>) {
        if let Some(loaded_once) = loaded_once {
            self.catalog_updates.loaded_once = loaded_once;
        }
        if let Some(touched_relations) = touched_relations {
            self.catalog_updates.touched_relations = touched_relations;
        }
        self.revision = next_revision();
    }

    /// Replace the text of the script with the functions of the connection, the catalog loader publishes its
    /// descriptor. A deleted connection has no script.
    pub fn replace_function_script_text(&mut self, text: &str) -> Result<()> {
        let script =
            self.function_script.as_mut().ok_or_else(|| Error::invalid_argument("the connection was deleted"))?;
        script.replace_text(text);
        Ok(())
    }

    /// A forced refresh of a connection that is online cancels the running update and starts once it ended
    fn supersede_update(&self, outcome: &mut ConnectionOutcome) {
        let updates = &self.catalog_updates;
        if self.health() == ConnectionHealth::Online && updates.requested == Some(CatalogRefreshRequest::Forced) {
            outcome.cancelled_update = updates.running.as_ref().map(|task| (task.task_id, SUPERSEDED_MESSAGE));
        }
    }

    /// Stop a connection that is reset or deleted: cancel the setup, the catalog updates and the queries, close the
    /// channel.
    fn stop(&mut self, reason: &'static str, outcome: &mut ConnectionOutcome) {
        outcome.stopped = true;
        outcome.cancelled_setup = self.setup.take();
        let updates = std::mem::take(&mut self.catalog_updates);
        outcome.cancelled_update = updates.running.map(|task| (task.task_id, reason));
        self.status = ConnectionStatus::NotStarted;
        self.details.reset(&mut outcome.effects);
    }
}
