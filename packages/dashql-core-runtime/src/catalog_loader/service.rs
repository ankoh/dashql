//! The catalog loader on a host: it starts the updates that the connections ask for and runs them.
//!
//! The host tells the loader that its connections changed (`look_later`). The loader then asks every connection of the
//! host for its next update (`next_update`) and runs it as a task: its metadata queries go through the query executor of
//! the host (`CatalogLoaderHost::run_query`), the Data Cloud metadata of a Salesforce connection over `HttpHost::fetch`,
//! and what the update read is published into the catalog of the connection. The host applies the start and the end of
//! an update to the connection through its registry (`update_started`, `update_finished`) and cancels the update that
//! the connection drops (`cancel`), e.g. when it is reset or when a forced refresh supersedes the update.

use std::cell::RefCell;
use std::collections::HashMap;
use std::convert::Infallible;
use std::future::Future;
use std::pin::pin;
use std::rc::Rc;

use arrow_array::RecordBatch;
use futures_util::future::{join_all, select, Either, LocalBoxFuture};

use super::{
    next_update, CatalogLoadError, CatalogQuery, CatalogUpdate, CatalogUpdateHost, CatalogUpdateOutcome, NextUpdate,
    QueryAnswer, STALE_MESSAGE,
};
use crate::connections::registry::RegisteredConnection;
use crate::connections::{CatalogUpdateScope, CatalogUpdateTask, CatalogUpdateTaskStatus, ConnectionChannel};
use crate::host::signal::Notify;
use crate::host::{timeout, HostError, LogLevel};
use crate::http::{CancellationToken, HttpHost, HttpRequest, HttpResponse};
use crate::workbook::CatalogHandle;

/// The target of the log messages of the loader
pub const LOG_TARGET: &str = "catalog_loader";

/// The batches of the result of a metadata query
pub type QueryBatches = Vec<RecordBatch>;

/// What the catalog loader asks of the host
pub trait CatalogLoaderHost: HttpHost {
    /// The connections of the host by their ids
    fn connections(&self) -> Vec<(String, RegisteredConnection)>;
    /// An update started, the host applies it to its connection (`ConnectionAction::UpdateCatalog`)
    fn update_started(&self, connection_id: &str, task: &CatalogUpdateTask);
    /// An update ended. The host applies the action of the outcome to the connection
    /// (`CatalogUpdateOutcome::connection_action`) and analyzes the scripts of the connection again if the outcome
    /// announces the new catalog.
    fn update_finished(&self, connection_id: &str, task_id: u32, outcome: &CatalogUpdateOutcome);
    /// Run a metadata query of an update on its connection through the query executor. Returns the batches of the
    /// result, an empty result has none. A failed query fails, a cancellation of the token stops it.
    fn run_query(
        &self,
        connection_id: &str,
        query: &CatalogQuery,
        cancellation: &CancellationToken,
    ) -> impl Future<Output = Result<QueryBatches, HostError>> + 'static;
    /// The loader changed the state of a connection outside of an action, the text of its function script
    fn connection_changed(&self, connection_id: &str);
}

/// A running update
struct Task {
    /// Cancelled by `cancel`
    token: CancellationToken,
    /// Why it was cancelled
    reason: Option<String>,
}

struct LoaderState {
    /// The running updates by their task ids
    tasks: HashMap<u32, Task>,
    /// The id of the last update
    last_task_id: u32,
    /// Is the loader asked to look at the connections?
    requested: bool,
    stopped: bool,
    /// Does the task that looks at the connections run?
    looping: bool,
}

/// The catalog loader of the connections of a host
pub struct CatalogLoader<H: CatalogLoaderHost> {
    host: Rc<H>,
    state: Rc<RefCell<LoaderState>>,
    /// The loader is asked to look at the connections or stopped
    changed: Rc<Notify>,
}

impl<H: CatalogLoaderHost> Clone for CatalogLoader<H> {
    fn clone(&self) -> Self {
        Self { host: self.host.clone(), state: self.state.clone(), changed: self.changed.clone() }
    }
}

impl<H: CatalogLoaderHost> CatalogLoader<H> {
    /// A loader that starts updates once it is started
    pub fn new(host: Rc<H>) -> Self {
        let state =
            LoaderState { tasks: HashMap::new(), last_task_id: 0, requested: false, stopped: true, looping: false };
        Self { host, state: Rc::new(RefCell::new(state)), changed: Rc::default() }
    }

    fn log(&self, level: LogLevel, message: &str, details: &[(&str, &str)]) {
        let mut with_target: Vec<(&str, &str)> = details.to_vec();
        with_target.push(("target", LOG_TARGET));
        self.host.log(level, message, &with_target);
    }

    /// Start updates, e.g. again after `stop`
    pub fn start(&self) {
        let looping = {
            let mut state = self.state.borrow_mut();
            state.stopped = false;
            std::mem::replace(&mut state.looping, true)
        };
        if !looping {
            let loader = self.clone();
            self.host.spawn(Box::pin(async move { loader.start_updates().await }));
        }
        self.look_later();
    }

    /// Start no more updates, the running ones finish. The loader holds itself and its host until it is stopped.
    pub fn stop(&self) {
        self.state.borrow_mut().stopped = true;
        self.changed.notify();
    }

    /// The connections changed, look at them later, never within the call
    pub fn look_later(&self) {
        self.state.borrow_mut().requested = true;
        self.changed.notify();
    }

    /// A connection dropped its update, e.g. since it was reset. The update ends as cancelled with the reason.
    pub fn cancel(&self, task_id: u32, reason: &str) {
        let token = {
            let mut state = self.state.borrow_mut();
            let Some(task) = state.tasks.get_mut(&task_id) else { return };
            task.reason.get_or_insert_with(|| reason.to_string());
            task.token.clone()
        };
        token.cancel();
    }

    /// Start the updates that the connections ask for whenever they changed or once a wait after a failure passed,
    /// until the loader stops
    async fn start_updates(&self) {
        let mut wake_at: Option<f64> = None;
        loop {
            let requested = self.changed.until(|| {
                let state = self.state.borrow();
                state.requested || state.stopped
            });
            match wake_at {
                Some(at) => {
                    let wait = (at - self.host.now()).max(0.0);
                    timeout(&*self.host, wait, requested).await;
                }
                None => requested.await,
            }
            {
                let mut state = self.state.borrow_mut();
                state.requested = false;
                if state.stopped {
                    state.looping = false;
                    return;
                }
            }
            wake_at = None;
            let now = self.host.now();
            for (connection_id, connection) in self.host.connections() {
                let next = match (connection.state.try_borrow(), connection.queries.try_borrow()) {
                    (Ok(state), Ok(queries)) => next_update(&state, queries.active_ids().len(), now),
                    // Whoever holds the connection changes it, the loader looks again then
                    _ => NextUpdate::Nothing,
                };
                match next {
                    NextUpdate::Nothing => {}
                    NextUpdate::WaitUntil(at) => wake_at = Some(wake_at.map_or(at, |wake_at| at.min(wake_at))),
                    NextUpdate::Start(scope) => self.start_update(connection_id, connection, scope),
                }
            }
        }
    }

    /// Start an update of a connection and run it as a task
    fn start_update(&self, connection_id: String, connection: RegisteredConnection, scope: CatalogUpdateScope) {
        let what = match &scope {
            CatalogUpdateScope::All => "all".to_string(),
            CatalogUpdateScope::Relations(relations) => relations.len().to_string(),
            CatalogUpdateScope::Functions => "functions".to_string(),
        };
        self.log(LogLevel::Info, "Starting catalog update", &[("connectionId", &connection_id), ("relations", &what)]);
        let task_id = {
            let mut state = self.state.borrow_mut();
            state.last_task_id = state.last_task_id.wrapping_add(1);
            state.last_task_id
        };
        // The clock of the host is read before anything is borrowed
        let now = self.host.now();
        let update = match connection.state.try_borrow() {
            Ok(state) => CatalogUpdate::start(&state, task_id, scope, now),
            Err(_) => Err(CatalogLoadError::failed("the connection is in use")),
        };
        let update = match update {
            Ok(update) => update,
            Err(error) => {
                self.log(
                    LogLevel::Warn,
                    "Catalog update failed",
                    &[("connectionId", &connection_id), ("error", error.message())],
                );
                return;
            }
        };
        let token = CancellationToken::new();
        self.state.borrow_mut().tasks.insert(task_id, Task { token: token.clone(), reason: None });
        self.host.update_started(&connection_id, &update.task);
        let loader = self.clone();
        self.host.spawn(Box::pin(async move {
            loader.run_update(&connection_id, &connection, update, token).await;
            // The connection may ask for the next one
            loader.look_later();
        }));
    }

    /// Is an update still the one of its connection: the host has the connection with this state and it runs the update?
    fn is_current(&self, connection_id: &str, connection: &RegisteredConnection, task_id: u32) -> bool {
        let connections = self.host.connections();
        connections.iter().any(|(id, current)| id == connection_id && Rc::ptr_eq(&current.state, &connection.state))
            && connection.state.try_borrow().is_ok_and(|state| {
                state.catalog_updates().running.as_ref().is_some_and(|running| running.task_id == task_id)
            })
    }

    /// The reason of a cancelled update
    fn reason(&self, task_id: u32) -> String {
        let state = self.state.borrow();
        state.tasks.get(&task_id).and_then(|task| task.reason.clone()).unwrap_or_else(|| STALE_MESSAGE.to_string())
    }

    /// Run an update of a connection to its end
    async fn run_update(
        &self,
        connection_id: &str,
        connection: &RegisteredConnection,
        update: CatalogUpdate,
        token: CancellationToken,
    ) {
        let task_id = update.task.task_id;
        let started_at = self.host.now();
        let running = RunningUpdate { loader: self, connection_id, task_id, connection, token: &token };
        let heartbeat = self.heartbeat(connection_id, task_id, started_at);
        let outcome = match select(pin!(token.run(update.run(&running))), pin!(heartbeat)).await {
            Either::Left((outcome, _)) => outcome,
            Either::Right((never, _)) => match never {},
        };
        let outcome = outcome.unwrap_or_else(|| CatalogUpdateOutcome::cancelled(self.reason(task_id)));
        self.state.borrow_mut().tasks.remove(&task_id);
        self.finish(connection_id, task_id, connection, &outcome, started_at);
    }

    /// Log that an update still runs every few seconds, until it is dropped
    async fn heartbeat(&self, connection_id: &str, task_id: u32, started_at: f64) -> Infallible {
        let interval = self.host.settings().catalog_heartbeat_ms;
        loop {
            self.host.sleep(interval).await;
            let elapsed = format!("{:.0}", self.host.now() - started_at);
            self.log(
                LogLevel::Info,
                "Catalog update in progress",
                &[("connectionId", connection_id), ("updateId", &task_id.to_string()), ("elapsedMs", &elapsed)],
            );
        }
    }

    /// Finish an update: set the text of the function script, log the outcome and let the host apply it
    fn finish(
        &self,
        connection_id: &str,
        task_id: u32,
        connection: &RegisteredConnection,
        outcome: &CatalogUpdateOutcome,
        started_at: f64,
    ) {
        if let Some(text) = &outcome.function_script_text {
            let replaced = match connection.state.try_borrow_mut() {
                Ok(mut state) => state.replace_function_script_text(text).map_err(|error| error.message),
                Err(_) => Err("the connection is in use".to_string()),
            };
            match replaced {
                Ok(()) => self.host.connection_changed(connection_id),
                Err(error) => self.log(
                    LogLevel::Warn,
                    "Failed to keep the function script",
                    &[("connectionId", connection_id), ("error", &error)],
                ),
            }
        }
        let error = outcome.error.clone().unwrap_or_default();
        match outcome.status {
            CatalogUpdateTaskStatus::Succeeded => {
                self.log(LogLevel::Debug, "Updated catalog", &[("connectionId", connection_id)])
            }
            CatalogUpdateTaskStatus::PartiallySucceeded => self.log(
                LogLevel::Warn,
                "Partially updated the catalog",
                &[("connectionId", connection_id), ("failed", &error)],
            ),
            CatalogUpdateTaskStatus::Cancelled => self.log(
                LogLevel::Info,
                "Cancelled catalog update",
                &[("connectionId", connection_id), ("error", &error)],
            ),
            CatalogUpdateTaskStatus::Failed => self.log(
                LogLevel::Error,
                "Failed to update catalog",
                &[("connectionId", connection_id), ("error", &error)],
            ),
        }
        self.host.update_finished(connection_id, task_id, outcome);
        let duration = format!("{:.0}", self.host.now() - started_at);
        self.log(
            LogLevel::Info,
            "Finished catalog update",
            &[("connectionId", connection_id), ("updateId", &task_id.to_string()), ("durationMs", &duration)],
        );
    }
}

/// An update that the loader runs over its host, dropped once its token is cancelled
struct RunningUpdate<'a, H: CatalogLoaderHost> {
    loader: &'a CatalogLoader<H>,
    connection_id: &'a str,
    task_id: u32,
    connection: &'a RegisteredConnection,
    token: &'a CancellationToken,
}

impl<H: CatalogLoaderHost> CatalogUpdateHost for RunningUpdate<'_, H> {
    fn run_query(&self, query: CatalogQuery) -> LocalBoxFuture<'_, QueryAnswer> {
        let result = self.loader.host.run_query(self.connection_id, &query, self.token);
        Box::pin(async move { result.await.map_err(|error| error.message().to_string()) })
    }

    fn fresh_channel(&self) -> LocalBoxFuture<'_, Result<Option<ConnectionChannel>, String>> {
        Box::pin(async move {
            let channel = self.connection.state.try_borrow().map(|state| state.details().channel.clone());
            let channel = channel.map_err(|_| "the connection is in use".to_string())?;
            if let Some(channel) = &channel {
                channel.fresh(&self.loader.host).await?;
            }
            Ok(channel)
        })
    }

    fn fetch(&self, requests: Vec<HttpRequest>) -> LocalBoxFuture<'_, Vec<Result<HttpResponse, String>>> {
        Box::pin(async move {
            let host = &self.loader.host;
            let started_at = host.now();
            let responses = join_all(requests.into_iter().map(|request| host.fetch(request, self.token))).await;
            let duration = format!("{:.2}", host.now() - started_at);
            let count = responses.len().to_string();
            self.loader.log(
                LogLevel::Info,
                "Fetched catalog metadata",
                &[("connectionId", self.connection_id), ("requests", &count), ("durationMs", &duration)],
            );
            responses.into_iter().map(|response| response.map_err(|error| error.message().to_string())).collect()
        })
    }

    fn warn(&self, warning: &str) {
        self.loader.log(LogLevel::Warn, warning, &[("connectionId", self.connection_id)]);
    }

    fn catalog(&self) -> Result<CatalogHandle, CatalogLoadError> {
        if self.token.is_cancelled() {
            return Err(CatalogLoadError::cancelled(self.loader.reason(self.task_id)));
        }
        // The connection is gone, got another catalog or dropped the update, e.g. it was reset
        if !self.loader.is_current(self.connection_id, self.connection, self.task_id) {
            return Err(CatalogLoadError::cancelled(STALE_MESSAGE));
        }
        let state =
            self.connection.state.try_borrow().map_err(|_| CatalogLoadError::failed("the connection is in use"))?;
        Ok(state.catalog().clone())
    }
}
